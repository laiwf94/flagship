import { ContextCatalog } from './catalog.js';
import { canonicalJson, sha256Hex } from './checksum.js';

/** This SDK's version, sent in heartbeats. */
export const SDK_VERSION = '0.1.0';

/** Shortest and longest heartbeat interval the client keeps, whatever the server asks. */
const HEARTBEAT_BOUNDS_MS = { min: 10_000, max: 3_600_000 };

/** How often the context catalog is offered whole again, so the server keeps what is in use. */
const CATALOG_RESEND_MS = 86_400_000;

/** Attributes of one kind of context. `key` identifies it within its kind. */
export type ContextAttributes = { key: string } & Record<
  string,
  string | number | boolean | null | (string | number | boolean)[]
>;

/**
 * Whoever values are evaluated for: the attributes of a user, or a
 * multi-kind context such as
 * `{ kind: 'multi', user: { key: 'u1' }, organization: { key: 'acme' } }`.
 */
export type Context =
  ContextAttributes | ({ kind: 'multi' } & Record<string, ContextAttributes | 'multi'>);

export type Value = null | boolean | number | string | Value[] | { [k: string]: Value };

/** PROVIDER_NOT_READY, FLAG_NOT_FOUND, TYPE_MISMATCH, or a code the server reported. */
export type ErrorCode = string;

export interface Detail<T> {
  value: T;
  variant?: string;
  /** What the server said, OVERRIDE for a local override, or OFFLINE for an offline value. */
  reason: string;
  errorCode?: ErrorCode;
}

/** One flag as the server evaluated it: a value and variant, or an error code. */
export interface Evaluated {
  value?: Value;
  variant?: string;
  reason: string;
  errorCode?: string;
}

/**
 * Values the server rendered a page with, so the client starts with them
 * instead of fallbacks and a server-rendered page hydrates without a
 * mismatch. @flagship/node makes one with `bootstrap(context)`.
 */
export interface Bootstrap {
  /** Ruleset version the values came from. */
  version: number;
  /** Key of the context they were evaluated for; a different user's values are ignored. */
  contextKey?: string;
  flags: Record<string, Evaluated>;
}

export interface BrowserClientOptions {
  /** A client key (fsc_...). It is public by design: it can only read evaluated values. Left out with `offline`. */
  clientKey?: string;
  /** Left out with `offline`. */
  baseUrl?: string;
  context: Context;
  /**
   * Serve these values and never touch the network: for tests, stories and
   * working offline. Takes no client key, so it can't be pointed at an
   * environment, and sends no events. Values are the same for every context.
   */
  offline?: Record<string, Value>;
  /**
   * Values to serve for these flags whatever the server says, with reason
   * OVERRIDE. With a client key they apply only while the server says the
   * key's environment is not protected (needs no approvals), so a production
   * key never serves them. Overridden flags send no exposures.
   */
  overrides?: Record<string, Value>;
  /**
   * Where to report that overrides were refused, for example console.warn.
   * Says nothing by default; `overridesActive` tells too.
   */
  warn?: (message: string) => void;
  /**
   * Values to start with, from the server that rendered the page. The client
   * is ready at once and still fetches the latest values, telling listeners
   * about any that differ. Ignored when its contextKey is not context.key.
   */
  bootstrap?: Bootstrap;
  /** Refetch when flags change, over Server-Sent Events (default true). */
  streaming?: boolean;
  /** Send counts of served variants (default true). */
  sendExposures?: boolean;
  exposureFlushMs?: number;
  /** Distinct flag/variant pairs held between flushes (1,000). */
  maxExposureKeys?: number;
  /**
   * First exposures and conversions held between flushes (1,000). A first
   * exposure is sent once per user and flag, only when a percentage split
   * bucketed the user, so experiment results can attribute conversions.
   */
  maxEvents?: number;
  /** First and largest delay before refetching an answer that failed its checksum (1 s, 30 s). */
  retryMs?: { initial: number; max: number };
  /**
   * Report this page's client to the server (SDK version, browser name and
   * major version, whether the stream is up, the ruleset version of the
   * values in use) so the admin can show connected, stale and outdated
   * instances (true). Carries no context and no full user agent. Offline
   * clients never send it.
   */
  sendHeartbeats?: boolean;
  /** How often heartbeats are sent until the server says otherwise (60 s). */
  heartbeatMs?: number;
  /**
   * Report the context kinds and attributes this page's contexts have, with
   * their types and a few sample values, so the admin's rule builder can
   * offer them (true). Private attributes are reported by name and type
   * only. Sent with the events flush, by sendBeacon when the page is hidden,
   * and only what the server has not been told. Offline clients never send it.
   */
  sendContextCatalog?: boolean;
  /**
   * Attribute names whose values are never reported, in every kind, on top
   * of each context's own `privateAttributes` list. `key` is never private.
   * Evaluation requests still carry the whole context: the server needs it
   * to evaluate, and keeps none of it.
   */
  privateAttributes?: string[];
  /** Make every attribute but `key` private: the catalog gets names and types only (false). */
  allAttributesPrivate?: boolean;
  fetch?: typeof fetch;
  EventSource?: typeof EventSource;
  sendBeacon?: (url: string, data: Blob) => boolean;
  /** WebCrypto, used to verify answers; defaults to globalThis.crypto.subtle when there is one. */
  subtle?: SubtleCrypto;
}

export type Listener = (changedKeys: string[]) => void;

/**
 * Client-side flags. The server evaluates the rules for the current context
 * and returns values only; this client caches them so reads are synchronous
 * at render time. A client stream says when the ruleset version changes, and
 * the client refetches.
 */
export class BrowserClient {
  private flags: Record<string, Evaluated> = {};
  private version = -1;
  private loaded = false;
  private context: Context;
  private seq = 0;
  private source: EventSource | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the first beat has been scheduled for the first answer. */
  private beatOnAnswer = false;
  private readonly startedAt = Date.now();
  private checksumFailures = 0;
  private readonly listeners = new Set<Listener>();
  private readonly readyWaiters: (() => void)[] = [];
  private exposures = new Map<string, number>();
  private firstExposures = new Map<string, FirstExposure>();
  /** Flag and user pairs already reported, oldest first. */
  private seen = new Set<string>();
  private conversions: Conversion[] = [];
  private closed = false;
  /** What this page's contexts hold, for the rule builder; undefined when not reported. */
  private catalog: ContextCatalog | undefined;
  private catalogResentAt = Date.now();
  private catalogRetryAt = 0;
  private readonly o: Required<
    Omit<
      BrowserClientOptions,
      | 'EventSource'
      | 'sendBeacon'
      | 'context'
      | 'subtle'
      | 'clientKey'
      | 'baseUrl'
      | 'offline'
      | 'overrides'
      | 'bootstrap'
    >
  > & {
    clientKey: string;
    baseUrl: string;
    EventSource: typeof EventSource | undefined;
    sendBeacon: ((url: string, data: Blob) => boolean) | undefined;
    subtle: SubtleCrypto | undefined;
  };
  /**
   * Answers refetched because they did not match the checksum the server
   * sent. The values from before stay in use until a verified answer arrives.
   */
  resyncs = 0;
  /** First exposures and conversions discarded because the buffer was full. */
  droppedEvents = 0;
  /** Refreshes answered with only the flags that changed, applied and verified. */
  deltas = 0;
  /** Names this client in heartbeats, and so on the admin's connected SDKs page. */
  readonly instanceId: string = eventId();
  /** Heartbeats the server accepted. */
  heartbeats = 0;
  /** The last verified answer and the context it is for: what a delta applies to. */
  private held: Held | undefined;
  private readonly offline: boolean;
  private overrides: Record<string, Value> = {};
  /** True offline, else what the server last said (undefined until it has answered). */
  private overridesAllowed: boolean | undefined;
  private readonly onHide = () => {
    if (document.visibilityState === 'hidden') this.beacon();
  };

  constructor(options: BrowserClientOptions) {
    this.offline = options.offline !== undefined;
    if (this.offline) {
      if (options.clientKey !== undefined || options.baseUrl !== undefined) {
        throw new TypeError(
          'offline makes no requests: leave out clientKey and baseUrl, so offline values are never tied to a live environment',
        );
      }
      if (options.bootstrap !== undefined) {
        throw new TypeError('offline values replace bootstrap values: pass one or the other');
      }
    } else {
      if (options.clientKey?.startsWith('fsc_') !== true) {
        throw new TypeError(
          'clientKey must be a client key (fsc_...); never ship a server key to a browser',
        );
      }
      if (options.baseUrl === undefined) {
        throw new TypeError('baseUrl is required unless offline is set');
      }
    }
    if (options.overrides !== undefined)
      this.overrides = checkValues(options.overrides, 'overrides');
    this.context = options.context;
    this.o = {
      streaming: true,
      sendExposures: true,
      exposureFlushMs: 10_000,
      maxExposureKeys: 1000,
      maxEvents: 1000,
      retryMs: { initial: 1000, max: 30_000 },
      sendHeartbeats: true,
      heartbeatMs: 60_000,
      sendContextCatalog: true,
      privateAttributes: [],
      allAttributesPrivate: false,
      fetch: globalThis.fetch.bind(globalThis),
      warn: () => undefined,
      ...options,
      clientKey: options.clientKey ?? '',
      baseUrl: (options.baseUrl ?? '').replace(/\/+$/, ''),
      EventSource: options.EventSource ?? globalThis.EventSource,
      sendBeacon:
        options.sendBeacon ??
        (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
          ? navigator.sendBeacon.bind(navigator)
          : undefined),
      subtle: options.subtle ?? (globalThis.crypto as Crypto | undefined)?.subtle,
    };
    if (options.offline !== undefined) {
      const values = checkValues(options.offline, 'offline');
      for (const [k, value] of Object.entries(values)) {
        Object.defineProperty(this.flags, k, {
          value: { value, reason: 'OFFLINE' },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      this.overridesAllowed = true;
      this.loaded = true;
      return;
    }
    if (options.bootstrap !== undefined) {
      const b = checkBootstrap(options.bootstrap);
      if (b.contextKey === undefined || b.contextKey === contextKey(this.context)) {
        this.flags = b.flags;
        this.version = b.version;
        this.loaded = true;
      }
    }
    if (this.o.sendContextCatalog) {
      this.catalog = new ContextCatalog({
        privateAttributes: this.o.privateAttributes,
        allAttributesPrivate: this.o.allAttributesPrivate,
      });
      this.catalog.observe(this.context);
    }
    void this.refresh();
    if (this.o.streaming && this.o.EventSource !== undefined) this.listen(this.o.EventSource);
    // Conversions are sent even with sendExposures off, so the timer always runs.
    this.timer = setInterval(() => {
      void this.flush();
    }, this.o.exposureFlushMs);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onHide);
    // The first beat goes with the first answer, so it says which version is in use.
    if (this.o.sendHeartbeats) this.scheduleHeartbeat(this.o.heartbeatMs);
  }

  /** Resolves true once values for the current context have loaded. */
  ready(timeoutMs = 5000): Promise<boolean> {
    if (this.loaded) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, timeoutMs);
      this.readyWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Switches to another user and loads their values. Responses for the old one are ignored. */
  async identify(context: Context): Promise<void> {
    this.context = context;
    this.catalog?.observe(context);
    if (!this.offline) await this.refresh();
  }

  /** True when overrides are being served: offline, or the server said the environment is not protected. */
  get overridesActive(): boolean {
    return this.overridesAllowed === true;
  }

  /** The overrides that apply when allowed. */
  getOverrides(): Record<string, Value> {
    return { ...this.overrides };
  }

  /**
   * Replaces the overrides, for example from a debugging panel, and tells
   * listeners which flags they change. Throws a TypeError for a bad key.
   */
  setOverrides(overrides: Record<string, Value>): void {
    const before = this.overrides;
    this.overrides = checkValues(overrides, 'overrides');
    if (this.overridesAllowed !== true) {
      this.warnRefused();
      return;
    }
    const keys = [...new Set([...Object.keys(before), ...Object.keys(this.overrides)])].filter(
      (k) => JSON.stringify(ownValue(before, k)) !== JSON.stringify(ownValue(this.overrides, k)),
    );
    if (this.loaded && keys.length > 0) for (const l of this.listeners) l(keys);
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  detail<T extends Value>(
    key: string,
    fallback: T,
    check: (v: Value) => boolean = () => true,
  ): Detail<T> {
    const d = this.peek(key, fallback, check);
    if (d.reason !== 'OVERRIDE' && d.errorCode === undefined) this.expose(key);
    return d;
  }

  /**
   * What `detail` returns, without recording an exposure. For bindings such
   * as @flagship/react that read values more often than they show them, and
   * call `expose` once a value is on screen.
   */
  peek<T extends Value>(
    key: string,
    fallback: T,
    check: (v: Value) => boolean = () => true,
  ): Detail<T> {
    if (!this.loaded) return { value: fallback, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY' };
    if (this.overridesAllowed === true && Object.hasOwn(this.overrides, key)) {
      const value = this.overrides[key] as Value;
      if (!check(value)) return { value: fallback, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' };
      const d: Detail<T> = { value: value as T, reason: 'OVERRIDE' };
      const served = Object.hasOwn(this.flags, key) ? this.flags[key] : undefined;
      if (served?.variant !== undefined && JSON.stringify(served.value) === JSON.stringify(value)) {
        d.variant = served.variant;
      }
      return d;
    }
    const e = Object.hasOwn(this.flags, key) ? this.flags[key] : undefined;
    if (e === undefined) return { value: fallback, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' };
    if (e.reason === 'ERROR' || e.value === undefined) {
      return { value: fallback, reason: 'ERROR', errorCode: e.errorCode ?? 'GENERAL' };
    }
    if (!check(e.value)) return { value: fallback, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' };
    const d: Detail<T> = { value: e.value as T, reason: e.reason };
    if (e.variant !== undefined) d.variant = e.variant;
    return d;
  }

  /**
   * Records that the variant served for `key` was shown to the current user:
   * an exposure count, and a first exposure when a percentage split chose it.
   * Does nothing for an overridden, missing or failed flag.
   */
  expose(key: string): void {
    if (!this.loaded) return;
    if (this.overridesAllowed === true && Object.hasOwn(this.overrides, key)) return;
    const e = Object.hasOwn(this.flags, key) ? this.flags[key] : undefined;
    if (e?.variant === undefined || e.reason === 'ERROR' || e.value === undefined) return;
    this.record(key, e.variant);
    if (e.reason === 'SPLIT') this.recordFirst(key, e.variant);
  }

  boolVariation(key: string, fallback: boolean): boolean {
    return this.detail(key, fallback, (v) => typeof v === 'boolean').value;
  }

  stringVariation(key: string, fallback: string): string {
    return this.detail(key, fallback, (v) => typeof v === 'string').value;
  }

  numberVariation(key: string, fallback: number): number {
    return this.detail(key, fallback, (v) => typeof v === 'number').value;
  }

  jsonVariation<T extends Value>(key: string, fallback: T): T {
    return this.detail(key, fallback).value;
  }

  /**
   * Records a conversion for the current user, such as a purchase. Experiment
   * results count it for the variant of each flag the user was first served.
   * Returns false, and records nothing, if the event key or value is invalid,
   * the buffer is full, or the client is closed.
   */
  track(event: string, value?: number): boolean {
    const key = contextKey(this.context);
    if (this.closed || this.offline || !EVENT_KEY.test(event) || !validContextKey(key)) {
      return false;
    }
    if (value !== undefined && !(Number.isFinite(value) && Math.abs(value) <= 1e15)) return false;
    if (this.firstExposures.size + this.conversions.length >= this.o.maxEvents) {
      this.droppedEvents++;
      return false;
    }
    const c: Conversion = { id: eventId(), event, key, at: Date.now() };
    if (value !== undefined) c.value = value;
    this.conversions.push(c);
    return true;
  }

  /** Every flag value for the current context, overrides included, for debugging panels. */
  all(): Record<string, Value> {
    const out: Record<string, Value> = {};
    for (const [k, e] of Object.entries(this.flags)) if (e.value !== undefined) out[k] = e.value;
    if (this.overridesAllowed === true) {
      for (const [k, v] of Object.entries(this.overrides)) {
        Object.defineProperty(out, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }

  private warnRefused(): void {
    if (this.overridesAllowed !== false || Object.keys(this.overrides).length === 0) return;
    this.o.warn(
      'flagship: overrides are not applied because the client key belongs to a protected environment (one that needs approvals)',
    );
  }

  private listen(ES: typeof EventSource): void {
    const url = `${this.o.baseUrl}/sdk/v1/client-stream?key=${encodeURIComponent(this.o.clientKey)}`;
    this.source = new ES(url);
    this.source.addEventListener('version', (event) => {
      const version = Number(
        (JSON.parse((event as MessageEvent<string>).data) as { version: unknown }).version,
      );
      if (Number.isFinite(version) && version > this.version) void this.refresh();
    });
  }

  /**
   * Fetches the current context's values. Once a verified answer for this
   * context is held, it asks only for the flags whose values changed since
   * (`?since=<version>&base=<checksum>`); the server answers with a delta
   * when it can and in full otherwise. A delta is applied to a copy and
   * kept only if the result has the checksum the server sent; if not, or
   * if the delta is malformed, the same refresh asks again for the whole
   * answer, so a bad delta costs one extra request.
   */
  private async refresh(full = false): Promise<void> {
    const seq = ++this.seq;
    const context = this.context;
    const contextJson = canonicalJson(context);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const held = !full && this.held?.contextJson === contextJson ? this.held : undefined;
    try {
      const query = held === undefined ? '' : `?since=${held.version}&base=${held.checksum}`;
      const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/evaluate${query}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.o.clientKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ context }),
      });
      if (!res.ok) return;
      const body = (await res.json()) as AnswerBody | DeltaBody;
      const isDelta = held !== undefined && isObject(body) && 'from' in body;
      const flags = isDelta ? applyAnswerDelta(held.flags, body, held.version) : body.flags;
      const actual =
        flags !== undefined && typeof body.checksum === 'string'
          ? await sha256Hex(canonicalJson(flags), this.o.subtle)
          : undefined;
      // A newer request (another identify, or a later version) has been sent since.
      if (seq !== this.seq || this.closed) return;
      if (isDelta && (flags === undefined || actual === undefined || actual !== body.checksum)) {
        this.resyncs++;
        this.held = undefined;
        await this.refresh(true);
        return;
      }
      if (flags === undefined) return;
      if (actual !== undefined && actual !== body.checksum) {
        this.retry();
        return;
      }
      if (isDelta) this.deltas++;
      this.checksumFailures = 0;
      if (this.o.sendHeartbeats && !this.beatOnAnswer) {
        this.beatOnAnswer = true;
        this.scheduleHeartbeat(0);
      }
      // Only a verified answer can be the base of a delta.
      this.held =
        actual === undefined
          ? undefined
          : { contextJson, version: body.version, checksum: actual, flags };
      const before = this.all();
      const beforeFlags = this.flags;
      // Anything but an explicit false (an older server says nothing) counts as protected.
      const allowed = body.protected === false;
      const refusedNow = !allowed && this.overridesAllowed !== false;
      this.overridesAllowed = allowed;
      if (refusedNow) this.warnRefused();
      this.flags = flags;
      this.version = body.version;
      const first = !this.loaded;
      this.loaded = true;
      if (first) for (const w of this.readyWaiters.splice(0)) w();
      const after = this.all();
      const keys = [
        ...new Set([
          ...Object.keys(beforeFlags),
          ...Object.keys(flags),
          ...Object.keys(this.overrides),
        ]),
      ].filter(
        (k) =>
          JSON.stringify(ownValue(before, k)) !== JSON.stringify(ownValue(after, k)) ||
          JSON.stringify(ownValue(beforeFlags, k)) !== JSON.stringify(ownValue(flags, k)),
      );
      if (!first && keys.length > 0) for (const l of this.listeners) l(keys);
    } catch {
      // Offline or server down: keep the values we have (or the caller defaults).
    }
  }

  /** Fetches again after a garbled answer, backing off while they keep coming. */
  private retry(): void {
    this.resyncs++;
    const { initial, max } = this.o.retryMs;
    const delay = Math.min(max, initial * 2 ** Math.min(this.checksumFailures, 20));
    this.checksumFailures++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.refresh();
    }, delay);
  }

  private record(flag: string, variant: string): void {
    if (!this.o.sendExposures || this.closed) return;
    const key = `${flag}\u0000${variant}`;
    const n = this.exposures.get(key);
    if (n !== undefined) this.exposures.set(key, n + 1);
    else if (this.exposures.size < this.o.maxExposureKeys) this.exposures.set(key, 1);
  }

  private recordFirst(flag: string, variant: string): void {
    const who = contextKey(this.context);
    if (!this.o.sendExposures || this.closed || !validContextKey(who)) return;
    const key = `${flag}\u0000${who}`;
    if (this.seen.has(key)) return;
    if (this.firstExposures.size + this.conversions.length >= this.o.maxEvents) {
      this.droppedEvents++;
      return;
    }
    // Forgetting the oldest only means a user may be reported twice; the server keeps the first.
    if (this.seen.size >= SEEN_LIMIT) {
      const oldest = this.seen.values().next();
      if (oldest.done !== true) this.seen.delete(oldest.value);
    }
    this.seen.add(key);
    this.firstExposures.set(key, { flag, variant, key: who, at: Date.now() });
  }

  private take(): EventBatch {
    const batch: EventBatch = {
      events: [...this.exposures].map(([k, count]) => {
        const [flag = '', variant = ''] = k.split('\u0000');
        return { flag, variant, count };
      }),
      exposures: [...this.firstExposures.values()],
      conversions: this.conversions,
    };
    this.exposures = new Map();
    this.firstExposures = new Map();
    this.conversions = [];
    return batch;
  }

  private putBack(r: Partial<EventBatch>): void {
    for (const e of r.events ?? []) {
      const key = `${e.flag}\u0000${e.variant}`;
      const n = this.exposures.get(key);
      if (n !== undefined) this.exposures.set(key, n + e.count);
      else if (this.exposures.size < this.o.maxExposureKeys) this.exposures.set(key, e.count);
    }
    const room = () => this.firstExposures.size + this.conversions.length < this.o.maxEvents;
    for (const e of r.exposures ?? []) {
      const key = `${e.flag}\u0000${e.key}`;
      const pending = this.firstExposures.get(key);
      if (pending !== undefined) {
        if (e.at < pending.at) this.firstExposures.set(key, e);
      } else if (room()) this.firstExposures.set(key, e);
      else this.droppedEvents++;
    }
    for (const c of r.conversions ?? []) {
      if (room()) this.conversions.push(c);
      else this.droppedEvents++;
    }
  }

  /**
   * Sends pending exposure counts, first exposures and conversions, and what
   * is new in the context catalog. Does nothing offline.
   */
  async flush(): Promise<void> {
    if (this.offline) return;
    await this.flushEvents();
    await this.sendCatalog();
  }

  /**
   * The catalog report due now, if any: it offers everything again once a
   * day, so the server keeps seeing the attributes still in use.
   */
  private catalogReport() {
    const catalog = this.catalog;
    if (catalog === undefined) return undefined;
    if (Date.now() - this.catalogResentAt >= CATALOG_RESEND_MS) {
      catalog.resend();
      this.catalogResentAt = Date.now();
    }
    return catalog.report();
  }

  /**
   * Sends the kinds and attributes seen since the last report the server
   * took. A report it can't take now (429 with Retry-After, 5xx, the
   * network) stays pending for the next flush; a server without the endpoint
   * (404) turns reporting off.
   */
  private async sendCatalog(): Promise<void> {
    if (Date.now() < this.catalogRetryAt) return;
    const pending = this.catalogReport();
    if (pending === undefined) return;
    try {
      const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/contexts`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.o.clientKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(pending.report),
        keepalive: true,
      });
      if (res.status === 404) {
        this.catalog = undefined;
        return;
      }
      if (res.status === 429 || res.status >= 500) {
        const seconds = Number(res.headers.get('retry-after'));
        if (seconds > 0 && Number.isFinite(seconds))
          this.catalogRetryAt = Date.now() + seconds * 1000;
        return;
      }
      // Any other refusal would refuse the same report again.
      pending.sent();
    } catch {
      // Offline or server down: the report goes with a later flush.
    }
  }

  private async flushEvents(): Promise<void> {
    const requests = packEvents(this.take(), 200_000);
    for (let i = 0; i < requests.length; i++) {
      try {
        const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/events`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.o.clientKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(requests[i]),
          keepalive: true,
        });
        if (res.status === 429 || res.status >= 500) {
          for (const r of requests.slice(i)) this.putBack(r);
          return;
        }
      } catch {
        for (const r of requests.slice(i)) this.putBack(r);
        return;
      }
    }
  }

  /**
   * Last-chance delivery when the page is hidden. sendBeacon can't set
   * headers, so the (public) client key goes in the query string and the
   * body is sent as text/plain, which needs no CORS preflight. Browsers cap a
   * beacon at about 64 KB, so large batches go as several.
   */
  private beacon(): void {
    if (this.o.sendBeacon === undefined || this.offline) return;
    const key = `?key=${encodeURIComponent(this.o.clientKey)}`;
    const requests = packEvents(this.take(), 60_000);
    for (let i = 0; i < requests.length; i++) {
      const body = new Blob([JSON.stringify(requests[i])], { type: 'text/plain' });
      if (!this.o.sendBeacon(`${this.o.baseUrl}/sdk/v1/events${key}`, body)) {
        for (const r of requests.slice(i)) this.putBack(r);
        return;
      }
    }
    // A beacon has no answer: one the browser queued counts as sent, one it
    // refused (too large, or the queue full) stays pending.
    const pending = Date.now() < this.catalogRetryAt ? undefined : this.catalogReport();
    if (pending === undefined) return;
    const body = new Blob([JSON.stringify(pending.report)], { type: 'text/plain' });
    if (this.o.sendBeacon(`${this.o.baseUrl}/sdk/v1/contexts${key}`, body)) pending.sent();
  }

  private scheduleHeartbeat(delayMs: number): void {
    if (this.closed) return;
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      void this.heartbeat();
    }, delayMs);
  }

  /**
   * Tells the server this client is alive and which values it serves, then
   * schedules the next beat at the interval the server answers with. A
   * failed beat is not retried early: the next one says the same, only later.
   */
  private async heartbeat(): Promise<void> {
    let interval = this.o.heartbeatMs;
    const instance: Record<string, unknown> = {
      id: this.instanceId,
      sdk: 'browser',
      version: SDK_VERSION,
      connection: this.source?.readyState === 1 ? 'stream' : 'poll',
      rulesetVersion: this.version >= 0 ? this.version : null,
      startedAt: this.startedAt,
    };
    const runtime = browserRuntime(
      typeof navigator === 'undefined' ? undefined : navigator.userAgent,
    );
    if (runtime !== undefined) instance['runtime'] = runtime;
    try {
      const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/heartbeat`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.o.clientKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ instances: [instance] }),
      });
      if (res.ok) {
        interval = heartbeatInterval(await res.json(), interval);
        this.heartbeats++;
      }
    } catch {
      // Offline or server down: the next beat says the same, only later.
    }
    this.scheduleHeartbeat(interval);
  }

  close(): void {
    if (this.closed) return;
    this.beacon();
    this.closed = true;
    this.source?.close();
    if (this.timer !== null) clearInterval(this.timer);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.onHide);
  }
}

interface Held {
  contextJson: string;
  version: number;
  checksum: string;
  flags: Record<string, Evaluated>;
}

interface AnswerBody {
  version: number;
  flags: Record<string, Evaluated>;
  checksum?: unknown;
  protected?: unknown;
}

/** Only the flags whose answer changed since version `from`; see refresh(). */
interface DeltaBody {
  version: number;
  from: number;
  changed: Record<string, Evaluated>;
  removed: string[];
  checksum?: unknown;
  protected?: unknown;
  flags?: undefined;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The answer `flags` becomes with a delta applied, or undefined when the
 * delta is malformed or starts from another version. `flags` is not
 * changed; the caller checks the result's checksum before using it.
 */
export function applyAnswerDelta(
  flags: Readonly<Record<string, Evaluated>>,
  delta: unknown,
  from: number,
): Record<string, Evaluated> | undefined {
  if (!isObject(delta) || delta['from'] !== from) return undefined;
  const { version, changed, removed } = delta;
  if (typeof version !== 'number' || !Number.isSafeInteger(version)) return undefined;
  if (!isObject(changed) || !Array.isArray(removed)) return undefined;
  const gone = new Set<string>();
  for (const key of removed) {
    if (typeof key !== 'string' || !FLAG_KEY.test(key) || !Object.hasOwn(flags, key)) {
      return undefined;
    }
    gone.add(key);
  }
  const out: Record<string, Evaluated> = {};
  const put = (key: string, e: Evaluated) => {
    Object.defineProperty(out, key, {
      value: e,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };
  for (const [key, e] of Object.entries(flags)) if (!gone.has(key)) put(key, e);
  for (const [key, e] of Object.entries(changed)) {
    if (!FLAG_KEY.test(key) || !isObject(e) || typeof e['reason'] !== 'string') return undefined;
    put(key, e as unknown as Evaluated);
  }
  return out;
}

interface CountEvent {
  flag: string;
  variant: string;
  count: number;
}

interface FirstExposure {
  flag: string;
  variant: string;
  key: string;
  at: number;
}

interface Conversion {
  id: string;
  event: string;
  key: string;
  value?: number;
  at: number;
}

interface EventBatch {
  events: CountEvent[];
  exposures: FirstExposure[];
  conversions: Conversion[];
}

const EVENT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Flag keys have the same format as event keys. */
const FLAG_KEY = EVENT_KEY;

function ownValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Checks a map of flag keys to JSON values, copying it so later edits by the caller don't leak in. */
function checkValues(input: unknown, source: string): Record<string, Value> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError(`${source} must map flag keys to values`);
  }
  const out: Record<string, Value> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!FLAG_KEY.test(key))
      throw new TypeError(`${source}: ${JSON.stringify(key)} is not a valid flag key`);
    if (!isJson(value, 0)) throw new TypeError(`${source}: the value for ${key} is not JSON`);
    Object.defineProperty(out, key, {
      value: JSON.parse(JSON.stringify(value)) as Value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Checks bootstrap values, which usually come from parsing a page, and copies them. */
function checkBootstrap(input: unknown): Bootstrap {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError('bootstrap must be the object @flagship/node bootstrap() returns');
  }
  const b = input as Record<string, unknown>;
  if (typeof b['version'] !== 'number' || !Number.isSafeInteger(b['version'])) {
    throw new TypeError('bootstrap.version must be an integer');
  }
  const contextKey = b['contextKey'];
  if (contextKey !== undefined && typeof contextKey !== 'string') {
    throw new TypeError('bootstrap.contextKey must be a string');
  }
  const flags = b['flags'];
  if (typeof flags !== 'object' || flags === null || Array.isArray(flags)) {
    throw new TypeError('bootstrap.flags must map flag keys to results');
  }
  const out: Record<string, Evaluated> = {};
  for (const [key, raw] of Object.entries(flags)) {
    if (!FLAG_KEY.test(key)) {
      throw new TypeError(`bootstrap: ${JSON.stringify(key)} is not a valid flag key`);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TypeError(`bootstrap: the result for ${key} is not an object`);
    }
    const r = raw as Record<string, unknown>;
    const { value, variant, reason, errorCode } = r;
    if (typeof reason !== 'string') {
      throw new TypeError(`bootstrap: the result for ${key} has no reason`);
    }
    if (value !== undefined && !isJson(value, 0)) {
      throw new TypeError(`bootstrap: the value for ${key} is not JSON`);
    }
    if (variant !== undefined && typeof variant !== 'string') {
      throw new TypeError(`bootstrap: the variant of ${key} is not a string`);
    }
    if (errorCode !== undefined && typeof errorCode !== 'string') {
      throw new TypeError(`bootstrap: the errorCode of ${key} is not a string`);
    }
    // Same field order as the server's answers, which refresh() compares as JSON.
    const e = {} as Evaluated;
    if (value !== undefined) e.value = JSON.parse(JSON.stringify(value)) as Value;
    if (variant !== undefined) e.variant = variant;
    e.reason = reason;
    if (errorCode !== undefined) e.errorCode = errorCode;
    Object.defineProperty(out, key, {
      value: e,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const result: Bootstrap = { version: b['version'], flags: out };
  if (contextKey !== undefined) result.contextKey = contextKey;
  return result;
}

function isJson(v: unknown, depth: number): v is Value {
  if (depth > 64) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJson(x, depth + 1));
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(v).every((x) => isJson(x, depth + 1));
  }
  return false;
}
const SEEN_LIMIT = 1000;

/** The server takes context keys of 1 to 1,024 characters. */
/**
 * The string events identify a context by, as canonicalContextKey in
 * @flagship/core computes it: a user's key, or for any other multi-kind
 * context its kinds in sorted order as `kind:key` (with "%" and ":" in keys
 * escaped) joined by ":". Undefined for a context the server would refuse.
 */
export function contextKey(context: Context): string | undefined {
  if (context.kind !== 'multi' || Object.hasOwn(context, 'key')) {
    return typeof context.key === 'string' && context.key !== '' ? context.key : undefined;
  }
  const kinds = Object.keys(context)
    .filter((k) => k !== 'kind')
    .sort();
  const parts: string[] = [];
  for (const kind of kinds) {
    const key = (context[kind] as Partial<ContextAttributes> | null)?.key;
    if (typeof key !== 'string' || key === '') return undefined;
    parts.push(`${kind}:${key.replaceAll('%', '%25').replaceAll(':', '%3A')}`);
  }
  if (parts.length === 0) return undefined;
  if (kinds.length === 1 && kinds[0] === 'user') return (context.user as ContextAttributes).key;
  return parts.join(':');
}

function validContextKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= 1024;
}

/** A random id for a conversion, so a retried request is stored once. */
/**
 * The interval a heartbeat answer asks for, held to 10 s to 1 h, or
 * `fallback` when it names none.
 */
export function heartbeatInterval(body: unknown, fallback: number): number {
  const seconds = isObject(body) ? body['intervalSeconds'] : undefined;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return fallback;
  return Math.min(HEARTBEAT_BOUNDS_MS.max, Math.max(HEARTBEAT_BOUNDS_MS.min, seconds * 1000));
}

/**
 * The browser's name and major version from its user agent, such as
 * "chrome 131", or undefined for one it does not recognise. Only the major
 * version is reported, so the heartbeat adds nothing to fingerprint a user.
 */
export function browserRuntime(userAgent: string | undefined): string | undefined {
  if (userAgent === undefined) return undefined;
  const patterns: [string, RegExp][] = [
    ['edge', /\bEdg(?:e|A|iOS)?\/(\d+)/],
    ['opera', /\bOPR\/(\d+)/],
    ['samsung', /\bSamsungBrowser\/(\d+)/],
    ['firefox', /\b(?:Firefox|FxiOS)\/(\d+)/],
    ['chrome', /\b(?:Chrome|CriOS)\/(\d+)/],
    ['safari', /\bVersion\/(\d+)[^ ]* (?:Mobile\/\S+ )?Safari\//],
  ];
  for (const [name, re] of patterns) {
    const m = re.exec(userAgent);
    if (m !== null) return `${name} ${m[1]}`;
  }
  return undefined;
}

function eventId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Splits pending events into request bodies of at most 1,000 items and about
 * `maxBytes` of JSON. Empty lists are left out.
 */
export function packEvents(batch: EventBatch, maxBytes: number): Partial<EventBatch>[] {
  const out: Partial<EventBatch>[] = [];
  let current: EventBatch = { events: [], exposures: [], conversions: [] };
  let items = 0;
  let bytes = 0;
  const finish = () => {
    if (items === 0) return;
    const body: Partial<EventBatch> = {};
    if (current.events.length > 0) body.events = current.events;
    if (current.exposures.length > 0) body.exposures = current.exposures;
    if (current.conversions.length > 0) body.conversions = current.conversions;
    out.push(body);
    current = { events: [], exposures: [], conversions: [] };
    items = 0;
    bytes = 0;
  };
  const add = <K extends keyof EventBatch>(list: K, item: EventBatch[K][number]) => {
    const size = JSON.stringify(item).length + 1;
    if (items >= 1000 || (items > 0 && bytes + size > maxBytes)) finish();
    (current[list] as EventBatch[K][number][]).push(item);
    items++;
    bytes += size;
  };
  for (const e of batch.events) add('events', e);
  for (const e of batch.exposures) add('exposures', e);
  for (const c of batch.conversions) add('conversions', c);
  finish();
  return out;
}

export function createClient(options: BrowserClientOptions): BrowserClient {
  return new BrowserClient(options);
}
