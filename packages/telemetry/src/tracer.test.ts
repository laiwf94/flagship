import { describe, expect, it } from 'vitest';
import {
  activeSpan,
  currentTraceparent,
  LIMITS,
  newSpanId,
  newTraceId,
  sampledByRatio,
  SpanKind,
  SpanStatus,
  Tracer,
  type ReadableSpan,
  type SpanProcessor,
} from './tracer.js';

function memory(): SpanProcessor & { spans: ReadableSpan[] } {
  const spans: ReadableSpan[] = [];
  return {
    spans,
    onEnd: (span) => spans.push(span),
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

const PARENT = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' };

describe('ids', () => {
  it('are lowercase hex of the right length and do not repeat', () => {
    const traces = new Set<string>();
    const spans = new Set<string>();
    // More than one 4 KiB refill of the random pool.
    for (let i = 0; i < 2000; i++) {
      const t = newTraceId();
      const s = newSpanId();
      expect(t).toMatch(/^[0-9a-f]{32}$/);
      expect(s).toMatch(/^[0-9a-f]{16}$/);
      traces.add(t);
      spans.add(s);
    }
    expect(traces.size).toBe(2000);
    expect(spans.size).toBe(2000);
  });
});

describe('sampling', () => {
  it('records the configured share of new traces, decided by the trace id alone', () => {
    let kept = 0;
    for (let i = 0; i < 20_000; i++) if (sampledByRatio(newTraceId(), 0.25)) kept++;
    expect(kept / 20_000).toBeGreaterThan(0.23);
    expect(kept / 20_000).toBeLessThan(0.27);
    expect(sampledByRatio(`${'0'.repeat(18)}${'f'.repeat(14)}`, 0.999)).toBe(false);
    expect(sampledByRatio(`${'f'.repeat(18)}${'0'.repeat(13)}1`, 0.001)).toBe(true);
    expect(sampledByRatio(newTraceId(), 0)).toBe(false);
    expect(sampledByRatio(newTraceId(), 1)).toBe(true);
  });

  it('follows the caller for remote parents, whatever the ratio', () => {
    const p = memory();
    const none = new Tracer({ processor: p, sampleRatio: 0 });
    none.startSpan('a', { parent: { ...PARENT, sampled: true } }).end();
    const all = new Tracer({ processor: p, sampleRatio: 1 });
    const unsampled = all.startSpan('b', { parent: { ...PARENT, sampled: false } });
    unsampled.end();
    expect(p.spans.map((s) => s.name)).toEqual(['a']);
    // An unsampled span still carries the trace on, with its own id.
    expect(unsampled.recording).toBe(false);
    expect(unsampled.traceparent()).toMatch(new RegExp(`^00-${PARENT.traceId}-[0-9a-f]{16}-00$`));
    expect(unsampled.context.spanId).not.toBe(PARENT.spanId);
  });

  it('refuses ratios outside 0 to 1', () => {
    expect(() => new Tracer({ sampleRatio: 1.5 })).toThrow(RangeError);
    expect(() => new Tracer({ sampleRatio: Number.NaN })).toThrow(RangeError);
  });
});

describe('spans', () => {
  it('records names, kinds, attributes, events, status and times', () => {
    const p = memory();
    const tracer = new Tracer({ processor: p });
    const span = tracer.startSpan('GET /x', {
      kind: SpanKind.SERVER,
      parent: { ...PARENT, sampled: true, tracestate: 'a=1' },
      attributes: { 'http.request.method': 'GET' },
    });
    span.setAttribute('http.response.status_code', 200).setAttribute('skipped', undefined);
    span.addEvent('cache.miss', { key: 'k' });
    span.setStatus(SpanStatus.OK, 'ignored for OK');
    span.end();
    span.end();
    span.setAttribute('late', true);
    expect(p.spans).toHaveLength(1);
    const [s] = p.spans as [ReadableSpan];
    expect(s).toMatchObject({
      name: 'GET /x',
      kind: SpanKind.SERVER,
      parentSpanId: PARENT.spanId,
      attributes: { 'http.request.method': 'GET', 'http.response.status_code': 200 },
      status: { code: SpanStatus.OK },
      context: { traceId: PARENT.traceId, sampled: true, tracestate: 'a=1' },
    });
    expect(s.events.map((e) => e.name)).toEqual(['cache.miss']);
    expect(s.endMs).toBeGreaterThanOrEqual(s.startMs);
    expect(Math.abs(s.startMs - Date.now())).toBeLessThan(1000);
  });

  it('records exceptions as events and an error status', () => {
    const p = memory();
    const span = new Tracer({ processor: p }).startSpan('x');
    span.recordException(new TypeError('bad input'));
    span.recordException('a string');
    span.end();
    const [s] = p.spans as [ReadableSpan];
    expect(s.status).toEqual({ code: SpanStatus.ERROR, message: 'a string' });
    expect(s.events[0]?.attributes).toMatchObject({
      'exception.type': 'TypeError',
      'exception.message': 'bad input',
    });
  });

  it('bounds attributes, events and value lengths', () => {
    const p = memory();
    const span = new Tracer({ processor: p }).startSpan('x');
    for (let i = 0; i < LIMITS.attributes + 10; i++) span.setAttribute(`a${i}`, i);
    span.setAttribute('a0', 'x'.repeat(LIMITS.valueLength * 2));
    for (let i = 0; i < LIMITS.events + 10; i++) span.addEvent('e', { v: 'y'.repeat(5000) });
    span.end();
    const [s] = p.spans as [ReadableSpan];
    expect(Object.keys(s.attributes)).toHaveLength(LIMITS.attributes);
    expect((s.attributes['a0'] as string).length).toBe(LIMITS.valueLength);
    expect(s.events).toHaveLength(LIMITS.events);
    expect((s.events[0]?.attributes['v'] as string).length).toBe(LIMITS.valueLength);
  });

  it('never ends before it started', () => {
    const p = memory();
    const span = new Tracer({ processor: p }).startSpan('x', { startMs: 1000 });
    span.end(500);
    expect(p.spans[0]).toMatchObject({ startMs: 1000, endMs: 1000 });
  });
});

describe('context', () => {
  it('makes spans started inside run() children of the active span, across awaits', async () => {
    const p = memory();
    const tracer = new Tracer({ processor: p });
    const root = tracer.startSpan('root', { parent: null });
    await tracer.run(root, async () => {
      expect(activeSpan()).toBe(root);
      expect(currentTraceparent()).toBe(root.traceparent());
      await new Promise((r) => setTimeout(r, 1));
      tracer.startSpan('child').end();
      // An explicit null parent starts a new trace even inside one.
      tracer.startSpan('fresh', { parent: null }).end();
    });
    root.end();
    expect(activeSpan()).toBeUndefined();
    expect(currentTraceparent()).toBeUndefined();
    const byName = Object.fromEntries(p.spans.map((s) => [s.name, s]));
    expect(byName['child']?.parentSpanId).toBe(root.context.spanId);
    expect(byName['child']?.context.traceId).toBe(root.context.traceId);
    expect(byName['fresh']?.parentSpanId).toBeUndefined();
    expect(byName['fresh']?.context.traceId).not.toBe(root.context.traceId);
  });

  it('trace() ends the span and records a rejection', async () => {
    const p = memory();
    const tracer = new Tracer({ processor: p });
    await expect(
      tracer.trace('ok', {}, async (span) => span.setAttribute('n', 1)),
    ).resolves.toBeDefined();
    await expect(
      tracer.trace('fails', {}, () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(p.spans.map((s) => [s.name, s.status.code])).toEqual([
      ['ok', SpanStatus.UNSET],
      ['fails', SpanStatus.ERROR],
    ]);
  });

  it('record() adds a finished child only under a recorded span', () => {
    const p = memory();
    const tracer = new Tracer({ processor: p });
    tracer.record('orphan', 1, 2);
    const parent = tracer.startSpan('parent', { parent: null });
    tracer.run(parent, () => {
      tracer.record('SELECT', 1000, 1003, {
        kind: SpanKind.CLIENT,
        attributes: { 'db.system.name': 'postgresql' },
      });
      tracer.record('UPDATE', 1000, 1001, { error: new Error('deadlock') });
    });
    const unsampled = tracer.startSpan('u', { parent: { ...PARENT, sampled: false } });
    tracer.run(unsampled, () => {
      tracer.record('hidden', 1, 2);
    });
    expect(p.spans.map((s) => s.name)).toEqual(['SELECT', 'UPDATE']);
    expect(p.spans[0]).toMatchObject({
      parentSpanId: parent.context.spanId,
      kind: SpanKind.CLIENT,
      startMs: 1000,
      endMs: 1003,
    });
    expect(p.spans[1]?.status.code).toBe(SpanStatus.ERROR);
  });
});

describe('a tracer without a processor', () => {
  it('records nothing but passes a remote context through', async () => {
    const tracer = new Tracer();
    expect(tracer.enabled).toBe(false);
    const passed = tracer.startSpan('x', { parent: { ...PARENT, sampled: true } });
    expect(passed.recording).toBe(false);
    expect(passed.traceparent()).toBe(`00-${PARENT.traceId}-${PARENT.spanId}-01`);
    const root = tracer.startSpan('y');
    expect(root.traceparent()).toBeUndefined();
    tracer.run(root, () => {
      expect(currentTraceparent()).toBeUndefined();
    });
    root.setAttribute('a', 1).addEvent('e').setStatus(SpanStatus.ERROR, 'x').end();
    expect(root.attributes).toEqual({});
    await tracer.forceFlush();
    await tracer.shutdown();
  });
});
