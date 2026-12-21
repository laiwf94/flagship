import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OtlpHttpExporter, retryAfterMs, tracesUrl, type ExportResult } from './exporter.js';
import { ENCODE_SLICE, encodeSpan, encodeTraces, encodeTracesJson, toUnixNano } from './otlp.js';
import { SpanKind, SpanStatus, Tracer, type ReadableSpan } from './tracer.js';

interface Received {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/** A collector on a random port that answers with whatever `answer` says. */
async function collector(
  answer: (n: number) => {
    status: number;
    body?: string;
    headers?: Record<string, string>;
  } = () => ({
    status: 200,
    body: '{}',
  }),
) {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      received.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(raw) });
      const a = answer(received.length);
      res.writeHead(a.status, a.headers);
      res.end(a.body ?? '');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    received,
    close: () =>
      new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      ),
  };
}

function span(name: string, overrides: Partial<ReadableSpan> = {}): ReadableSpan {
  return {
    context: {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      sampled: true,
    },
    parentSpanId: undefined,
    name,
    kind: SpanKind.INTERNAL,
    startMs: 1_700_000_000_000.5,
    endMs: 1_700_000_000_002.25,
    attributes: {},
    events: [],
    status: { code: SpanStatus.UNSET },
    ...overrides,
  };
}

function tally() {
  const counts: Record<ExportResult, number> = { exported: 0, dropped: 0, rejected: 0, failed: 0 };
  return { counts, onResult: (r: ExportResult, n: number) => (counts[r] += n) };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()?.();
});

describe('OTLP/JSON encoding', () => {
  it('writes nanosecond timestamps as exact strings', () => {
    expect(toUnixNano(1_700_000_000_000.5)).toBe('1700000000000500000');
    expect(toUnixNano(1_700_000_000_123)).toBe('1700000000123000000');
    expect(toUnixNano(0.25)).toBe('250000');
    expect(toUnixNano(1.9999999)).toBe('1999999');
  });

  it('encodes ids as hex, enums as numbers and attributes by type', () => {
    const encoded = encodeSpan(
      span('GET /x', {
        parentSpanId: 'a1b2c3d4e5f60718',
        context: {
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          spanId: '00f067aa0ba902b7',
          sampled: true,
          tracestate: 'a=1',
        },
        kind: SpanKind.SERVER,
        attributes: { s: 'v', i: 200, d: 0.5, b: true, big: 2 ** 60 },
        events: [{ name: 'exception', timeMs: 1_700_000_000_001, attributes: { m: 'x' } }],
        status: { code: SpanStatus.ERROR, message: 'boom' },
      }),
    );
    expect(encoded).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      parentSpanId: 'a1b2c3d4e5f60718',
      traceState: 'a=1',
      flags: 1,
      name: 'GET /x',
      kind: 2,
      startTimeUnixNano: '1700000000000500000',
      endTimeUnixNano: '1700000000002250000',
      attributes: [
        { key: 's', value: { stringValue: 'v' } },
        { key: 'i', value: { intValue: '200' } },
        { key: 'd', value: { doubleValue: 0.5 } },
        { key: 'b', value: { boolValue: true } },
        { key: 'big', value: { doubleValue: 2 ** 60 } },
      ],
      events: [
        {
          timeUnixNano: '1700000000001000000',
          name: 'exception',
          attributes: [{ key: 'm', value: { stringValue: 'x' } }],
        },
      ],
      status: { code: 2, message: 'boom' },
    });
    expect(encodeSpan(span('root'))).not.toHaveProperty('parentSpanId');
    expect(encodeSpan(span('root'))).not.toHaveProperty('events');
  });

  it('wraps spans in one resource and one scope', () => {
    expect(
      encodeTraces([span('a')], { 'service.name': 'flagship' }, { name: 'flagship', version: '1' }),
    ).toEqual({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'flagship' } }] },
          scopeSpans: [
            { scope: { name: 'flagship', version: '1' }, spans: [encodeSpan(span('a'))] },
          ],
        },
      ],
    });
  });

  it('writes the same JSON a slice of spans at a time, yielding between slices', async () => {
    const spans = Array.from({ length: 150 }, (_, i) =>
      span(`s${i}`, {
        attributes: { i, text: `select ${i}`, ok: i % 2 === 0, ratio: i / 7 },
        ...(i % 50 === 0
          ? {
              events: [{ name: 'exception', timeMs: 1_700_000_000_001, attributes: { m: 'x' } }],
              status: { code: SpanStatus.ERROR, message: 'boom' },
              parentSpanId: 'a1b2c3d4e5f60718',
            }
          : {}),
      }),
    );
    const resource = { 'service.name': 'flagship', 'service.instance.id': 'h:1' };
    for (const scope of [{ name: 'flagship', version: '1' }, { name: 'flagship' }]) {
      const expected = JSON.stringify(encodeTraces(spans, resource, scope));
      expect(await encodeTracesJson(spans, resource, scope)).toBe(expected);
      expect(await encodeTracesJson(spans, resource, scope, 7)).toBe(expected);
    }
    expect(await encodeTracesJson([], {}, { name: 'x' })).toBe(
      JSON.stringify(encodeTraces([], {}, { name: 'x' })),
    );

    // Other work gets a turn between slices: 150 spans in slices of 64 is three turns.
    let turns = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const encoding = encodeTracesJson(spans, resource, { name: 'flagship' }, ENCODE_SLICE);
    await encoding;
    done = true;
    expect(turns).toBeGreaterThanOrEqual(Math.ceil(spans.length / ENCODE_SLICE) - 1);
  });
});

describe('the exporter', () => {
  it('builds the traces URL from a base endpoint', () => {
    expect(tracesUrl('http://c:4318')).toBe('http://c:4318/v1/traces');
    expect(tracesUrl('http://c:4318/')).toBe('http://c:4318/v1/traces');
    expect(tracesUrl('https://c/otlp/')).toBe('https://c/otlp/v1/traces');
    expect(tracesUrl('http://c:4318/v1/traces')).toBe('http://c:4318/v1/traces');
  });

  it('reads Retry-After as seconds or a date', () => {
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs('')).toBeUndefined();
    expect(retryAfterMs('2')).toBe(2000);
    expect(retryAfterMs('soon')).toBeUndefined();
    expect(retryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', Date.parse('2026-01-01T00:00:00Z'))).toBe(
      10_000,
    );
    expect(retryAfterMs('Thu, 01 Jan 2026 00:00:00 GMT', Date.parse('2026-01-01T00:00:05Z'))).toBe(
      0,
    );
  });

  it('posts a batch to a real collector once the delay passes, with resource and headers', async () => {
    const c = await collector();
    closers.push(c.close);
    const t = tally();
    const exporter = new OtlpHttpExporter({
      endpoint: c.endpoint,
      headers: { authorization: 'Bearer collector-token' },
      resource: { 'service.name': 'flagship-test' },
      scope: { name: 'flagship', version: '0.1.0' },
      delayMs: 20,
      onResult: t.onResult,
    });
    const tracer = new Tracer({ processor: exporter });
    const root = tracer.startSpan('request', { kind: SpanKind.SERVER, parent: null });
    tracer.run(root, () => {
      tracer.startSpan('query', { kind: SpanKind.CLIENT }).end();
    });
    root.end();
    expect(exporter.queued).toBe(2);
    await vi.waitFor(() => {
      expect(c.received).toHaveLength(1);
    });
    const [req] = c.received as [Received];
    expect(req.url).toBe('/v1/traces');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers.authorization).toBe('Bearer collector-token');
    const rs = req.body.resourceSpans[0];
    expect(rs.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'flagship-test' } },
    ]);
    expect(rs.scopeSpans[0].scope).toEqual({ name: 'flagship', version: '0.1.0' });
    const spans = rs.scopeSpans[0].spans;
    expect(spans.map((s: any) => s.name)).toEqual(['query', 'request']);
    expect(spans[0].parentSpanId).toBe(spans[1].spanId);
    expect(spans[0].traceId).toBe(spans[1].traceId);
    await vi.waitFor(() => {
      expect(t.counts.exported).toBe(2);
    });
    expect(exporter.queued).toBe(0);
    await exporter.shutdown();
  });

  it('sends a full batch at once without waiting for the delay', async () => {
    const c = await collector();
    closers.push(c.close);
    const exporter = new OtlpHttpExporter({
      endpoint: c.endpoint,
      maxBatchSize: 3,
      delayMs: 60_000,
    });
    for (let i = 0; i < 7; i++) exporter.onEnd(span(`s${i}`));
    await vi.waitFor(() => {
      expect(c.received).toHaveLength(2);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(c.received.map((r) => r.body.resourceSpans[0].scopeSpans[0].spans.length)).toEqual([
      3, 3,
    ]);
    // The seventh waits for the delay, or for a flush.
    expect(exporter.queued).toBe(1);
    await exporter.forceFlush();
    expect(c.received).toHaveLength(3);
    await exporter.shutdown();
  });

  it('never encodes a batch inside the onEnd call that fills it', async () => {
    let posted = false;
    let ranBeforePost = false;
    let marker = false;
    const exporter = new OtlpHttpExporter({
      endpoint: 'http://collector.invalid',
      maxBatchSize: 200,
      delayMs: 60_000,
      fetch: async (_url, init) => {
        posted = true;
        ranBeforePost = marker;
        expect(JSON.parse(init?.body as string).resourceSpans[0].scopeSpans[0].spans).toHaveLength(
          200,
        );
        return new Response('{}', { status: 200 });
      },
    });
    const stringify = vi.spyOn(JSON, 'stringify');
    for (let i = 0; i < 200; i++) exporter.onEnd(span(`s${i}`));
    // The 200th span started a send, but nothing was encoded on the caller's turn.
    expect(stringify).not.toHaveBeenCalled();
    stringify.mockRestore();
    setImmediate(() => (marker = true));
    await vi.waitFor(() => {
      expect(posted).toBe(true);
    });
    expect(ranBeforePost).toBe(true);
    await exporter.shutdown();
  });

  it('drops and counts spans past the queue bound instead of holding them', async () => {
    const t = tally();
    let release: () => void = () => undefined;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => {
            resolve(new Response('{}', { status: 200 }));
          };
        }),
    );
    const exporter = new OtlpHttpExporter({
      endpoint: 'http://collector:4318',
      maxQueueSize: 4,
      maxBatchSize: 2,
      fetch,
      onResult: t.onResult,
    });
    // The first two go out in a request that hangs; four more fill the queue.
    for (let i = 0; i < 10; i++) exporter.onEnd(span(`s${i}`));
    expect(exporter.queued).toBe(4);
    expect(t.counts.dropped).toBe(4);
    // The first batch is encoded on a later turn, then posted.
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const flushed = exporter.forceFlush();
    for (let i = 0; i < 3; i++) {
      release();
      await vi.waitFor(() => {
        expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(Math.min(3, i + 2));
      });
    }
    release();
    await flushed;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(t.counts.exported).toBe(6);
  });

  it('retries 503 after Retry-After and counts the spans a collector rejects', async () => {
    const c = await collector((n) =>
      n === 1
        ? { status: 503, headers: { 'retry-after': '0' } }
        : {
            status: 200,
            body: JSON.stringify({ partialSuccess: { rejectedSpans: '1', errorMessage: 'x' } }),
          },
    );
    closers.push(c.close);
    const t = tally();
    const exporter = new OtlpHttpExporter({
      endpoint: c.endpoint,
      retryBaseMs: 60_000,
      onResult: t.onResult,
    });
    exporter.onEnd(span('a'));
    exporter.onEnd(span('b'));
    await exporter.forceFlush();
    expect(c.received).toHaveLength(2);
    expect(t.counts).toEqual({ exported: 1, rejected: 1, dropped: 0, failed: 0 });
    await exporter.shutdown();
  });

  it('gives up on a 400 at once and on a down collector after its retries', async () => {
    const c = await collector(() => ({ status: 400, body: 'bad payload' }));
    closers.push(c.close);
    const t = tally();
    const errors: Error[] = [];
    const bad = new OtlpHttpExporter({
      endpoint: c.endpoint,
      onResult: t.onResult,
      onError: (e) => errors.push(e),
    });
    bad.onEnd(span('a'));
    await bad.forceFlush();
    expect(c.received).toHaveLength(1);
    expect(errors[0]?.message).toBe('OTLP export answered 400: bad payload');

    const down = await collector();
    await down.close();
    const offline = new OtlpHttpExporter({
      endpoint: down.endpoint,
      maxRetries: 2,
      retryBaseMs: 1,
      onResult: t.onResult,
      onError: (e) => errors.push(e),
    });
    offline.onEnd(span('b'));
    await offline.forceFlush();
    expect(t.counts.failed).toBe(2);
    expect(errors).toHaveLength(2);
  });

  it('times out a hung request and retries it', async () => {
    let calls = 0;
    const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      if (calls > 1) return Promise.resolve(new Response('', { status: 200 }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted', { cause: init.signal?.reason }));
        });
      });
    });
    const t = tally();
    const exporter = new OtlpHttpExporter({
      endpoint: 'http://collector:4318',
      timeoutMs: 20,
      retryBaseMs: 1,
      fetch,
      onResult: t.onResult,
    });
    exporter.onEnd(span('a'));
    await exporter.forceFlush();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(t.counts.exported).toBe(1);
  });

  it('on shutdown cuts retry waits short, flushes, and refuses later spans', async () => {
    const c = await collector((n) => (n === 1 ? { status: 503 } : { status: 200 }));
    closers.push(c.close);
    const t = tally();
    const exporter = new OtlpHttpExporter({
      endpoint: c.endpoint,
      retryBaseMs: 3_600_000,
      delayMs: 3_600_000,
      onResult: t.onResult,
    });
    exporter.onEnd(span('a'));
    const flushing = exporter.forceFlush();
    await vi.waitFor(() => {
      expect(c.received).toHaveLength(1);
    });
    const started = Date.now();
    await exporter.shutdown();
    await flushing;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(c.received).toHaveLength(2);
    expect(t.counts.exported).toBe(1);
    exporter.onEnd(span('late'));
    expect(t.counts.dropped).toBe(1);
  });

  it('sends on its timer without anyone flushing', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
    const exporter = new OtlpHttpExporter({
      endpoint: 'http://collector:4318',
      delayMs: 5000,
      fetch,
    });
    exporter.onEnd(span('a'));
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Due now: the batch is encoded over the next turns of the event loop, then posted.
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://collector:4318/v1/traces');
    expect(JSON.parse(init.body as string).resourceSpans[0].scopeSpans[0].scope).toEqual({
      name: 'flagship',
    });
  });
});
