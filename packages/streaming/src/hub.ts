import type { Flag, Segment } from '@flagship/core';
import { SpanKind, type Span, type SpanContext, type Tracer } from '@flagship/telemetry';

export type KeyKind = 'server' | 'client';

/**
 * The minimum a subscriber needs from a response stream. The hub writes each
 * event as bytes encoded once and shared by every stream it goes to.
 */
export interface Sink {
  write(chunk: Uint8Array): boolean;
  end(): void;
  readonly writableLength: number;
}

/** One change to an environment's ruleset, as `ruleset_changes` records it. */
export interface Change {
  version: number;
  kind: 'flag' | 'segment';
  key: string;
  value: Flag | Segment | null;
  /** Checksum of the whole ruleset as of this version; null for changes recorded before checksums. */
  checksum: string | null;
}

/** The whole ruleset at one version, with its `put` event data serialised once. */
export interface StreamSnapshot {
  version: number;
  json: string;
}

/**
 * Where a hub reads rulesets and history from: Postgres on the server, the
 * upstream stream on a relay.
 */
export interface ChangeSource {
  snapshot(environmentId: string): Promise<StreamSnapshot>;
  /**
   * Changes after `version` in version order, or undefined when some of
   * them are no longer on record (pruned, or from before a restore).
   */
  changesSince(environmentId: string, version: number): Promise<Change[] | undefined>;
}

export type StreamEvent = 'put' | 'patch' | 'version';
export type DropReason = 'slow' | 'revoked' | 'gone';
/**
 * How a catch-up that had subscribers ended: it sent changes, resent the
 * snapshot because the changes were no longer on record, or failed.
 */
export type FanOutResult = 'changes' | 'snapshot' | 'error';

export interface HubLogger {
  error(obj: object, msg: string): void;
}

export interface HubOptions {
  source: ChangeSource;
  logger: HubLogger;
  /**
   * Records a span for each catch-up that reaches subscribers, as a child of
   * the context passed to notify(), such as the request that made the change.
   */
  tracer?: Tracer;
  heartbeatMs: number;
  maxStreams: number;
  maxStreamsPerKey: number;
  /** Bytes buffered for one client before it is considered too slow and dropped. */
  maxBufferedBytes?: number;
  /** Called for every event written, for metrics. */
  onEvent?: (event: StreamEvent) => void;
  /** Called for every stream the hub closes on its own, for metrics. */
  onDrop?: (reason: DropReason) => void;
  /**
   * Called after each catch-up that wrote to streams or failed, with the
   * seconds from notify() to its last write: time queued behind the previous
   * catch-up for the environment, the read of the changes and every write.
   * A catch-up with nothing to send is not reported.
   */
  onFanOut?: (seconds: number, result: FanOutResult) => void;
  /**
   * Called when an environment gets its first stream (true) or loses its
   * last one (false), so a relay can hold one upstream subscription per
   * environment for exactly as long as it is needed.
   */
  onEnvironment?: (environmentId: string, active: boolean) => void;
}

export interface Identity {
  kind: KeyKind;
  keyId: string;
  environmentId: string;
}

interface Subscriber extends Identity {
  sink: Sink;
  /** Highest version this subscriber has been sent. */
  sent: number;
  /** Events that arrived while the initial snapshot was being written. */
  backlog: Change[] | null;
}

export class StreamLimitError extends Error {}

/** The event a client key gets for a version. */
function versionFrame(version: number): Buffer {
  return Buffer.from(formatEvent('version', version, { version }));
}

export function formatEvent(event: string, id: number, data: unknown): string {
  return formatRaw(event, id, JSON.stringify(data));
}

/** An event whose data is JSON already; JSON.stringify never writes a newline. */
function formatRaw(event: string, id: number, json: string): string {
  return `id: ${id}\nevent: ${event}\ndata: ${json}\n\n`;
}

/** What one catch-up did; `idle` when it had no subscribers or nothing new. */
type CatchUp = Exclude<FanOutResult, 'error'> | 'idle';

/** The heartbeat comment, encoded once for every stream. */
const PING = Buffer.from(': ping\n\n');

/** One change as each key kind receives it, encoded on first use. */
interface Frames {
  patch?: Buffer;
  version?: Buffer;
}

/** Where a fan-out keeps the frames it has encoded, by change. */
type FrameCache = Pick<WeakMap<Change, Frames>, 'get' | 'set'>;

/**
 * Fans ruleset changes out to Server-Sent Events subscribers.
 *
 * Server keys get a `put` with the whole ruleset, then a `patch` per change;
 * client keys get a `version` event and fetch their values again. The hub
 * does not know where changes come from: `notify(environmentId)` tells it
 * that the source may have new ones, and it reads them from the source and
 * writes them out, serialised per environment so they leave in version
 * order. Reading from the source rather than trusting the notification
 * makes coalesced or missed notifications harmless.
 */
export class Hub {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly perKey = new Map<string, number>();
  private readonly broadcastVersion = new Map<string, number>();
  private readonly queues = new Map<string, Promise<void>>();
  /**
   * Encoded events, keyed by the change or snapshot they came from: a change
   * reaching ten thousand streams is serialised and encoded once, not ten
   * thousand times. Weak, so an entry lives as long as its source keeps the
   * object (the relay's history, the server's snapshot cache) and no longer.
   */
  private readonly frames = new WeakMap<Change, Frames>();
  private readonly puts = new WeakMap<StreamSnapshot, Buffer>();
  private readonly byKind: Record<KeyKind, number> = { server: 0, client: 0 };
  private total = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly maxBuffered: number;

  constructor(private readonly options: HubOptions) {
    this.maxBuffered = options.maxBufferedBytes ?? 1024 * 1024;
  }

  get connections(): number {
    return this.total;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Open streams by key kind. */
  counts(): Record<KeyKind, number> {
    return { ...this.byKind };
  }

  /** Environments with at least one open stream. */
  environments(): string[] {
    return [...this.subscribers.keys()];
  }

  /** Open streams for one key. */
  streamsFor(keyId: string): number {
    return this.perKey.get(keyId) ?? 0;
  }

  /** Keys with at least one open stream. */
  keys(): string[] {
    return [...this.perKey.keys()];
  }

  /** Starts the heartbeat that keeps idle streams from being cut by proxies. */
  startHeartbeat(): void {
    if (this.heartbeat !== null) return;
    this.heartbeat = setInterval(() => {
      for (const set of this.subscribers.values()) for (const s of set) this.write(s, PING);
    }, this.options.heartbeatMs);
    this.heartbeat.unref();
  }

  /**
   * The source may have changes for this environment: send them. `parent` is
   * the trace the change belongs to, if it came with one.
   */
  notify(environmentId: string, parent?: SpanContext): void {
    if (this.subscribers.has(environmentId)) this.enqueue(environmentId, parent);
  }

  /** Anything may have changed (the hub lost touch with its source): catch everyone up. */
  notifyAll(): void {
    for (const environmentId of this.subscribers.keys()) this.enqueue(environmentId);
  }

  /** Resolves once every catch-up queued so far has run. */
  async settled(): Promise<void> {
    while (this.queues.size > 0) await Promise.allSettled([...this.queues.values()]);
  }

  /** Serialises catch-up per environment so events go out in version order. */
  private enqueue(environmentId: string, parent?: SpanContext): void {
    const previous = this.queues.get(environmentId) ?? Promise.resolve();
    const onFanOut = this.options.onFanOut;
    const start = onFanOut === undefined ? 0 : performance.now();
    const next = previous
      .then(() => this.tracedCatchUp(environmentId, parent))
      .then(
        (result) => {
          if (result !== 'idle') onFanOut?.((performance.now() - start) / 1000, result);
        },
        (err: unknown) => {
          onFanOut?.((performance.now() - start) / 1000, 'error');
          this.options.logger.error({ err, environmentId }, 'stream catch-up failed');
        },
      );
    this.queues.set(environmentId, next);
    void next.finally(() => {
      if (this.queues.get(environmentId) === next) this.queues.delete(environmentId);
    });
  }

  private async tracedCatchUp(environmentId: string, parent?: SpanContext): Promise<CatchUp> {
    const tracer = this.options.tracer;
    if (tracer === undefined || !tracer.enabled) return this.catchUp(environmentId);
    // No parent: a catch-up after a reconnect, or an untraced change, starts its own trace.
    const span = tracer.startSpan('stream fan-out', {
      kind: SpanKind.CONSUMER,
      parent: parent ?? null,
      attributes: { 'flagship.environment_id': environmentId },
    });
    try {
      return await tracer.run(span, () => this.catchUp(environmentId, span));
    } catch (err) {
      span.recordException(err);
      throw err;
    } finally {
      span.end();
    }
  }

  private async catchUp(environmentId: string, span?: Span): Promise<CatchUp> {
    const set = this.subscribers.get(environmentId);
    span?.setAttribute('flagship.streams', set?.size ?? 0);
    if (set === undefined || set.size === 0) return 'idle';
    // A loop rather than Math.min(...spread): spreading tens of thousands of
    // subscribers as call arguments can overflow the stack.
    let from = this.broadcastVersion.get(environmentId);
    if (from === undefined) {
      from = Infinity;
      for (const s of set) from = Math.min(from, s.sent);
    }
    const changes = await this.options.source.changesSince(environmentId, from);
    if (changes === undefined) {
      // History was pruned past what we last sent: resend everything.
      const snapshot = await this.options.source.snapshot(environmentId);
      for (const s of set) this.sendSnapshot(s, snapshot);
      this.broadcastVersion.set(environmentId, snapshot.version);
      span?.setAttributes({ 'flagship.snapshot': true, 'flagship.version': snapshot.version });
      return 'snapshot';
    }
    span?.setAttribute('flagship.changes', changes.length);
    if (changes.length > 0) {
      span?.setAttributes({
        'flagship.from_version': from,
        'flagship.version': changes[changes.length - 1]?.version ?? from,
      });
    }
    // A traced fan-out tells server keys which trace delivered each patch, so
    // an app can tie what it received to the change's trace. Those frames
    // carry this fan-out's context, so they are encoded once per fan-out
    // rather than kept with the change.
    const traceparent = span?.traceparent();
    const frames = traceparent === undefined ? this.frames : new Map<Change, Frames>();
    for (const change of changes) {
      // Dropping a slow stream deletes it from the set, which a Set's
      // iterator tolerates: no copy of tens of thousands of entries per change.
      for (const s of set) this.deliver(s, change, frames, traceparent);
      this.broadcastVersion.set(environmentId, change.version);
    }
    return changes.length > 0 ? 'changes' : 'idle';
  }

  /**
   * Sends one change to one stream. `cache` holds the frames encoded for it so
   * far; `traceparent` is the fan-out's trace context, added to patches.
   */
  private deliver(
    s: Subscriber,
    change: Change,
    cache: FrameCache = this.frames,
    traceparent?: string,
  ): void {
    if (s.backlog !== null) {
      s.backlog.push(change);
      return;
    }
    if (change.version <= s.sent) return;
    s.sent = change.version;
    let frames = cache.get(change);
    if (frames === undefined) {
      frames = {};
      cache.set(change, frames);
    }
    if (s.kind === 'server') {
      frames.patch ??= Buffer.from(
        formatEvent('patch', change.version, {
          kind: change.kind,
          key: change.key,
          value: change.value,
          ...(change.checksum === null ? {} : { checksum: change.checksum }),
          ...(traceparent === undefined ? {} : { traceparent }),
        }),
      );
      this.write(s, frames.patch);
      this.options.onEvent?.('patch');
    } else {
      frames.version ??= versionFrame(change.version);
      this.write(s, frames.version);
      this.options.onEvent?.('version');
    }
  }

  private sendSnapshot(s: Subscriber, snapshot: StreamSnapshot): void {
    const { version } = snapshot;
    s.sent = version;
    if (s.kind === 'server') {
      // The snapshot's JSON is made once per version and encoded once per
      // snapshot, not once per stream: a reconnect storm shares one buffer.
      let put = this.puts.get(snapshot);
      if (put === undefined) {
        put = Buffer.from(formatRaw('put', version, snapshot.json));
        this.puts.set(snapshot, put);
      }
      this.write(s, put);
      this.options.onEvent?.('put');
    } else {
      this.write(s, versionFrame(version));
      this.options.onEvent?.('version');
    }
  }

  private write(s: Subscriber, chunk: Uint8Array): void {
    if (s.sink.writableLength > this.maxBuffered) {
      // A client this far behind will resume from its last id on reconnect.
      this.end(s, 'slow');
      return;
    }
    s.sink.write(chunk);
  }

  /** Whether a new stream for this key would be within the limits. */
  canAccept(identity: { kind: KeyKind; keyId: string }): string | undefined {
    if (this.closed) return 'server is shutting down';
    if (this.total >= this.options.maxStreams) return 'this server has reached its stream limit';
    const keyCount = this.perKey.get(identity.keyId) ?? 0;
    if (identity.kind === 'server' && keyCount >= this.options.maxStreamsPerKey) {
      return 'this key has reached its stream limit';
    }
    return undefined;
  }

  /**
   * Registers a stream and brings it up to date. With `lastEventId` it sends
   * only the changes after that version when they are still on record,
   * otherwise a full `put`. Throws StreamLimitError when a limit is reached.
   */
  async subscribe(
    identity: Identity,
    sink: Sink,
    lastEventId: number | undefined,
  ): Promise<() => void> {
    const refused = this.canAccept(identity);
    if (refused !== undefined) throw new StreamLimitError(refused);
    const { source } = this.options;
    const keyCount = this.perKey.get(identity.keyId) ?? 0;
    const s: Subscriber = { ...identity, sink, sent: 0, backlog: [] };
    let set = this.subscribers.get(identity.environmentId);
    const first = set === undefined;
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(identity.environmentId, set);
    }
    set.add(s);
    this.total++;
    this.byKind[s.kind]++;
    this.perKey.set(identity.keyId, keyCount + 1);
    if (first) this.options.onEnvironment?.(identity.environmentId, true);

    try {
      const snapshot = await source.snapshot(identity.environmentId);
      let resumed = false;
      if (lastEventId !== undefined && lastEventId <= snapshot.version) {
        const missed = await source.changesSince(identity.environmentId, lastEventId);
        if (missed !== undefined) {
          s.sent = lastEventId;
          const backlog = s.backlog;
          s.backlog = null;
          for (const change of missed) this.deliver(s, change);
          s.backlog = backlog;
          resumed = true;
          if (s.kind === 'client' && missed.length === 0) {
            this.write(s, versionFrame(lastEventId));
          }
        }
      }
      if (!resumed) this.sendSnapshot(s, snapshot);
      // Close the gap between the snapshot we read and changes broadcast meanwhile.
      const later = (await source.changesSince(identity.environmentId, s.sent)) ?? [];
      const backlog = s.backlog ?? [];
      s.backlog = null;
      for (const change of [...later, ...backlog].sort((a, b) => a.version - b.version)) {
        this.deliver(s, change);
      }
      // Only the first stream of an environment sets where catch-up starts.
      // Moving it forward for a later one would skip the streams already
      // open past a change this one read for itself before its broadcast;
      // catch-up from the old point reaches this stream too, and it skips
      // what it already has.
      if (
        this.subscribers.get(identity.environmentId)?.has(s) === true &&
        !this.broadcastVersion.has(identity.environmentId)
      ) {
        this.broadcastVersion.set(identity.environmentId, s.sent);
      }
    } catch (err) {
      this.remove(s);
      throw err;
    }
    return () => {
      this.remove(s);
    };
  }

  private remove(s: Subscriber): void {
    const set = this.subscribers.get(s.environmentId);
    if (set?.delete(s) !== true) return;
    this.total--;
    this.byKind[s.kind]--;
    const n = (this.perKey.get(s.keyId) ?? 1) - 1;
    if (n <= 0) this.perKey.delete(s.keyId);
    else this.perKey.set(s.keyId, n);
    if (set.size === 0) {
      this.subscribers.delete(s.environmentId);
      this.broadcastVersion.delete(s.environmentId);
      this.options.onEnvironment?.(s.environmentId, false);
    }
  }

  private end(s: Subscriber, reason: DropReason): void {
    this.options.onDrop?.(reason);
    this.remove(s);
    s.sink.end();
  }

  /** Closes every stream opened with a key that has just been revoked. */
  revoke(keyId: string): void {
    if (!this.perKey.has(keyId)) return;
    for (const set of [...this.subscribers.values()]) {
      for (const s of [...set]) if (s.keyId === keyId) this.end(s, 'revoked');
    }
  }

  /**
   * Closes every stream for an environment this hub can no longer serve, so
   * its clients reconnect elsewhere.
   */
  drop(environmentId: string): void {
    const set = this.subscribers.get(environmentId);
    if (set === undefined) return;
    for (const s of [...set]) this.end(s, 'gone');
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const set of [...this.subscribers.values()]) {
      for (const s of [...set]) {
        this.remove(s);
        s.sink.end();
      }
    }
    await Promise.allSettled([...this.queues.values()]);
  }
}
