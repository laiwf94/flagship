import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SpanKind,
  SpanStatus,
  Tracer,
  type ReadableSpan,
  type SpanProcessor,
} from '@flagship/telemetry';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';
import { openStream } from '../test/sse.js';
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { createMetrics } from './metrics.js';
import { CHANGES_CHANNEL } from './services/rulesets.js';
import { createTracer, QUERY_NAME_CACHE_SIZE, queryName, queryTracer } from './tracing.js';

function memory(): SpanProcessor & { spans: ReadableSpan[] } {
  const spans: ReadableSpan[] = [];
  return {
    spans,
    onEnd: (span) => spans.push(span),
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const CALLER = '00f067aa0ba902b7';
const P = '/api/projects/default';

let t: TestApp;
let admin: Client;
let processor: ReturnType<typeof memory>;

const spansOf = (traceId: string) => processor.spans.filter((s) => s.context.traceId === traceId);

beforeAll(async () => {
  processor = memory();
  t = await testApp(
    { bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } },
    { tracer: new Tracer({ processor }) },
  );
  admin = await signIn(t.app.server, 'root@example.com');
});
afterAll(() => t.close());

describe('request tracing', () => {
  it('joins the caller trace and makes each query a child span', async () => {
    const res = await admin.request('GET', P, undefined, {
      headers: { traceparent: `00-${TRACE}-${CALLER}-01`, tracestate: 'vendor=abc' },
    });
    expect(res.statusCode).toBe(200);
    const spans = spansOf(TRACE);
    const server = spans.find((s) => s.kind === SpanKind.SERVER);
    expect(server).toMatchObject({
      name: 'GET /api/projects/:project',
      parentSpanId: CALLER,
      context: { traceId: TRACE, sampled: true, tracestate: 'vendor=abc' },
      attributes: {
        'http.request.method': 'GET',
        'http.route': '/api/projects/:project',
        'url.path': P,
        'http.response.status_code': 200,
        'flagship.request_id': res.headers['x-request-id'],
      },
      status: { code: SpanStatus.UNSET },
    });
    const queries = spans.filter((s) => s.kind === SpanKind.CLIENT);
    // The session lookup in the guard hook, and the handler's reads.
    expect(queries.length).toBeGreaterThan(1);
    for (const q of queries) {
      expect(q.parentSpanId).toBe(server?.context.spanId);
      expect(q.attributes['db.system.name']).toBe('postgresql');
      expect(q.startMs).toBeGreaterThanOrEqual((server?.startMs ?? 0) - 1);
      expect(q.endMs).toBeLessThanOrEqual((server?.endMs ?? 0) + 1);
    }
    const sessionRead = queries.find((q) => q.attributes['db.collection.name'] === 'sessions');
    expect(sessionRead?.name).toMatch(/^(SELECT|UPDATE) sessions$/);
    // Values are bound separately; the session cookie never reaches a span.
    expect(JSON.stringify(queries)).not.toContain(admin.cookie.split('=')[1]);
  });

  it('keeps tracing through a parsed request body', async () => {
    const before = processor.spans.length;
    const res = await admin.request('POST', `${P}/flags`, {
      key: 'traced-body',
      name: 'traced-body',
      type: 'boolean',
    });
    expect(res.statusCode, res.body).toBe(201);
    const spans = processor.spans.slice(before);
    const server = spans.find((s) => s.kind === SpanKind.SERVER);
    expect(server?.name).toBe('POST /api/projects/:project/flags');
    expect(server?.parentSpanId).toBeUndefined();
    const insert = spans.find((s) => s.name === 'INSERT flags');
    expect(insert?.parentSpanId).toBe(server?.context.spanId);
  });

  it('starts a new trace for a malformed traceparent and skips probes', async () => {
    const before = processor.spans.length;
    await t.app.server.inject({
      url: '/healthz',
      headers: { traceparent: `00-${TRACE}-${CALLER}-01` },
    });
    await t.app.server.inject({ url: '/readyz' });
    await t.app.server.inject({ url: '/metrics', remoteAddress: '127.0.0.1' });
    expect(processor.spans.length).toBe(before);
    await t.app.server.inject({
      url: '/nope?key=fsc_secret',
      headers: { traceparent: `00-${TRACE.toUpperCase()}-${CALLER}-01` },
    });
    const [server] = processor.spans.slice(before).filter((s) => s.kind === SpanKind.SERVER);
    expect(server?.context.traceId).not.toBe(TRACE);
    expect(server?.name).toBe('GET');
    expect(server?.attributes['url.path']).toBe('/nope');
    expect(server?.attributes['http.response.status_code']).toBe(404);
    expect(JSON.stringify(server?.attributes)).not.toContain('fsc_secret');
  });

  it('records nothing for a caller that did not sample, but answers normally', async () => {
    const before = processor.spans.length;
    const trace = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const res = await admin.request('GET', P, undefined, {
      headers: { traceparent: `00-${trace}-${CALLER}-00` },
    });
    expect(res.statusCode).toBe(200);
    expect(processor.spans.slice(before)).toEqual([]);
  });
});

describe('change fan-out tracing', () => {
  it('carries the change trace through NOTIFY to the fan-out span, and ends the stream span on close', async () => {
    const keys = `${P}/environments/production/api-keys`;
    const secret = (await admin.request('POST', keys, { kind: 'server', name: 'svc' })).json()
      .secret;
    await t.app.server.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;

    expect(
      (
        await admin.request('POST', `${P}/flags`, {
          key: 'fanned',
          name: 'fanned',
          type: 'boolean',
        })
      ).statusCode,
    ).toBe(201);
    const listener = new pg.Client({ connectionString: t.url });
    listener.on('error', () => undefined);
    await listener.connect();
    onTestFinished(() => listener.end());
    const payloads: string[] = [];
    listener.on('notification', (m) => payloads.push(m.payload ?? ''));
    await listener.query(`LISTEN ${CHANGES_CHANNEL}`);

    const streamTrace = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const s = await openStream(`${base}/sdk/v1/stream`, {
      authorization: `Bearer ${secret}`,
      traceparent: `00-${streamTrace}-${CALLER}-01`,
    });
    await s.next((e) => e.event === 'put');

    const changeTrace = 'cccccccccccccccccccccccccccccccc';
    const res = await admin.request(
      'POST',
      `${P}/flags/fanned/environments/production/kill-switch`,
      { enabled: true },
      { headers: { traceparent: `00-${changeTrace}-${CALLER}-01` } },
    );
    expect(res.statusCode, res.body).toBe(200);
    const patch = await s.next((e) => e.event === 'patch');

    const request = spansOf(changeTrace).find((x) => x.kind === SpanKind.SERVER);
    await vi.waitFor(() => {
      expect(spansOf(changeTrace).some((x) => x.kind === SpanKind.CONSUMER)).toBe(true);
    });
    const fanout = spansOf(changeTrace).find((x) => x.kind === SpanKind.CONSUMER);
    expect(fanout).toMatchObject({
      name: 'stream fan-out',
      parentSpanId: request?.context.spanId,
      attributes: {
        'flagship.streams': 1,
        'flagship.changes': 1,
        'flagship.version': Number(patch.id),
      },
    });
    // Reading the changes is part of the fan-out.
    expect(
      spansOf(changeTrace).some(
        (x) => x.name === 'SELECT ruleset_changes' && x.parentSpanId === fanout?.context.spanId,
      ),
    ).toBe(true);
    await vi.waitFor(() => {
      expect(payloads.length).toBeGreaterThan(0);
    });
    expect(payloads.at(-1)).toMatch(
      new RegExp(`^[0-9a-f-]{36}:\\d+:00-${changeTrace}-[0-9a-f]{16}-01$`),
    );

    // The stream's own span lasts as long as the stream.
    expect(spansOf(streamTrace).find((x) => x.kind === SpanKind.SERVER)).toBeUndefined();
    s.close();
    await vi.waitFor(() => {
      expect(spansOf(streamTrace).find((x) => x.kind === SpanKind.SERVER)).toMatchObject({
        name: 'GET /sdk/v1/stream',
        parentSpanId: CALLER,
        attributes: { 'http.response.status_code': 200 },
      });
    });
  });
});

describe('query spans', () => {
  it('name the operation and table, and record failures', () => {
    const p = memory();
    const tracer = new Tracer({ processor: p });
    const log = queryTracer(tracer);
    const query = (sql: string) => ({ sql, parameters: [], query: { kind: 'RawNode' } }) as never;
    tracer.run(tracer.startSpan('parent'), () => {
      log?.({
        level: 'query',
        query: query('select "id" from "flags" where "key" = $1'),
        queryDurationMillis: 2,
      });
      log?.({
        level: 'query',
        query: query('insert into "audit_log" ("a") values ($1)'),
        queryDurationMillis: 1,
      });
      log?.({ level: 'query', query: query('SELECT 1'), queryDurationMillis: 0.1 });
      log?.({
        level: 'error',
        query: query('update "flags" set "a" = $1'),
        queryDurationMillis: 3,
        error: new Error('deadlock detected'),
      });
    });
    expect(p.spans.map((s) => s.name)).toEqual([
      'SELECT flags',
      'INSERT audit_log',
      'SELECT',
      'UPDATE flags',
    ]);
    const [first] = p.spans as [ReadableSpan];
    expect(first.endMs - first.startMs).toBeCloseTo(2, 5);
    expect(p.spans[3]?.status).toEqual({ code: SpanStatus.ERROR, message: 'deadlock detected' });
    expect(queryTracer(new Tracer())).toBeUndefined();
  });

  it('record nothing outside a recorded span, without reading the statement', () => {
    const p = memory();
    const tracer = new Tracer({ processor: p, sampleRatio: 0 });
    const log = queryTracer(tracer);
    let reads = 0;
    const event = {
      level: 'query',
      query: {
        get sql() {
          reads++;
          return 'select "id" from "flags"';
        },
        parameters: [],
        query: { kind: 'RawNode' },
      },
      queryDurationMillis: 1,
    } as never;
    log?.(event);
    tracer.run(tracer.startSpan('unsampled'), () => log?.(event));
    expect(reads).toBe(0);
    expect(p.spans).toEqual([]);

    const sampled = new Tracer({ processor: p });
    const sampledLog = queryTracer(sampled);
    sampled.run(sampled.startSpan('parent'), () => {
      for (let i = 0; i < 3; i++) sampledLog?.(event);
    });
    expect(reads).toBe(3);
    expect(p.spans.map((s) => s.name)).toEqual(Array(3).fill('SELECT flags'));
  });

  it('name each statement once, in a bounded cache', () => {
    const cache = new Map<string, ReturnType<typeof queryName>>();
    const first = queryName('select "id" from "flags"', cache);
    expect(queryName('select "id" from "flags"', cache)).toBe(first);
    for (let i = 1; i < QUERY_NAME_CACHE_SIZE; i++) queryName(`select ${i} from "t${i}"`, cache);
    expect(cache.size).toBe(QUERY_NAME_CACHE_SIZE);
    expect(queryName('delete from "flags"', cache)).toEqual({
      name: 'DELETE flags',
      operation: 'DELETE',
      table: 'flags',
    });
    expect(cache.size).toBe(1);
    expect(queryName('vacuum')).toEqual({ name: 'VACUUM', operation: 'VACUUM', table: undefined });
  });
});

describe('the configured exporter', () => {
  it('is off without an endpoint', () => {
    const config = loadConfig({ FLAGSHIP_DATABASE_URL: 'postgres://u:p@h/db' });
    const tracer = createTracer(config, {
      metrics: createMetrics(),
      logger: createLogger('silent'),
    });
    expect(tracer.enabled).toBe(false);
  });

  it('sends spans to the collector with the service resource and counts them', async () => {
    const bodies: any[] = [];
    const headers: http.IncomingHttpHeaders[] = [];
    const collector = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        headers.push(req.headers);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
    const metrics = createMetrics();
    const logs: string[] = [];
    const logger = createLogger('info', { write: (l: string) => void logs.push(l) });
    const config = loadConfig({
      FLAGSHIP_DATABASE_URL: 'postgres://u:p@h/db',
      FLAGSHIP_OTLP_ENDPOINT: endpoint,
      FLAGSHIP_OTLP_HEADERS: 'authorization=Bearer collector',
      FLAGSHIP_SERVICE_NAME: 'flagship-test',
    });
    const tracer = createTracer(config, { metrics, logger });
    tracer.startSpan('one').end();
    tracer.startSpan('two').end();
    await tracer.forceFlush();
    expect(headers[0]?.authorization).toBe('Bearer collector');
    const resource = bodies[0].resourceSpans[0].resource.attributes;
    expect(resource).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'flagship-test' },
    });
    expect(resource.map((a: { key: string }) => a.key)).toEqual([
      'service.name',
      'service.version',
      'service.instance.id',
    ]);
    expect(metrics.traceSpans.get({ result: 'exported' })).toBe(2);
    await new Promise<void>((r) =>
      collector.close(() => {
        r();
      }),
    );

    // With the collector gone, failures are counted and logged once a minute at most.
    const down = createTracer({ ...config, otlpEndpoint: endpoint }, { metrics, logger });
    for (let i = 0; i < 2; i++) {
      down.startSpan('lost').end();
      await down.forceFlush();
    }
    expect(metrics.traceSpans.get({ result: 'failed' })).toBe(2);
    expect(logs.filter((l) => l.includes('trace export failed'))).toHaveLength(1);
    await down.shutdown();
    await tracer.shutdown();
  }, 20_000);
});
