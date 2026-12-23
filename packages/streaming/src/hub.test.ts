import { SpanKind, SpanStatus, Tracer, type ReadableSpan } from '@flagship/telemetry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatEvent,
  Hub,
  StreamLimitError,
  type Change,
  type ChangeSource,
  type DropReason,
  type HubOptions,
  type Sink,
  type StreamEvent,
} from './hub.js';

class MemorySink implements Sink {
  chunks: string[] = [];
  ended = false;
  writableLength = 0;
  write(chunk: Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk).toString('utf8'));
    return true;
  }
  end(): void {
    this.ended = true;
  }
  events(name: string): string[] {
    return this.chunks.filter((c) => c.includes(`event: ${name}\n`));
  }
  ids(): number[] {
    return this.chunks.flatMap((c) => {
      const m = /^id: (\d+)\n/.exec(c);
      return m?.[1] === undefined ? [] : [Number(m[1])];
    });
  }
}

/** An environment's history kept in memory, with everything before `pruned` forgotten. */
class MemorySource implements ChangeSource {
  version = 3;
  pruned = 0;
  log: Change[] = [1, 2, 3].map((v) => change(v));
  snapshots = 0;
  gate: Promise<void> | undefined;

  async snapshot(environmentId: string) {
    this.snapshots++;
    if (this.gate !== undefined) await this.gate;
    return {
      version: this.version,
      json: JSON.stringify({ environment: environmentId, version: this.version }),
    };
  }
  async changesSince(_environmentId: string, version: number) {
    if (version < this.pruned) return undefined;
    return this.log.filter((c) => c.version > version);
  }
  push(): Change {
    this.version++;
    const c = change(this.version);
    this.log.push(c);
    return c;
  }
}

function change(version: number): Change {
  return {
    version,
    kind: 'flag',
    key: `f${version}`,
    value: null,
    checksum: version % 2 === 0 ? null : 'a'.repeat(64),
  };
}

const hubs: Hub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close();
});

function hubWith(source: ChangeSource, extra: Partial<HubOptions> = {}) {
  const events: StreamEvent[] = [];
  const drops: DropReason[] = [];
  const environments: [string, boolean][] = [];
  const errors: unknown[] = [];
  const hub = new Hub({
    source,
    logger: { error: (obj) => errors.push(obj) },
    heartbeatMs: 60_000,
    maxStreams: 100,
    maxStreamsPerKey: 10,
    onEvent: (e) => events.push(e),
    onDrop: (r) => drops.push(r),
    onEnvironment: (id, active) => environments.push([id, active]),
    ...extra,
  });
  hubs.push(hub);
  return { hub, events, drops, environments, errors };
}

const server = (keyId = 'k', environmentId = 'e') => ({
  kind: 'server' as const,
  keyId,
  environmentId,
});
const client = (keyId = 'c', environmentId = 'e') => ({
  kind: 'client' as const,
  keyId,
  environmentId,
});

describe('Hub', () => {
  it('sends a put, then a patch for each change in order, once each', async () => {
    const source = new MemorySource();
    const { hub, events } = hubWith(source);
    const sink = new MemorySink();
    await hub.subscribe(server(), sink, undefined);
    expect(sink.chunks[0]).toBe('id: 3\nevent: put\ndata: {"environment":"e","version":3}\n\n');
    source.push();
    source.push();
    hub.notify('e');
    hub.notify('e');
    await hub.settled();
    expect(sink.ids()).toEqual([3, 4, 5]);
    expect(sink.events('patch')[0]).toBe(
      'id: 4\nevent: patch\ndata: {"kind":"flag","key":"f4","value":null}\n\n',
    );
    expect(sink.events('patch')[1]).toContain(`"checksum":"${'a'.repeat(64)}"`);
    expect(events).toEqual(['put', 'patch', 'patch']);
  });

  it('encodes each event once and writes the same bytes to every stream', async () => {
    const source = new MemorySource();
    // A source that keeps its snapshot object, as the server's cache and the relay do.
    const snapshot = await source.snapshot('e');
    const shared: ChangeSource = {
      snapshot: () => Promise.resolve(snapshot),
      changesSince: (id, v) => source.changesSince(id, v),
    };
    const { hub } = hubWith(shared);
    const writes: Uint8Array[][] = [];
    const raw = (): Sink => {
      const mine: Uint8Array[] = [];
      writes.push(mine);
      return { writableLength: 0, write: (c) => mine.push(c) > 0, end: () => {} };
    };
    for (let i = 0; i < 3; i++) await hub.subscribe(server(`k${i}`), raw(), undefined);
    for (let i = 0; i < 2; i++) await hub.subscribe(client(`c${i}`), raw(), undefined);
    source.push();
    hub.notify('e');
    await hub.settled();
    const [a, b, c, d, e] = writes;
    // The put and the patch are one buffer each, shared by every server stream.
    expect(a).toHaveLength(2);
    expect(b![0]).toBe(a![0]);
    expect(c![0]).toBe(a![0]);
    expect(b![1]).toBe(a![1]);
    expect(c![1]).toBe(a![1]);
    expect(Buffer.from(a![1]!).toString()).toBe(
      'id: 4\nevent: patch\ndata: {"kind":"flag","key":"f4","value":null}\n\n',
    );
    // Client streams share their own version event for the change.
    expect(e![1]).toBe(d![1]);
    expect(Buffer.from(d![1]!).toString()).toBe(formatEvent('version', 4, { version: 4 }));
    // A heartbeat is one buffer for everyone too.
    vi.useFakeTimers();
    try {
      const ticking = hubWith(shared, { heartbeatMs: 1000 }).hub;
      const one = raw();
      const two = raw();
      await ticking.subscribe(server('h1'), one, undefined);
      await ticking.subscribe(server('h2'), two, undefined);
      ticking.startHeartbeat();
      vi.advanceTimersByTime(1000);
      const [p1, p2] = writes.slice(-2).map((w) => w.at(-1));
      expect(Buffer.from(p1!).toString()).toBe(': ping\n\n');
      expect(p2).toBe(p1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts open streams by kind as they come and go', async () => {
    const source = new MemorySource();
    const { hub } = hubWith(source);
    const closers = [];
    for (let i = 0; i < 3; i++)
      closers.push(await hub.subscribe(server(`k${i}`), new MemorySink(), undefined));
    closers.push(await hub.subscribe(client('c', 'other'), new MemorySink(), undefined));
    expect(hub.counts()).toEqual({ server: 3, client: 1 });
    closers[0]!();
    closers[0]!(); // closing twice counts once
    closers[3]!();
    expect(hub.counts()).toEqual({ server: 2, client: 0 });
    // The returned counts are a copy, not the hub's own tally.
    hub.counts().server = 99;
    expect(hub.counts().server).toBe(2);
    await hub.close();
    expect(hub.counts()).toEqual({ server: 0, client: 0 });
  });

  it('tells client streams only the version', async () => {
    const source = new MemorySource();
    const { hub } = hubWith(source);
    const sink = new MemorySink();
    await hub.subscribe(client(), sink, undefined);
    source.push();
    hub.notify('e');
    await hub.settled();
    expect(sink.chunks).toEqual([
      formatEvent('version', 3, { version: 3 }),
      formatEvent('version', 4, { version: 4 }),
    ]);
  });

  it('resumes from Last-Event-ID with exactly the missed changes', async () => {
    const source = new MemorySource();
    const { hub } = hubWith(source);
    const sink = new MemorySink();
    await hub.subscribe(server(), sink, 1);
    expect(sink.ids()).toEqual([2, 3]);
    expect(sink.events('put')).toHaveLength(0);
    // A client already up to date hears its version again, so it knows it is.
    const current = new MemorySink();
    await hub.subscribe(client(), current, 3);
    expect(current.chunks).toEqual([formatEvent('version', 3, { version: 3 })]);
  });

  it('sends a put when the history was pruned or the id is from the future', async () => {
    const source = new MemorySource();
    source.pruned = 2;
    const { hub } = hubWith(source);
    const old = new MemorySink();
    await hub.subscribe(server(), old, 1);
    expect(old.events('put')).toHaveLength(1);
    const future = new MemorySink();
    await hub.subscribe(server(), future, 99);
    expect(future.ids()).toEqual([3]);
    expect(future.events('put')).toHaveLength(1);
  });

  it('resends a put to everyone when the source lost the history it was sending from', async () => {
    const source = new MemorySource();
    const { hub } = hubWith(source);
    const sinks = [new MemorySink(), new MemorySink()];
    for (const s of sinks) await hub.subscribe(server(), s, undefined);
    source.push();
    source.push();
    source.pruned = 5;
    hub.notifyAll();
    await hub.settled();
    for (const s of sinks) expect(s.ids()).toEqual([3, 5]);
    expect(sinks[0]!.events('put')).toHaveLength(2);
  });

  it('holds changes that arrive while a snapshot is being read, and never skips the streams already open (#98)', async () => {
    const source = new MemorySource();
    const { hub } = hubWith(source);
    const early = new MemorySink();
    await hub.subscribe(server('a'), early, undefined);
    let open!: () => void;
    source.gate = new Promise((r) => (open = r));
    const sink = new MemorySink();
    const joining = hub.subscribe(server('b'), sink, undefined);
    // The snapshot below is read at version 4, and 5 arrives while it is.
    source.push();
    hub.notify('e');
    await hub.settled();
    source.push();
    open();
    source.gate = undefined;
    await joining;
    hub.notify('e');
    await hub.settled();
    expect(sink.ids()).toEqual([5]);
    expect(early.ids()).toEqual([3, 4, 5]);
  });

  it('enforces the total and per-key limits, but not per client key', async () => {
    const { hub } = hubWith(new MemorySource(), { maxStreams: 3, maxStreamsPerKey: 1 });
    await hub.subscribe(server('k'), new MemorySink(), undefined);
    expect(hub.canAccept(server('k'))).toBe('this key has reached its stream limit');
    await expect(hub.subscribe(server('k'), new MemorySink(), undefined)).rejects.toBeInstanceOf(
      StreamLimitError,
    );
    await hub.subscribe(client('c'), new MemorySink(), undefined);
    await hub.subscribe(client('c'), new MemorySink(), undefined);
    expect(hub.canAccept(client('d'))).toBe('this server has reached its stream limit');
    expect(hub.counts()).toEqual({ server: 1, client: 2 });
    expect(hub.streamsFor('c')).toBe(2);
    expect(hub.keys().sort()).toEqual(['c', 'k']);
  });

  it('drops a stream that stops reading', async () => {
    const source = new MemorySource();
    const { hub, drops } = hubWith(source, { maxBufferedBytes: 10 });
    const sink = new MemorySink();
    await hub.subscribe(server(), sink, undefined);
    sink.writableLength = 11;
    source.push();
    hub.notify('e');
    await hub.settled();
    expect(sink.ended).toBe(true);
    expect(drops).toEqual(['slow']);
    expect(hub.connections).toBe(0);
  });

  it('closes the streams of a revoked key and of an environment it can no longer serve', async () => {
    const { hub, drops } = hubWith(new MemorySource());
    const a = new MemorySink();
    const b = new MemorySink();
    const c = new MemorySink();
    await hub.subscribe(server('a'), a, undefined);
    await hub.subscribe(server('b'), b, undefined);
    await hub.subscribe(server('c', 'other'), c, undefined);
    hub.revoke('nobody');
    hub.revoke('a');
    expect([a.ended, b.ended, c.ended]).toEqual([true, false, false]);
    hub.drop('e');
    hub.drop('missing');
    expect(b.ended).toBe(true);
    expect(drops).toEqual(['revoked', 'gone']);
    expect(hub.environments()).toEqual(['other']);
  });

  it('reports when an environment gains its first stream and loses its last', async () => {
    const { hub, environments } = hubWith(new MemorySource());
    const stop1 = await hub.subscribe(server('a'), new MemorySink(), undefined);
    const stop2 = await hub.subscribe(client('b'), new MemorySink(), undefined);
    stop1();
    stop1();
    expect(environments).toEqual([['e', true]]);
    stop2();
    expect(environments).toEqual([
      ['e', true],
      ['e', false],
    ]);
  });

  it('removes a stream whose snapshot could not be read and passes the error on', async () => {
    const source = new MemorySource();
    source.snapshot = () => Promise.reject(new Error('upstream is down'));
    const { hub, environments } = hubWith(source);
    await expect(hub.subscribe(server(), new MemorySink(), undefined)).rejects.toThrow(
      'upstream is down',
    );
    expect(hub.connections).toBe(0);
    expect(environments).toEqual([
      ['e', true],
      ['e', false],
    ]);
  });

  it('logs a failed catch-up and keeps serving', async () => {
    const source = new MemorySource();
    const { hub, errors } = hubWith(source);
    const sink = new MemorySink();
    await hub.subscribe(server(), sink, undefined);
    const real = source.changesSince.bind(source);
    source.changesSince = () => Promise.reject(new Error('read failed'));
    source.push();
    hub.notify('e');
    await hub.settled();
    expect(errors).toHaveLength(1);
    source.changesSince = real;
    hub.notify('e');
    await hub.settled();
    expect(sink.ids()).toEqual([3, 4]);
  });

  it('sends heartbeats and ends every stream on close', async () => {
    vi.useFakeTimers();
    try {
      const { hub } = hubWith(new MemorySource(), { heartbeatMs: 1000 });
      hub.startHeartbeat();
      hub.startHeartbeat();
      const sink = new MemorySink();
      await hub.subscribe(client(), sink, undefined);
      vi.advanceTimersByTime(2500);
      expect(sink.chunks.filter((c) => c === ': ping\n\n')).toHaveLength(2);
      await hub.close();
      expect(sink.ended).toBe(true);
      expect(hub.isClosed).toBe(true);
      expect(hub.canAccept(client())).toBe('server is shutting down');
    } finally {
      vi.useRealTimers();
    }
  });

  it('times each fan-out from notify to its last write, including time queued', async () => {
    const source = new MemorySource();
    const fanOuts: [number, string][] = [];
    const { hub } = hubWith(source, { onFanOut: (s, r) => fanOuts.push([s, r]) });
    // Nobody to send to: nothing is timed.
    hub.notify('e');
    await hub.settled();
    expect(fanOuts).toEqual([]);
    const sink = new MemorySink();
    await hub.subscribe(server(), sink, undefined);

    // The second catch-up waits for the first, whose read is held for 30 ms.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const real = source.changesSince.bind(source);
    source.changesSince = async (id, version) => {
      await held;
      return real(id, version);
    };
    source.push();
    hub.notify('e');
    source.push();
    hub.notify('e');
    setTimeout(release, 30);
    await hub.settled();
    // The first sent both changes, so the second had nothing left to send.
    expect(fanOuts.map(([, r]) => r)).toEqual(['changes']);
    expect(fanOuts[0]?.[0]).toBeGreaterThanOrEqual(0.025);
    expect(fanOuts[0]?.[0]).toBeLessThan(5);
    expect(sink.ids()).toEqual([3, 4, 5]);

    source.changesSince = real;
    source.pruned = 10;
    source.version = 12;
    hub.notify('e');
    await hub.settled();
    source.changesSince = () => Promise.reject(new Error('read failed'));
    hub.notify('e');
    await hub.settled();
    expect(fanOuts.map(([, r]) => r)).toEqual(['changes', 'snapshot', 'error']);
    for (const [seconds] of fanOuts) expect(seconds).toBeGreaterThanOrEqual(0);
  });

  it('notifies nobody for an environment without streams', async () => {
    const source = new MemorySource();
    const spy = vi.spyOn(source, 'changesSince');
    const { hub } = hubWith(source);
    hub.notify('e');
    await hub.settled();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('Hub tracing', () => {
  function traced(source: ChangeSource) {
    const spans: ReadableSpan[] = [];
    const tracer = new Tracer({
      processor: {
        onEnd: (span) => spans.push(span),
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    });
    return { spans, tracer, ...hubWith(source, { tracer }) };
  }

  const PARENT = {
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    sampled: true,
  };

  it('records a fan-out span under the change trace, with what was sent', async () => {
    const source = new MemorySource();
    const { hub, spans } = traced(source);
    await hub.subscribe(server('a'), new MemorySink(), undefined);
    await hub.subscribe(client('b'), new MemorySink(), undefined);
    source.push();
    source.push();
    hub.notify('e', PARENT);
    await hub.settled();
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      name: 'stream fan-out',
      kind: SpanKind.CONSUMER,
      parentSpanId: PARENT.spanId,
      context: { traceId: PARENT.traceId },
      attributes: {
        'flagship.environment_id': 'e',
        'flagship.streams': 2,
        'flagship.changes': 2,
        'flagship.from_version': 3,
        'flagship.version': 5,
      },
    });
  });

  it("puts the fan-out's traceparent on the patches it sends, encoded once per fan-out", async () => {
    const source = new MemorySource();
    const { hub, spans } = traced(source);
    const a = new MemorySink();
    const b = new MemorySink();
    const c = new MemorySink();
    await hub.subscribe(server('a'), a, undefined);
    await hub.subscribe(server('b'), b, undefined);
    await hub.subscribe(client('c'), c, undefined);
    source.push();
    source.push();
    hub.notify('e', PARENT);
    await hub.settled();
    const span = spans[0];
    expect(span).toBeDefined();
    const traceparent = `00-${PARENT.traceId}-${span?.context.spanId ?? ''}-01`;
    const patches = a
      .events('patch')
      .map((e) => JSON.parse(/data: (.*)/.exec(e)?.[1] ?? '') as unknown);
    expect(patches).toEqual([
      { kind: 'flag', key: 'f4', value: null, traceparent },
      { kind: 'flag', key: 'f5', value: null, checksum: 'a'.repeat(64), traceparent },
    ]);
    // Both streams got the very same bytes; client keys still get only the version.
    expect(b.events('patch')).toEqual(a.events('patch'));
    expect(c.events('version').at(-1)).toBe(formatEvent('version', 5, { version: 5 }));

    // The next fan-out has a context of its own, not the frames of the first.
    const next = source.push();
    hub.notify('e', { ...PARENT, spanId: '1111111111111111' });
    await hub.settled();
    expect(spans[1]?.parentSpanId).toBe('1111111111111111');
    expect(a.events('patch').at(-1)).toContain(
      `"traceparent":"00-${PARENT.traceId}-${spans[1]?.context.spanId ?? ''}-01"`,
    );
    expect(next.version).toBe(6);
  });

  it('passes an unsampled trace on without recording it, and sends plain patches untraced', async () => {
    const source = new MemorySource();
    const { hub, spans } = traced(source);
    const sink = new MemorySink();
    await hub.subscribe(server(), sink, undefined);
    source.push();
    hub.notify('e', { ...PARENT, sampled: false });
    await hub.settled();
    expect(spans).toHaveLength(0);
    expect(sink.events('patch')[0]).toMatch(
      new RegExp(`"traceparent":"00-${PARENT.traceId}-[0-9a-f]{16}-00"`),
    );

    const plain = hubWith(source);
    const untraced = new MemorySink();
    await plain.hub.subscribe(server('p'), untraced, undefined);
    source.push();
    plain.hub.notify('e', PARENT);
    await plain.hub.settled();
    expect(untraced.events('patch')).toEqual([
      formatEvent('patch', 5, { kind: 'flag', key: 'f5', value: null, checksum: 'a'.repeat(64) }),
    ]);
  });

  it('starts its own trace for a resend after lost history, and records failures', async () => {
    const source = new MemorySource();
    const { hub, spans, errors } = traced(source);
    await hub.subscribe(server(), new MemorySink(), undefined);
    source.push();
    source.pruned = 5;
    hub.notifyAll();
    await hub.settled();
    expect(spans[0]?.parentSpanId).toBeUndefined();
    expect(spans[0]?.attributes).toMatchObject({
      'flagship.snapshot': true,
      'flagship.version': 4,
    });

    vi.spyOn(source, 'changesSince').mockRejectedValueOnce(new Error('database is down'));
    hub.notify('e', PARENT);
    await hub.settled();
    expect(spans[1]?.status).toEqual({ code: SpanStatus.ERROR, message: 'database is down' });
    expect(errors).toHaveLength(1);
  });
});
