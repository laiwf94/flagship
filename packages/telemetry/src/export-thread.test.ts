import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import {
  serveExports,
  ThreadedOtlpExporter,
  type ExportThread,
  type ExportThreadSetup,
  type ToExportThread,
} from './export-thread.js';
import type { ExportResult } from './exporter.js';
import { encodeTraces } from './otlp.js';
import { SpanKind, SpanStatus, Tracer, type ReadableSpan } from './tracer.js';

function span(name: string): ReadableSpan {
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
    attributes: { n: name },
    events: [],
    status: { code: SpanStatus.UNSET },
  };
}

function tally() {
  const counts: Record<ExportResult, number> = { exported: 0, dropped: 0, rejected: 0, failed: 0 };
  const errors: string[] = [];
  return {
    counts,
    errors,
    onResult: (r: ExportResult, n: number) => (counts[r] += n),
    onError: (err: Error) => errors.push(err.message),
  };
}

const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

/**
 * Exporter threads that are message channels in this process: messages are
 * cloned as they are between threads, and the collector is a fake fetch.
 */
function standIns(answer: () => Promise<Response> | Response = () => new Response('{}')) {
  const posted: ToExportThread[] = [];
  const bodies: any[] = [];
  const setups: ExportThreadSetup[] = [];
  const exits: ((code: number) => void)[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    return answer();
  }) as typeof globalThis.fetch;
  const startThread = (setup: ExportThreadSetup): ExportThread => {
    setups.push(setup);
    const { port1, port2 } = new MessageChannel();
    serveExports(port2, setup, fetch);
    closers.push(() => {
      port1.close();
    });
    let exit: (code: number) => void = () => undefined;
    const thread: ExportThread = {
      postMessage: (m) => {
        posted.push(m);
        port1.postMessage(m);
      },
      on: (event: string, listener: (value: any) => void) => {
        if (event === 'message') port1.on('message', listener);
        if (event === 'exit') {
          exit = listener;
          exits.push(listener);
        }
        return thread;
      },
      ref: () => {
        port1.ref();
      },
      unref: () => {
        port1.unref();
      },
      terminate: () => {
        port1.close();
        exit(0);
        return Promise.resolve(0);
      },
    };
    return thread;
  };
  return { posted, bodies, setups, exits, startThread };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

describe('ThreadedOtlpExporter', () => {
  it('posts a full batch at once and a partial one after the delay, and the thread sends each', async () => {
    const t = tally();
    const s = standIns();
    const exporter = new ThreadedOtlpExporter({
      endpoint: 'http://collector:4318',
      resource: { 'service.name': 'test' },
      maxBatchSize: 3,
      delayMs: 30,
      startThread: s.startThread,
      onResult: t.onResult,
      onError: t.onError,
    });
    for (const name of ['a', 'b', 'c', 'd']) exporter.onEnd(span(name));
    expect(s.posted).toHaveLength(1);
    expect(exporter.queued).toBe(4);
    await until(() => s.posted.length === 2);
    await exporter.forceFlush();
    expect(
      s.bodies.map((b) => b.resourceSpans[0].scopeSpans[0].spans.map((x: any) => x.name)),
    ).toEqual([['a', 'b', 'c'], ['d']]);
    expect(s.bodies[0].resourceSpans[0].resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'test' } },
    ]);
    expect(t.counts).toEqual({ exported: 4, dropped: 0, rejected: 0, failed: 0 });
    expect(exporter.queued).toBe(0);
    // One thread, given plain data and the queue's own bounds.
    expect(s.setups).toEqual([
      {
        endpoint: 'http://collector:4318',
        resource: { 'service.name': 'test' },
        maxBatchSize: 3,
        maxQueueSize: 2048,
        delayMs: 30,
      },
    ]);
    await exporter.shutdown();
  });

  it('posts only what OTLP encodes, and forceFlush sends a partial batch straight away', async () => {
    const s = standIns();
    const exporter = new ThreadedOtlpExporter({
      endpoint: 'http://collector:4318',
      startThread: s.startThread,
    });
    const tracer = new Tracer({ processor: exporter });
    const parent = tracer.startSpan('parent', {
      parent: {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
        tracestate: 'a=1',
      },
    });
    parent.setAttribute('k', 1.5).addEvent('e', { x: true });
    parent.end();
    tracer.startSpan('root', { parent: null }).end();
    await exporter.forceFlush();
    const posted = s.posted[0] as { op: 'spans'; spans: ReadableSpan[] };
    expect(Object.keys(posted.spans[0] as object).sort()).toEqual([
      'attributes',
      'context',
      'endMs',
      'events',
      'kind',
      'name',
      'parentSpanId',
      'startMs',
      'status',
    ]);
    expect(posted.spans[0]?.context.tracestate).toBe('a=1');
    expect(posted.spans[1]?.context).not.toHaveProperty('tracestate');
    const [first] = s.bodies[0].resourceSpans[0].scopeSpans[0].spans;
    expect(first).toMatchObject({
      name: 'parent',
      parentSpanId: '00f067aa0ba902b7',
      traceState: 'a=1',
      attributes: [{ key: 'k', value: { doubleValue: 1.5 } }],
      events: [{ name: 'e', attributes: [{ key: 'x', value: { boolValue: true } }] }],
    });
    await exporter.shutdown();
  });

  it('bounds every span not yet sent, on either thread, and drops past it', async () => {
    const t = tally();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const s = standIns(async () => {
      await gate;
      return new Response('{}');
    });
    const exporter = new ThreadedOtlpExporter({
      endpoint: 'http://collector:4318',
      maxQueueSize: 4,
      maxBatchSize: 2,
      startThread: s.startThread,
      onResult: t.onResult,
      onError: t.onError,
    });
    for (let i = 0; i < 6; i++) exporter.onEnd(span(`s${i}`));
    expect(t.counts.dropped).toBe(2);
    expect(exporter.queued).toBe(4);
    expect(s.posted).toHaveLength(2);
    await until(() => s.bodies.length === 1);
    release();
    await exporter.forceFlush();
    expect(t.counts).toEqual({ exported: 4, dropped: 2, rejected: 0, failed: 0 });
    expect(exporter.queued).toBe(0);
    exporter.onEnd(span('again'));
    expect(exporter.queued).toBe(1);
    await exporter.shutdown();
    expect(t.counts.exported).toBe(5);
  });

  it('passes failures and errors back from the thread', async () => {
    const t = tally();
    const s = standIns(() => new Response('bad span', { status: 400 }));
    const exporter = new ThreadedOtlpExporter({
      endpoint: 'http://collector:4318',
      startThread: s.startThread,
      onResult: t.onResult,
      onError: t.onError,
    });
    exporter.onEnd(span('a'));
    await exporter.forceFlush();
    expect(t.counts.failed).toBe(1);
    expect(t.errors).toEqual(['OTLP export answered 400: bad span']);
    expect(exporter.queued).toBe(0);
    await exporter.shutdown();
  });

  it('counts what a dead thread held as failed, lets waiters go and starts a new thread', async () => {
    const t = tally();
    const s = standIns(() => new Promise<Response>(() => undefined));
    const exporter = new ThreadedOtlpExporter({
      endpoint: 'http://collector:4318',
      maxBatchSize: 2,
      startThread: s.startThread,
      onResult: t.onResult,
      onError: t.onError,
    });
    for (const name of ['a', 'b', 'c']) exporter.onEnd(span(name));
    const flushed = exporter.forceFlush();
    await until(() => s.bodies.length === 1);
    exporter.onEnd(span('d'));
    s.exits[0]?.(1);
    await flushed;
    // a, b and c were on the thread; d was still waiting here.
    expect(t.counts.failed).toBe(3);
    expect(exporter.queued).toBe(1);
    const second = exporter.forceFlush();
    await until(() => s.bodies.length === 2);
    expect(s.setups).toHaveLength(2);
    expect(s.bodies[1].resourceSpans[0].scopeSpans[0].spans.map((x: any) => x.name)).toEqual(['d']);
    s.exits[1]?.(1);
    await second;
    expect(t.counts.failed).toBe(4);
    expect(exporter.queued).toBe(0);
  });

  it('stops taking spans on shutdown, after sending what it held', async () => {
    const t = tally();
    const s = standIns();
    const exporter = new ThreadedOtlpExporter({
      endpoint: 'http://collector:4318',
      startThread: s.startThread,
      onResult: t.onResult,
      onError: t.onError,
    });
    // Nothing taken yet: no thread to start or stop.
    await exporter.forceFlush();
    expect(s.setups).toHaveLength(0);
    exporter.onEnd(span('a'));
    await exporter.shutdown();
    exporter.onEnd(span('late'));
    expect(t.counts).toEqual({ exported: 1, dropped: 1, rejected: 0, failed: 0 });
    expect(s.posted.map((m) => m.op)).toEqual(['spans', 'shutdown']);
    await exporter.forceFlush();
  });

  it('runs a real worker thread, here started from source', async () => {
    const received: any[] = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        received.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise((r) => server.close(r)));
    const t = tally();
    const exporter = new ThreadedOtlpExporter({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      headers: { authorization: 'Bearer collector' },
      resource: { 'service.name': 'thread-test' },
      scope: { name: 'test', version: '1' },
      onResult: t.onResult,
      onError: t.onError,
    });
    const ended: ReadableSpan[] = [];
    const tracer = new Tracer({
      processor: {
        onEnd: (s) => {
          ended.push(s);
          exporter.onEnd(s);
        },
        forceFlush: () => exporter.forceFlush(),
        shutdown: () => exporter.shutdown(),
      },
    });
    await tracer.trace('outer', { attributes: { a: 'b' } }, async () => {
      tracer.record('inner', 1_700_000_000_000, 1_700_000_000_001, { attributes: { n: 7 } });
    });
    await tracer.forceFlush();
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe('/v1/traces');
    expect(received[0].headers.authorization).toBe('Bearer collector');
    expect(received[0].body).toEqual(
      JSON.parse(
        JSON.stringify(
          encodeTraces(ended, { 'service.name': 'thread-test' }, { name: 'test', version: '1' }),
        ),
      ),
    );
    expect(t.counts.exported).toBe(2);
    await tracer.shutdown();
  }, 20_000);
});
