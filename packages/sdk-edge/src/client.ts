import {
  canonicalContextKey,
  ContextCatalog,
  RulesetDigest,
  applyRulesetDelta,
  evaluate,
  isKey,
  own,
  parseFlag,
  parseRuleset,
  parseSegment,
  sha256Text,
  toHex,
  type Context,
  type ContextValue,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core/evaluator';
import type { RulesetCache } from './cache.js';
import { EventBuffer, packEvents, type EventBatch } from './events.js';
import { SseParser, readEvents, type SseMessage } from './sse.js';

export type JsonValue = Flag['variants'][number]['value'];

/** This SDK's version, sent in its user agent and heartbeats. */
export const SDK_VERSION = '0.1.0';

/** Shortest and longest heartbeat interval the client keeps, whatever the server asks. */
const HEARTBEAT_BOUNDS_MS = { min: 10_000, max: 3_600_000 };

/** How often an isolate reports what is new in its context catalog, at most. */
const CATALOG_MS = 60_000;

/** How often the context catalog is offered whole again, so the server keeps what is in use. */
const CATALOG_RESEND_MS = 86_400_000;

export interface Logger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** What a runtime hands a request handler to keep work alive after the response. */
export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

export interface EdgeOptions {
  /** A server key (fss_...) for the environment to evaluate. Keep it in a secret binding. */
  sdkKey: string;
  /** Where the flagship server is, e.g. https://flags.example.com. */
  baseUrl: string;
  /**
   * Where to keep the last good ruleset between isolates (see memoryCache,
   * webCache and kvCache). A cold start reads it instead of waiting on the
   * server, and every verified ruleset is written back. Without one, each
   * new isolate fetches the ruleset before its first evaluation.
   */
  cache?: RulesetCache;
  /** How long a ruleset is served before a background refresh starts (30 s). */
  maxAgeMs?: number;
  /** How long the cache is asked to keep a copy (1 day). */
  cacheTtlSeconds?: number;
  /** Timeout for one-shot requests (5 s). A cold start without a cached copy waits at most this long. */
  requestTimeoutMs?: number;
  /** Reconnect if the stream is silent this long; the server pings every 15 s (60 s). */
  streamIdleTimeoutMs?: number;
  /** First and largest delay between stream reconnects (1 s, 30 s); jittered. */
  reconnectMs?: { initial: number; max: number };
  /** Report which variants were served (true). Conversions from track() are sent either way. */
  sendExposures?: boolean;
  /** Distinct flag/variant pairs one request holds before new ones are dropped (1,000). */
  maxExposureKeys?: number;
  /** First exposures and conversions one request holds before new ones are dropped (1,000). */
  maxEvents?: number;
  /** Context and flag pairs this isolate remembers as already reported (10,000). */
  maxSeenContexts?: number;
  /**
   * Report this isolate to the server (SDK version, runtime, whether a
   * `connect()` stream is up, the ruleset version in use) so the admin can
   * show connected, stale and outdated instances (true). Carries no
   * contexts. A beat rides on a request: the first scope once the interval
   * has passed sends one through `waitUntil`, so an idle isolate sends none
   * and shows as stale, as it should.
   */
  sendHeartbeats?: boolean;
  /** How often heartbeats are sent until the server says otherwise (60 s). */
  heartbeatMs?: number;
  /**
   * Report the context kinds and attributes scopes evaluate, with their
   * types and a few sample values, so the admin's rule builder can offer
   * them (true). Private attributes are reported by name and type only.
   * Like a heartbeat, a report rides on a request: a scope that ends at
   * least a minute after the last report sends what is new through
   * `waitUntil`.
   */
  sendContextCatalog?: boolean;
  /**
   * Attribute names whose values never leave the isolate, in every kind, on
   * top of each context's own `privateAttributes` list. `key` is never private.
   */
  privateAttributes?: string[];
  /** Make every attribute but `key` private: the catalog gets names and types only (false). */
  allAttributesPrivate?: boolean;
  logger?: Logger;
  fetch?: typeof fetch;
  /** The clock, for tests. */
  now?: () => number;
}

export type ErrorCode =
  | 'FLAG_NOT_FOUND'
  | 'INVALID_CONTEXT'
  | 'PREREQUISITE_CYCLE'
  | 'MALFORMED_FLAG'
  | 'PROVIDER_NOT_READY'
  | 'TYPE_MISMATCH';

export interface Detail<T> {
  value: T;
  variant?: string;
  reason: string;
  ruleId?: string;
  errorCode?: ErrorCode;
}

/**
 * initializing: no ruleset yet, every call returns the caller's default.
 * ready: the last refresh, cache read or stream event succeeded.
 * stale: there is a ruleset but the server could not be reached; it stays in use.
 */
export type Status = 'initializing' | 'ready' | 'stale' | 'closed';

export interface ChangeEvent {
  version: number;
  flags: string[];
  segments: string[];
}

export class AuthError extends Error {}

/** A ruleset or patch did not match the checksum the server sent with it. */
export class ChecksumError extends Error {}

interface Events {
  change: ChangeEvent;
  status: Status;
  error: Error;
}

type Listener<T> = (value: T) => void;

type ResolvedOptions = Required<Omit<EdgeOptions, 'cache' | 'logger' | 'fetch' | 'now'>> & {
  cache: RulesetCache | undefined;
  logger: Logger;
  fetch: typeof fetch;
  now: () => number;
};

/** What the cache holds: a verified ruleset and when it was fetched. */
interface CacheEntry {
  format: 1;
  fetchedAt: number;
  etag?: string;
  ruleset: Ruleset;
}

const silent: Logger = { warn: () => undefined, error: () => undefined };

/**
 * The interval a heartbeat answer asks for, held to 10 s to 1 h, or
 * `fallback` when it names none.
 */
export function heartbeatInterval(body: unknown, fallback: number): number {
  const seconds =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)['intervalSeconds']
      : undefined;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return fallback;
  return Math.min(HEARTBEAT_BOUNDS_MS.max, Math.max(HEARTBEAT_BOUNDS_MS.min, seconds * 1000));
}

/**
 * The runtime as its navigator.userAgent names it ("Cloudflare-Workers",
 * "Deno/2.1.4", "Node.js/22"), cut to the 64 printable ASCII characters a
 * heartbeat allows, or undefined when there is none.
 */
export function edgeRuntime(userAgent: unknown): string | undefined {
  if (typeof userAgent !== 'string') return undefined;
  const text = userAgent
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, 64)
    .trim();
  return text === '' ? undefined : text;
}

/** The wait a 429 or 5xx answer's Retry-After asks for, or undefined when it names none. */
function retryAfterMs(res: Response): number | undefined {
  const seconds = Number(res.headers.get('retry-after'));
  return seconds > 0 && Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/** An AbortSignal that fires after `ms` or when `parent` does, without AbortSignal.any. */
function deadline(ms: number, parent: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
  };
  const timer = setTimeout(abort, ms);
  parent.addEventListener('abort', abort, { once: true });
  if (parent.aborted) abort();
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', abort);
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const d = deadline(ms, signal);
    d.signal.addEventListener(
      'abort',
      () => {
        d.clear();
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * The flagship SDK for edge and serverless runtimes: Cloudflare Workers,
 * Deno, Vercel and Netlify edge functions, and anything else with fetch, Web
 * Streams and Web Crypto. Evaluation is local, against a ruleset held in the
 * isolate's memory.
 *
 * Isolates start often and live briefly, so the ruleset comes from the
 * cheapest place that has it: memory, then the optional `cache`, then the
 * server. Once it is older than `maxAgeMs` it keeps being served while one
 * conditional request refreshes it in the background. Runtimes that allow
 * long-lived connections can call `connect()` to receive changes over SSE
 * instead.
 *
 * Exposures and conversions are collected per request in a FlagScope and
 * sent when the request ends, through the runtime's waitUntil, rather than
 * on a timer that may never fire once the isolate is frozen.
 */
export class EdgeClient {
  private ruleset: Ruleset | undefined;
  private digest: RulesetDigest | undefined;
  private etag: string | undefined;
  private fetchedAt = 0;
  private lastEventId: string | undefined;
  private live = false;
  private state: Status = 'initializing';
  private loading: Promise<void> | null = null;
  private refreshing: Promise<boolean> | null = null;
  private cacheKeyPromise: Promise<string> | null = null;
  private cacheWrites: Promise<void> = Promise.resolve();
  private streamAbort: AbortController | null = null;
  private checksumFailures = 0;
  private readonly lifetime = new AbortController();
  private readonly listeners: { [K in keyof Events]: Set<Listener<Events[K]>> } = {
    change: new Set(),
    status: new Set(),
    error: new Set(),
  };
  /** Flag and context pairs already reported by this isolate, oldest first. */
  private readonly seen = new Set<string>();
  /** Events a request could not send, retried with the next request's. */
  private readonly carry: EventBuffer;
  private retryAt = 0;
  private sendFailures = 0;
  /** When the next heartbeat is due; 0 sends one with the first scope. */
  private beatAt = 0;
  private beating: Promise<void> | null = null;
  private heartbeatFailures = 0;
  /** @internal What scopes evaluate, for the rule builder; undefined when not reported. */
  catalog: ContextCatalog | undefined;
  /** When the next context catalog report may go; 0 sends one with the first scope that ends. */
  private catalogAt = 0;
  private catalogResentAt: number;
  private readonly startedAt: number;
  private readonly o: ResolvedOptions;
  /** Full refetches forced because a ruleset or patch did not match its checksum. */
  resyncs = 0;
  /** Refreshes answered with only what changed (a delta) rather than the whole ruleset. */
  deltas = 0;
  /** Names this isolate in heartbeats, and so on the admin's connected SDKs page. */
  readonly instanceId: string = crypto.randomUUID();
  /** Heartbeats the server accepted. */
  heartbeats = 0;

  constructor(options: EdgeOptions) {
    if (typeof options.sdkKey !== 'string' || !/^fss_/.test(options.sdkKey)) {
      throw new TypeError('sdkKey must be a server key (fss_...); browsers use @flagship/browser');
    }
    if (typeof options.baseUrl !== 'string' || !/^https?:\/\//.test(options.baseUrl)) {
      throw new TypeError('baseUrl must be an http(s) URL');
    }
    this.o = {
      maxAgeMs: 30_000,
      cacheTtlSeconds: 86_400,
      requestTimeoutMs: 5000,
      streamIdleTimeoutMs: 60_000,
      reconnectMs: { initial: 1000, max: 30_000 },
      sendExposures: true,
      maxExposureKeys: 1000,
      maxEvents: 1000,
      maxSeenContexts: 10_000,
      sendHeartbeats: true,
      heartbeatMs: 60_000,
      sendContextCatalog: true,
      privateAttributes: [],
      allAttributesPrivate: false,
      ...options,
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      cache: options.cache,
      logger: options.logger ?? silent,
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      now: options.now ?? Date.now,
    };
    this.carry = new EventBuffer(this.o.maxExposureKeys, this.o.maxEvents, this.o.now());
    this.startedAt = this.catalogResentAt = this.o.now();
    if (this.o.sendContextCatalog) {
      this.catalog = new ContextCatalog({
        privateAttributes: this.o.privateAttributes,
        allAttributesPrivate: this.o.allAttributesPrivate,
      });
    }
  }

  get status(): Status {
    return this.state;
  }

  /** The ruleset version in use, or undefined before one has loaded. */
  get version(): number | undefined {
    return this.ruleset?.version;
  }

  /** Checksum of the ruleset in use (RulesetDigest in @flagship/core). */
  get checksum(): string | undefined {
    return this.digest?.checksum;
  }

  /** Whether a `connect()` stream is up. */
  get streaming(): boolean {
    return this.live;
  }

  /** Events dropped because a buffer was full, here and in every scope so far. */
  get dropped(): { exposures: number; events: number } {
    return { exposures: this.carry.droppedExposures, events: this.carry.droppedEvents };
  }

  /** Subscribes to changes, status updates or errors; returns the unsubscribe function. */
  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    this.listeners[event].add(listener);
    return () => {
      this.listeners[event].delete(listener);
    };
  }

  private emit<K extends keyof Events>(event: K, value: Events[K]): void {
    for (const l of this.listeners[event]) {
      try {
        l(value);
      } catch (err) {
        this.o.logger.error('a listener threw', { event, error: String(err) });
      }
    }
  }

  /**
   * Starts a request: makes sure a ruleset is loaded and returns a scope that
   * evaluates against it. Pass the runtime's context (the `ctx` of a Workers
   * fetch handler, or anything with waitUntil) so a background refresh and the
   * scope's events outlive the response. Never throws: without a ruleset the
   * scope returns the caller's defaults.
   */
  async scope(ctx?: WaitUntil): Promise<FlagScope> {
    if (this.state !== 'closed') {
      if (this.ruleset === undefined) await this.load(ctx);
      else if (this.isStale()) this.background(this.refresh(ctx), ctx);
      this.maybeHeartbeat(ctx);
    }
    return new FlagScope(this, this.ruleset, ctx);
  }

  /** Runs `handler` in a scope and sends its events when it finishes, through `ctx.waitUntil`. */
  async run<T>(
    ctx: WaitUntil | undefined,
    handler: (flags: FlagScope) => T | Promise<T>,
  ): Promise<T> {
    const flags = await this.scope(ctx);
    try {
      return await handler(flags);
    } finally {
      flags.end();
    }
  }

  private isStale(): boolean {
    return !this.live && this.o.now() - this.fetchedAt >= this.o.maxAgeMs;
  }

  private background(work: Promise<unknown>, ctx: WaitUntil | undefined): void {
    const guarded = work.catch((err: unknown) => {
      this.o.logger.error('background work failed', { error: String(err) });
    });
    if (ctx !== undefined) ctx.waitUntil(guarded);
  }

  private load(ctx: WaitUntil | undefined): Promise<void> {
    this.loading ??= this.loadOnce(ctx).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async loadOnce(ctx: WaitUntil | undefined): Promise<void> {
    const entry = await this.readCache();
    if (entry !== undefined && this.ruleset === undefined && this.accept(entry.ruleset, 'cache')) {
      this.fetchedAt = entry.fetchedAt;
      this.etag = entry.etag;
      if (this.isStale()) this.background(this.refresh(ctx), ctx);
      return;
    }
    await this.refresh(ctx);
  }

  private cacheKey(): Promise<string> {
    this.cacheKeyPromise ??= crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(`${this.o.baseUrl}\n${this.o.sdkKey}`))
      .then((d) => `flagship:ruleset:${toHex(new Uint8Array(d)).slice(0, 32)}`);
    return this.cacheKeyPromise;
  }

  private async readCache(): Promise<CacheEntry | undefined> {
    const cache = this.o.cache;
    if (cache === undefined) return undefined;
    try {
      const text = await cache.get(await this.cacheKey());
      if (typeof text !== 'string') return undefined;
      const entry = JSON.parse(text) as Partial<CacheEntry> | null;
      if (
        entry === null ||
        entry.format !== 1 ||
        typeof entry.fetchedAt !== 'number' ||
        (entry.etag !== undefined && typeof entry.etag !== 'string')
      ) {
        this.o.logger.warn('ignored an unreadable cache entry');
        return undefined;
      }
      return entry as CacheEntry;
    } catch (err) {
      this.o.logger.warn('could not read the cache', { error: String(err) });
      return undefined;
    }
  }

  /** Writes the ruleset in use to the cache; writes run one at a time, in order. */
  private writeCache(): Promise<void> {
    const cache = this.o.cache;
    const ruleset = this.ruleset;
    if (cache === undefined || ruleset === undefined) return Promise.resolve();
    const entry: CacheEntry = { format: 1, fetchedAt: this.fetchedAt, ruleset };
    if (this.etag !== undefined) entry.etag = this.etag;
    this.cacheWrites = this.cacheWrites.then(async () => {
      try {
        await cache.set(await this.cacheKey(), JSON.stringify(entry), this.o.cacheTtlSeconds);
      } catch (err) {
        this.o.logger.warn('could not write the cache', { error: String(err) });
      }
    });
    return this.cacheWrites;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${this.o.sdkKey}`,
      'user-agent': `flagship-edge/${SDK_VERSION}`,
      ...extra,
    };
  }

  /**
   * One conditional fetch of the ruleset; concurrent calls share it. Resolves
   * true when the ruleset in use is current. The cache write it causes is
   * handed to `ctx.waitUntil` rather than waited for.
   */
  refresh(ctx?: WaitUntil): Promise<boolean> {
    if (this.state === 'closed') return Promise.resolve(false);
    this.refreshing ??= this.refreshOnce(ctx).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshOnce(ctx: WaitUntil | undefined): Promise<boolean> {
    const d = deadline(this.o.requestTimeoutMs, this.lifetime.signal);
    let ok = false;
    try {
      let result = await this.fetchRuleset(true, d.signal);
      if (result === 'fallback' && !d.signal.aborted)
        result = await this.fetchRuleset(false, d.signal);
      ok = result === true;
    } catch (err) {
      if (!this.lifetime.signal.aborted) {
        this.o.logger.warn('ruleset request failed', { error: String(err) });
      }
    } finally {
      d.clear();
    }
    if (ok) {
      this.fetchedAt = this.o.now();
      this.background(this.writeCache(), ctx);
    }
    this.setStatus(this.ruleset === undefined ? 'initializing' : ok ? 'ready' : 'stale');
    return ok;
  }

  /**
   * One conditional fetch. With a ruleset in use it asks only for what
   * changed since its version; 'fallback' means the delta did not apply and
   * the whole ruleset is wanted.
   */
  private async fetchRuleset(
    useDelta: boolean,
    signal: AbortSignal,
  ): Promise<boolean | 'fallback'> {
    const current = this.ruleset;
    const query = useDelta && current !== undefined ? `?since=${current.version}` : '';
    const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/ruleset${query}`, {
      headers: this.headers(this.etag === undefined ? {} : { 'if-none-match': this.etag }),
      signal,
    });
    if (res.status === 304 && current !== undefined) return true;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        this.fail(new AuthError(`the server refused the SDK key (${res.status})`));
      } else {
        this.o.logger.warn('ruleset request failed', { status: res.status });
      }
      return false;
    }
    const etag = res.headers.get('etag') ?? undefined;
    const body: unknown = await res.json();
    if (res.headers.get('x-flagship-ruleset') === 'delta') {
      // A stream patch replaced the ruleset while this request was out.
      if (current !== this.ruleset) return false;
      if (!this.applyDelta(body, current)) return 'fallback';
      this.etag = etag;
      return true;
    }
    const ok = this.accept(body, 'poll');
    if (ok) this.etag = etag;
    return ok;
  }

  /** Applies a fetched delta; false (after a resync) when it does not fit the ruleset in use. */
  private applyDelta(body: unknown, current: Ruleset | undefined): boolean {
    const digest = this.digest;
    if (current === undefined || digest === undefined) {
      this.resync('a delta arrived for a request that asked for the whole ruleset');
      return false;
    }
    const result = applyRulesetDelta(current, digest, body, {
      flag: parseFlag,
      segment: parseSegment,
    });
    if (!result.ok) {
      this.resync(result.reason, result.meta);
      return false;
    }
    result.commit();
    this.ruleset = result.ruleset;
    this.checksumFailures = 0;
    this.deltas++;
    if (result.flags.length > 0 || result.segments.length > 0) {
      this.emit('change', {
        version: result.ruleset.version,
        flags: result.flags,
        segments: result.segments,
      });
    }
    return true;
  }

  private fail(err: Error): void {
    this.o.logger.error(err.message);
    this.emit('error', err);
  }

  private setStatus(next: Status): void {
    if (this.state === next || this.state === 'closed') return;
    this.state = next;
    this.emit('status', next);
  }

  /** Verifies and takes a whole ruleset; false (keeping the old one) if it is not valid. */
  private accept(input: unknown, source: string): boolean {
    const result = parseRuleset(input);
    if (!result.ok) {
      this.o.logger.error('ignored an invalid ruleset', {
        source,
        issues: result.issues.slice(0, 5),
      });
      this.emit('error', new Error(`invalid ruleset from ${source}`));
      return false;
    }
    const digest = RulesetDigest.of(result.value, sha256Text);
    const expected = result.value.checksum;
    if (expected !== undefined && digest.checksum !== expected) {
      this.resync(`the ruleset from ${source} does not match its checksum`, {
        expected,
        actual: digest.checksum,
      });
      return false;
    }
    this.digest = digest;
    this.checksumFailures = 0;
    this.replace(result.value);
    return true;
  }

  private replace(next: Ruleset): void {
    const previous = this.ruleset;
    this.ruleset = next;
    if (previous === undefined) {
      this.setStatus('ready');
      return;
    }
    const changed = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
        (k) => JSON.stringify(own(a, k)) !== JSON.stringify(own(b, k)),
      );
    const flags = changed(previous.flags, next.flags);
    const segments = changed(previous.segments, next.segments);
    if (flags.length > 0 || segments.length > 0) {
      this.emit('change', { version: next.version, flags, segments });
    }
  }

  /** Forgets what the stream and ETag say we have, so the next request fetches it all. */
  private resync(reason: string, meta: Record<string, unknown> = {}): void {
    this.resyncs++;
    this.checksumFailures++;
    this.lastEventId = undefined;
    this.etag = undefined;
    this.o.logger.error(`${reason}; fetching the whole ruleset again`, meta);
    this.emit('error', new ChecksumError(reason));
    this.streamAbort?.abort();
  }

  /** Applies a stream patch; false when it forced a resync. */
  private patch(data: unknown, version: number): boolean {
    const current = this.ruleset;
    const digest = this.digest;
    const msg = data as { kind?: unknown; key?: unknown; value?: unknown; checksum?: unknown };
    if (current === undefined || digest === undefined || typeof msg.key !== 'string') return true;
    if (msg.kind !== 'flag' && msg.kind !== 'segment') return true;
    const key = msg.key;
    let value: Flag | Segment | null = null;
    if (msg.value !== null) {
      const v = msg.kind === 'flag' ? parseFlag(msg.value) : parseSegment(msg.value);
      if (!v.ok) {
        this.resync(`ignored an invalid ${msg.kind} patch`, { key, version });
        return false;
      }
      value = v.value;
    }
    const pending = digest.prepare(msg.kind, key, value);
    if (typeof msg.checksum === 'string' && msg.checksum !== pending.checksum) {
      this.resync('a patch does not match its checksum', {
        key,
        version,
        expected: msg.checksum,
        actual: pending.checksum,
      });
      return false;
    }
    const next: Ruleset = {
      ...current,
      version,
      flags: { ...current.flags },
      segments: { ...current.segments },
    };
    const entries: Record<string, Flag | Segment> =
      msg.kind === 'flag' ? next.flags : next.segments;
    if (value === null) Reflect.deleteProperty(entries, key);
    else entries[key] = value;
    if (typeof msg.checksum === 'string') next.checksum = msg.checksum;
    else delete next.checksum;
    pending.apply();
    this.ruleset = next;
    // The ETag names the snapshot before this patch.
    this.etag = undefined;
    this.emit('change', {
      version,
      flags: msg.kind === 'flag' ? [key] : [],
      segments: msg.kind === 'segment' ? [key] : [],
    });
    return true;
  }

  /** Applies one stream message; true when it changed the ruleset. */
  private onMessage(m: SseMessage): boolean {
    if (m.event !== 'put' && m.event !== 'patch') return false;
    let data: unknown;
    try {
      data = JSON.parse(m.data);
    } catch {
      this.o.logger.warn('ignored a malformed stream event', { event: m.event });
      return false;
    }
    if (m.event === 'put') {
      if (!this.accept(data, 'stream')) return false;
      if (m.id !== undefined) this.lastEventId = m.id;
      return true;
    }
    const version = Number(m.id);
    if (!Number.isSafeInteger(version) || !this.patch(data, version)) return false;
    this.lastEventId = m.id;
    return true;
  }

  /**
   * Holds an SSE stream open and applies changes as they arrive, resuming
   * with Last-Event-ID after a drop and backing off between attempts. While
   * it is up, scopes never refresh. For runtimes where a connection may
   * outlive a request: Deno, Bun, Node, a Durable Object. Resolves when
   * `signal` aborts, the client closes, or the server refuses the key.
   * Every verified change is written to the cache.
   */
  async connect(options: { signal?: AbortSignal } = {}): Promise<void> {
    const outer = options.signal ?? new AbortController().signal;
    const stop = () => this.lifetime.signal.aborted || outer.aborted;
    let attempt = 0;
    while (!stop()) {
      const controller = new AbortController();
      const abort = () => {
        controller.abort();
      };
      outer.addEventListener('abort', abort, { once: true });
      this.lifetime.signal.addEventListener('abort', abort, { once: true });
      this.streamAbort = controller;
      let received = false;
      let idle: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(idle);
        idle = setTimeout(abort, this.o.streamIdleTimeoutMs);
      };
      try {
        arm();
        const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/stream`, {
          headers: this.headers({
            accept: 'text/event-stream',
            ...(this.lastEventId === undefined ? {} : { 'last-event-id': this.lastEventId }),
          }),
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel();
          this.fail(new AuthError(`the server refused the SDK key (${res.status})`));
          return;
        }
        if (!res.ok || res.body === null) {
          await res.body?.cancel();
          throw new Error(`stream answered ${res.status}`);
        }
        this.live = true;
        const parser = new SseParser();
        for await (const batch of readEvents(res.body, parser)) {
          arm();
          let changed = false;
          for (const m of batch) {
            // A resync aborts this connection; nothing after it may be applied.
            if (controller.signal.aborted) break;
            received = true;
            if (this.onMessage(m)) changed = true;
          }
          if (controller.signal.aborted) break;
          this.fetchedAt = this.o.now();
          if (this.ruleset !== undefined) this.setStatus('ready');
          if (changed) void this.writeCache();
        }
      } catch (err) {
        if (!stop() && !controller.signal.aborted) {
          this.o.logger.warn('stream disconnected', { error: String(err) });
        }
      } finally {
        clearTimeout(idle);
        outer.removeEventListener('abort', abort);
        this.lifetime.signal.removeEventListener('abort', abort);
        this.live = false;
        this.streamAbort = null;
      }
      if (stop()) break;
      // While the stream is down, keep the ruleset current the plain way.
      if (this.ruleset === undefined || this.isStale()) await this.refresh();
      else if (this.state === 'ready') this.setStatus('stale');
      // A connection that ended in a checksum failure keeps backing off.
      if (received && this.checksumFailures === 0) attempt = 0;
      const base = Math.min(this.o.reconnectMs.max, this.o.reconnectMs.initial * 2 ** attempt);
      attempt = Math.min(attempt + 1, 20);
      await sleep(base * (0.5 + Math.random() / 2), outer);
    }
  }

  /** Sends a heartbeat through `ctx.waitUntil` when one is due and none is on its way. */
  private maybeHeartbeat(ctx: WaitUntil | undefined): void {
    if (!this.o.sendHeartbeats || this.beating !== null || this.o.now() < this.beatAt) return;
    // A failed beat waits the configured interval: the next one says the same, only later.
    this.beatAt = this.o.now() + this.o.heartbeatMs;
    this.beating = this.heartbeat().finally(() => {
      this.beating = null;
    });
    this.background(this.beating, ctx);
  }

  private async heartbeat(): Promise<void> {
    const instance: Record<string, unknown> = {
      id: this.instanceId,
      sdk: 'edge',
      version: SDK_VERSION,
      connection: this.live ? 'stream' : 'poll',
      rulesetVersion: this.ruleset?.version ?? null,
      startedAt: this.startedAt,
    };
    const runtime = edgeRuntime(
      (globalThis as { navigator?: { userAgent?: unknown } }).navigator?.userAgent,
    );
    if (runtime !== undefined) instance['runtime'] = runtime;
    try {
      const ms = await this.post(
        'heartbeat',
        { instances: [instance] },
        async (res) => {
          if (!res.ok) {
            await res.body?.cancel();
            throw new Error(`heartbeat answered ${res.status}`);
          }
          return heartbeatInterval(await res.json(), this.o.heartbeatMs);
        },
        this.lifetime.signal,
      );
      this.beatAt = this.o.now() + ms;
      this.heartbeats++;
      this.heartbeatFailures = 0;
    } catch (err) {
      if (this.lifetime.signal.aborted) return;
      // Once per outage: ruleset requests already report a server that is down.
      if (this.heartbeatFailures++ === 0) {
        this.o.logger.warn('could not send heartbeat', { error: String(err) });
      }
    }
  }

  /**
   * POSTs `body` as JSON to `/sdk/v1/{path}` and hands the answer to `read`,
   * all within requestTimeoutMs or until `parent` aborts. Events and catalog
   * reports leave `parent` out, so one under way when the client closes
   * still arrives.
   */
  private async post<T>(
    path: string,
    body: unknown,
    read: (res: Response) => Promise<T>,
    parent: AbortSignal = new AbortController().signal,
  ): Promise<T> {
    const d = deadline(this.o.requestTimeoutMs, parent);
    try {
      return await read(
        await this.o.fetch(`${this.o.baseUrl}/sdk/v1/${path}`, {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json' }),
          body: JSON.stringify(body),
          signal: d.signal,
        }),
      );
    } finally {
      d.clear();
    }
  }

  /**
   * @internal Sends what is new in the context catalog, at most once every
   * CATALOG_MS. A report the server can't take now (429, 5xx, the network)
   * stays pending for the next one; a server without the endpoint (404)
   * turns reporting off.
   */
  async sendCatalog(): Promise<void> {
    const catalog = this.catalog;
    const now = this.o.now();
    if (catalog === undefined || now < this.catalogAt || this.state === 'closed') return;
    this.catalogAt = now + CATALOG_MS;
    if (now - this.catalogResentAt >= CATALOG_RESEND_MS) {
      catalog.resend();
      this.catalogResentAt = now;
    }
    const pending = catalog.report();
    if (pending === undefined) return;
    try {
      await this.post('contexts', pending.report, async (res) => {
        await res.body?.cancel();
        if (res.status === 404) {
          this.catalog = undefined;
          this.o.logger.warn('the server takes no context catalog; not reporting it');
          return;
        }
        if (res.status === 429 || res.status >= 500) {
          this.catalogAt = Math.max(this.catalogAt, now + (retryAfterMs(res) ?? 0));
          throw new Error(`context catalog answered ${res.status}`);
        }
        // Any other refusal would refuse the same report again.
        if (!res.ok)
          this.o.logger.warn('server refused the context catalog', { status: res.status });
        pending.sent();
      });
    } catch (err) {
      this.o.logger.warn('could not send the context catalog; keeping it', {
        error: String(err),
      });
    }
  }

  /** Stops the stream and waits for pending cache writes. Scopes made later serve defaults. */
  async close(): Promise<void> {
    if (this.state === 'closed') return;
    this.setStatus('closed');
    this.lifetime.abort();
    await this.cacheWrites;
  }

  /** @internal Records that `contextKey` saw `flag`; false if this isolate already reported it. */
  firstSighting(flag: string, contextKey: string): boolean {
    const key = `${flag}\u0000${contextKey}`;
    if (this.seen.has(key)) return false;
    // Forgetting the oldest only means a context may be reported twice; the server keeps the first.
    if (this.seen.size >= this.o.maxSeenContexts) {
      const oldest = this.seen.values().next();
      if (oldest.done !== true) this.seen.delete(oldest.value);
    }
    this.seen.add(key);
    return true;
  }

  /** @internal */
  get options(): Readonly<ResolvedOptions> {
    return this.o;
  }

  /**
   * @internal Sends one scope's events together with any earlier ones that
   * failed. After a failure, sending pauses with exponential backoff (or the
   * server's Retry-After) and events wait in a bounded buffer.
   */
  async send(buffer: EventBuffer): Promise<void> {
    this.carry.droppedExposures += buffer.droppedExposures;
    this.carry.droppedEvents += buffer.droppedEvents;
    buffer.droppedExposures = 0;
    buffer.droppedEvents = 0;
    const mine = buffer.take(this.o.now());
    this.carry.merge(mine.batch, mine.since);
    if (this.carry.empty || this.o.now() < this.retryAt || this.state === 'closed') return;
    const { batch, since } = this.carry.take(this.o.now());
    const requests = packEvents(batch);
    for (let i = 0; i < requests.length; i++) {
      let retryMs: number | undefined;
      try {
        await this.post('events', requests[i], async (res) => {
          await res.body?.cancel();
          if (res.status === 429 || res.status >= 500) {
            retryMs = retryAfterMs(res);
            throw new Error(`events answered ${res.status}`);
          }
          // Another 4xx means the batch itself is wrong; sending it again won't help.
          if (!res.ok) this.o.logger.warn('server refused events', { status: res.status });
        });
        this.sendFailures = 0;
      } catch (err) {
        this.sendFailures++;
        const backoff = Math.min(60_000, 1000 * 2 ** this.sendFailures);
        this.retryAt = this.o.now() + (retryMs ?? backoff);
        this.o.logger.warn('could not send events; keeping them', { error: String(err) });
        for (const r of requests.slice(i)) this.carry.merge(r, since);
        return;
      }
    }
  }
}

/**
 * One request's view of the flags: every evaluation uses the ruleset that
 * was current when the scope began, so a request never sees a flag change
 * halfway through. Collects the request's exposures and conversions; call
 * `end()` (or `flush()` and wait) when the request is done.
 */
export class FlagScope {
  private readonly buffer: EventBuffer;
  private sending: Promise<void> = Promise.resolve();

  /** @internal Made by EdgeClient.scope(). */
  constructor(
    private readonly client: EdgeClient,
    private readonly ruleset: Ruleset | undefined,
    private readonly ctx: WaitUntil | undefined,
  ) {
    const o = client.options;
    this.buffer = new EventBuffer(o.maxExposureKeys, o.maxEvents, o.now());
  }

  /** The ruleset version this scope evaluates against. */
  get version(): number | undefined {
    return this.ruleset?.version;
  }

  /** Keys of the flags in this scope's ruleset. */
  flagKeys(): string[] {
    return Object.keys(this.ruleset?.flags ?? {});
  }

  /** Full evaluation result; `fallback` is returned on any error. */
  detail<T extends JsonValue>(flagKey: string, context: Context, fallback: T): Detail<T> {
    this.client.catalog?.observe(context);
    if (this.ruleset === undefined) {
      return { value: fallback, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY' };
    }
    const e = evaluate(this.ruleset, flagKey, context);
    if (e.reason === 'ERROR') return { value: fallback, reason: 'ERROR', errorCode: e.errorCode };
    const o = this.client.options;
    if (o.sendExposures) {
      this.buffer.count(flagKey, e.variant);
      const key = e.reason === 'SPLIT' ? canonicalContextKey(context) : undefined;
      if (validContextKey(key) && this.client.firstSighting(flagKey, key)) {
        this.buffer.firstExposure({ flag: flagKey, variant: e.variant, key, at: o.now() });
      }
    }
    const d: Detail<T> = { value: e.value as T, variant: e.variant, reason: e.reason };
    if (e.ruleId !== undefined) d.ruleId = e.ruleId;
    return d;
  }

  private typed<T extends JsonValue>(
    flagKey: string,
    context: Context,
    fallback: T,
    check: (v: unknown) => boolean,
  ): Detail<T> {
    const d = this.detail<JsonValue>(flagKey, context, fallback);
    if (d.reason !== 'ERROR' && !check(d.value)) {
      return { value: fallback, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' };
    }
    return d as Detail<T>;
  }

  boolDetail(flagKey: string, context: Context, fallback: boolean): Detail<boolean> {
    return this.typed(flagKey, context, fallback, (v) => typeof v === 'boolean');
  }

  stringDetail(flagKey: string, context: Context, fallback: string): Detail<string> {
    return this.typed(flagKey, context, fallback, (v) => typeof v === 'string');
  }

  numberDetail(flagKey: string, context: Context, fallback: number): Detail<number> {
    return this.typed(flagKey, context, fallback, (v) => typeof v === 'number');
  }

  jsonDetail<T extends JsonValue>(flagKey: string, context: Context, fallback: T): Detail<T> {
    return this.typed(flagKey, context, fallback, () => true);
  }

  boolVariation(flagKey: string, context: Context, fallback: boolean): boolean {
    return this.boolDetail(flagKey, context, fallback).value;
  }

  stringVariation(flagKey: string, context: Context, fallback: string): string {
    return this.stringDetail(flagKey, context, fallback).value;
  }

  numberVariation(flagKey: string, context: Context, fallback: number): number {
    return this.numberDetail(flagKey, context, fallback).value;
  }

  jsonVariation<T extends JsonValue>(flagKey: string, context: Context, fallback: T): T {
    return this.jsonDetail(flagKey, context, fallback).value;
  }

  /**
   * Records a conversion for `context`, such as a purchase, sent when the
   * scope ends. Returns false, recording nothing, if the event key or value
   * is invalid or the request already holds `maxEvents` events.
   */
  track(event: string, context: Context, value?: number): boolean {
    const o = this.client.options;
    this.client.catalog?.observe(context);
    const key = canonicalContextKey(context);
    if (!isKey(event) || !validContextKey(key)) {
      o.logger.warn('track() ignored an invalid event', { event });
      return false;
    }
    if (value !== undefined && !(Number.isFinite(value) && Math.abs(value) <= 1e15)) {
      o.logger.warn('track() ignored an invalid value', { event });
      return false;
    }
    const c: EventBatch['conversions'][number] = {
      id: crypto.randomUUID(),
      event,
      key,
      at: o.now(),
    };
    if (value !== undefined) c.value = value;
    return this.buffer.conversion(c);
  }

  /**
   * Sends what this scope has collected so far, and what is new in the
   * context catalog when a report is due; resolves once it is sent or kept
   * for later.
   */
  flush(): Promise<void> {
    this.sending = this.sending
      .then(() => this.client.send(this.buffer))
      .then(() => this.client.sendCatalog());
    return this.sending;
  }

  /** Flushes in the background, through the context's waitUntil when the scope has one. */
  end(): void {
    const sent = this.flush();
    if (this.ctx !== undefined) this.ctx.waitUntil(sent);
  }
}

/** The server takes context keys of 1 to 1,024 characters. */
function validContextKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= 1024;
}

export type { Context, ContextValue };
