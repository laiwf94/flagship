import { createHash } from 'node:crypto';
import {
  RulesetDigest,
  validateFlag,
  validateRuleset,
  validateSegment,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core';
import { SseParser, type SseMessage } from '@flagship/node';
import type { Change, StreamSnapshot } from '@flagship/streaming';

const sha256 = (text: string): Uint8Array => createHash('sha256').update(text, 'utf8').digest();

export interface FeedLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface FeedOptions {
  upstream: string;
  environmentId: string;
  logger: FeedLogger;
  /** Changes kept for resuming streams and answering ?since=; older ones fall back to a put. */
  historyLimit: number;
  /** Reconnect when the upstream stream is silent this long (the server pings every 15 s). */
  idleTimeoutMs: number;
  /** First and largest delay between upstream reconnects; jittered. */
  reconnectMs: { initial: number; max: number };
  /** Something new to send: a verified put or patch. */
  onUpdate: () => void;
  /** The upstream refused this key: it is unknown or was revoked. */
  onKeyRejected: (raw: string) => void;
  /** No server key is left to subscribe with. */
  onKeyless: () => void;
}

/** The current ruleset and how it got there. */
export interface FeedState {
  version: number;
  ruleset: Ruleset;
  /** Whether the upstream sends checksums, without which deltas can't be verified. */
  checksummed: boolean;
}

/** Why the feed is reconnecting without Last-Event-ID, which brings a whole put. */
type Resync = { reason: string; meta?: Record<string, unknown> };

/**
 * One environment's upstream subscription: a single `GET /sdk/v1/stream`
 * to the server, however many SDK streams the relay holds for it.
 *
 * It checks everything the way an SDK does before passing it on: a put must
 * be a valid ruleset whose checksum matches its contents, a patch must be
 * the next version, a valid entry, and give the checksum it carries. Anything
 * else drops the connection and reconnects without Last-Event-ID, so the
 * server starts again with a put; the ruleset the relay holds stays as it was
 * until a verified one replaces it. The last `historyLimit` changes are kept
 * so SDK streams resume with patches rather than a put.
 */
export class EnvironmentFeed {
  private state: FeedState | undefined;
  /**
   * The current version's `put` data, one object per version: the hub encodes
   * each snapshot object once, so handing every stream the same one shares the bytes.
   */
  private snap: StreamSnapshot | undefined;
  private log: Change[] = [];
  /** The version before the oldest change in the log: changes after it are on record. */
  private logBase = -1;
  private readonly keys: string[] = [];
  private controller: AbortController | null = null;
  private timer: NodeJS.Timeout | null = null;
  private idle: NodeJS.Timeout | null = null;
  private failures = 0;
  private resync = false;
  private stopped = false;
  private running = false;
  private readonly waiters = new Set<() => void>();
  /** Upstream connections made, for tests and metrics. */
  connects = 0;
  /** Times the feed threw away what the upstream sent and asked for a put. */
  resyncs = 0;
  connected = false;

  constructor(private readonly o: FeedOptions) {}

  get current(): FeedState | undefined {
    return this.state;
  }

  /** The server key the feed subscribes with, if it holds one. */
  get key(): string | undefined {
    return this.keys[0];
  }

  get hasKey(): boolean {
    return this.keys.length > 0;
  }

  /** Adds a server key to subscribe with; the first one starts the subscription. */
  addKey(raw: string): void {
    if (this.keys.includes(raw)) return;
    this.keys.push(raw);
    if (!this.running && !this.stopped) {
      this.running = true;
      this.connect();
    }
  }

  /** Forgets a key (it was revoked); the subscription moves to another one if it used this. */
  removeKey(raw: string): void {
    const at = this.keys.indexOf(raw);
    if (at < 0) return;
    this.keys.splice(at, 1);
    if (at === 0 && this.running) this.restart(0);
  }

  /** Resolves when the feed holds a verified ruleset, or rejects after `timeoutMs`. */
  ready(timeoutMs: number): Promise<FeedState> {
    if (this.state !== undefined) return Promise.resolve(this.state);
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        if (this.state !== undefined) resolve(this.state);
        else reject(new Error('the relay has no ruleset for this environment yet'));
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      this.waiters.add(done);
    });
  }

  /** The `put` event data for the current version, serialised once per version. */
  snapshot(): StreamSnapshot {
    const state = this.state;
    if (state === undefined) throw new Error('the relay has no ruleset for this environment yet');
    this.snap ??= { version: state.version, json: JSON.stringify(state.ruleset) };
    return this.snap;
  }

  /**
   * Starts from a ruleset the relay already trusts (one from a signed
   * offline bundle) before anything has come from the upstream. It is
   * checked like a put; the first connection then asks for the changes
   * since its version.
   */
  seed(ruleset: Ruleset): void {
    if (this.state !== undefined) throw new Error('the feed already holds a ruleset');
    const failed = this.put(ruleset, JSON.stringify(ruleset));
    if (failed !== undefined) throw new Error(failed.reason);
  }

  /** Changes after `version`, or undefined when they are not all on record here. */
  changesSince(version: number): Change[] | undefined {
    const state = this.state;
    if (state === undefined || version > state.version || version < this.logBase) return undefined;
    // The log is in version order, one change per version.
    return this.log.slice(version - this.logBase);
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.idle !== null) clearTimeout(this.idle);
    this.timer = null;
    this.idle = null;
    this.controller?.abort();
    this.controller = null;
    for (const w of [...this.waiters]) w();
  }

  private restart(delayMs: number): void {
    this.controller?.abort();
    this.controller = null;
    this.connected = false;
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delayMs);
    this.timer.unref();
  }

  private backoff(): number {
    const { initial, max } = this.o.reconnectMs;
    const ceiling = Math.min(max, initial * 2 ** Math.min(this.failures, 16));
    this.failures++;
    return ceiling / 2 + Math.random() * (ceiling / 2);
  }

  private connect(): void {
    if (this.stopped) return;
    const key = this.keys[0];
    if (key === undefined) {
      this.running = false;
      this.o.onKeyless();
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.connects++;
    void this.run(key, controller).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      this.o.logger.warn(
        { err, environment: this.o.environmentId },
        'upstream stream failed; reconnecting',
      );
      this.restart(this.backoff());
    });
  }

  private armIdle(controller: AbortController): void {
    if (this.idle !== null) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.o.logger.warn(
        { environment: this.o.environmentId, idleMs: this.o.idleTimeoutMs },
        'upstream stream went quiet; reconnecting',
      );
      controller.abort();
      this.restart(this.backoff());
    }, this.o.idleTimeoutMs);
    this.idle.unref();
  }

  private async run(key: string, controller: AbortController): Promise<void> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      accept: 'text/event-stream',
    };
    if (this.state !== undefined && !this.resync)
      headers['last-event-id'] = String(this.state.version);
    this.armIdle(controller);
    const res = await fetch(new URL('/sdk/v1/stream', this.o.upstream), {
      headers,
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      if (controller.signal.aborted) return;
      this.o.logger.warn(
        { environment: this.o.environmentId, status: res.status },
        'upstream refused the key this relay subscribed with',
      );
      const at = this.keys.indexOf(key);
      if (at >= 0) this.keys.splice(at, 1);
      this.o.onKeyRejected(key);
      this.restart(0);
      return;
    }
    if (res.status !== 200 || res.body === null) {
      await res.body?.cancel();
      throw new Error(`upstream answered ${res.status}`);
    }
    this.connected = true;
    this.resync = false;
    const parser = new SseParser();
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (controller.signal.aborted) return;
      this.armIdle(controller);
      for (const message of parser.feed(decoder.decode(chunk, { stream: true }))) {
        const failed = this.handle(message);
        if (failed !== undefined) {
          this.resyncs++;
          this.resync = true;
          this.o.logger.warn(
            { environment: this.o.environmentId, ...failed.meta },
            `${failed.reason}; asking the upstream for the whole ruleset`,
          );
          controller.abort();
          this.restart(this.backoff());
          return;
        }
      }
    }
    if (controller.signal.aborted) return;
    throw new Error('upstream closed the stream');
  }

  private handle(message: SseMessage): Resync | undefined {
    let data: unknown;
    try {
      data = JSON.parse(message.data);
    } catch {
      return { reason: `the upstream sent a ${message.event} that is not JSON` };
    }
    if (message.event === 'put') return this.put(data, message.data);
    if (message.event === 'patch') return this.patch(data, message.id);
    return undefined;
  }

  private put(data: unknown, raw: string): Resync | undefined {
    const result = validateRuleset(data);
    if (!result.ok) return { reason: 'the upstream sent a ruleset that is not valid' };
    // Keep exactly what the server sent: its checksum covers these values.
    const ruleset = data as Ruleset;
    const digest = RulesetDigest.of(ruleset, sha256);
    if (ruleset.checksum !== undefined && digest.checksum !== ruleset.checksum) {
      return {
        reason: 'the upstream sent a ruleset whose checksum does not match',
        meta: { version: ruleset.version },
      };
    }
    const before = this.state;
    if (
      before !== undefined &&
      before.version === ruleset.version &&
      before.ruleset.checksum !== undefined &&
      before.ruleset.checksum === ruleset.checksum
    ) {
      // A reconnect that found nothing new.
      this.failures = 0;
      return undefined;
    }
    this.state = { version: ruleset.version, ruleset, checksummed: ruleset.checksum !== undefined };
    this.digest = digest;
    this.snap = { version: ruleset.version, json: raw };
    this.log = [];
    this.logBase = ruleset.version;
    this.failures = 0;
    for (const w of [...this.waiters]) w();
    this.o.onUpdate();
    return undefined;
  }

  private digest: RulesetDigest | undefined;

  private patch(data: unknown, id: string | undefined): Resync | undefined {
    const state = this.state;
    const digest = this.digest;
    if (state === undefined || digest === undefined) {
      return { reason: 'the upstream sent a patch before any ruleset' };
    }
    const version = id !== undefined && /^\d{1,15}$/.test(id) ? Number(id) : undefined;
    if (version !== state.version + 1) {
      return {
        reason: 'the upstream skipped a version',
        meta: { expected: state.version + 1, got: id },
      };
    }
    if (typeof data !== 'object' || data === null) {
      return { reason: 'the upstream sent a patch that is not an object' };
    }
    const { kind, key, value, checksum } = data as Record<string, unknown>;
    if ((kind !== 'flag' && kind !== 'segment') || typeof key !== 'string') {
      return { reason: 'the upstream sent a patch without a kind and key' };
    }
    if (value !== null) {
      const checked = kind === 'flag' ? validateFlag(value) : validateSegment(value);
      if (!checked.ok || checked.value.key !== key) {
        return { reason: `the upstream sent a ${kind} that is not valid`, meta: { key } };
      }
    }
    if (checksum !== undefined && typeof checksum !== 'string') {
      return { reason: 'the upstream sent a patch with a malformed checksum' };
    }
    const entry = value as Flag | Segment | null;
    const prepared = digest.prepare(kind, key, entry);
    if (checksum !== undefined && prepared.checksum !== checksum) {
      return {
        reason: 'a patch from the upstream does not give the checksum it carries',
        meta: { version, key },
      };
    }
    prepared.apply();
    // A new object per version: answers already handed out keep the one they were made from.
    const flags = { ...state.ruleset.flags };
    const segments = { ...state.ruleset.segments };
    const target = (kind === 'flag' ? flags : segments) as Record<string, Flag | Segment>;
    if (entry === null) Reflect.deleteProperty(target, key);
    else target[key] = entry;
    const ruleset: Ruleset = {
      environment: state.ruleset.environment,
      version,
      flags,
      segments,
      ...(state.checksummed ? { checksum: digest.checksum } : {}),
    };
    this.state = { version, ruleset, checksummed: state.checksummed };
    this.snap = undefined;
    this.log.push({ version, kind, key, value: entry, checksum: checksum ?? null });
    if (this.log.length > this.o.historyLimit) {
      const dropped = this.log.length - this.o.historyLimit;
      this.log.splice(0, dropped);
      this.logBase += dropped;
    }
    this.failures = 0;
    this.o.onUpdate();
    return undefined;
  }
}
