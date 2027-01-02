import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  canonicalContextKey,
  ContextCatalog,
  RulesetDigest,
  applyRulesetDelta,
  attachMemberFile,
  BIG_SEGMENT_HEADER_BYTES,
  BIG_SEGMENT_LIMITS,
  evaluate,
  evaluateAll,
  keySchema,
  own,
  parseBigSegment,
  parseYaml,
  validateFlag,
  validateRuleset,
  validateSegment,
  type Context,
  type ContextValue,
  type BigSegment,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core';
import type { Bootstrap, BootstrapFlag } from './bootstrap.js';
import { SseParser, type SseMessage } from './sse.js';

type JsonValue = Flag['variants'][number]['value'];

/** This SDK's version, sent in its user agent and heartbeats. */
export const SDK_VERSION = '0.1.0';

/** Shortest and longest heartbeat interval the client keeps, whatever the server asks. */
const HEARTBEAT_BOUNDS_MS = { min: 10_000, max: 3_600_000 };

/** How often the context catalog is offered whole again, so the server keeps what is in use. */
const CATALOG_RESEND_MS = 86_400_000;

/** Says whether a ruleset response holds the whole ruleset or a delta. */
const RULESET_HEADER = 'x-flagship-ruleset';

export interface Logger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface ClientOptions {
  /** A server key (fss_...) for the environment to evaluate. Left out with `offlineFile`. */
  sdkKey?: string;
  /** Where the flagship server is, e.g. https://flags.example.com. Left out with `offlineFile`. */
  baseUrl?: string;
  /**
   * Evaluate a saved ruleset (the JSON `GET /sdk/v1/ruleset` answers) and
   * never touch the network: for tests, CI and working offline. Takes no SDK
   * key, so it can't be pointed at an environment. Sends no events. The file
   * is read again when it changes (see `watchFiles`).
   */
  offlineFile?: string;
  /**
   * Values to serve for these flags whatever the rules say, for every
   * context, with reason OVERRIDE. With an SDK key they apply only while the
   * server says the key's environment is not protected (needs no approvals),
   * so a production key never serves them. Overridden flags send no exposures.
   */
  overrides?: Record<string, JsonValue>;
  /**
   * A JSON or YAML file mapping flag keys to override values, read again
   * when it changes. Its values win over `overrides` and `setOverrides()`.
   */
  overridesFile?: string;
  /** Read `offlineFile` and `overridesFile` again when they change (true). */
  watchFiles?: boolean;
  /** How often watched files are checked for changes (500 ms). */
  watchIntervalMs?: number;
  /** Receive changes over SSE (default). When false, poll with ETags. */
  streaming?: boolean;
  /** Poll interval when streaming is off or the stream is down (30 s). */
  pollIntervalMs?: number;
  /** Timeout for one-shot requests (10 s). */
  requestTimeoutMs?: number;
  /**
   * How long a new ruleset waits for the large segment membership files it
   * names before it is used without the ones still missing (10 s). Until
   * then the ruleset in use stays, so nobody drops out of a segment while its
   * new file downloads; a file that arrives later is attached when it does.
   */
  segmentFileWaitMs?: number;
  /** Reconnect if the stream is silent this long; the server pings every 15 s (60 s). */
  streamIdleTimeoutMs?: number;
  /** First and largest delay between stream reconnects (1 s, 30 s); jittered. */
  reconnectMs?: { initial: number; max: number };
  /** Report which variants were served, so the UI can show counts (true). */
  sendExposures?: boolean;
  /** How often exposure counts are sent (10 s). */
  exposureFlushMs?: number;
  /** Distinct flag/variant pairs held between flushes before new ones are dropped (10,000). */
  maxExposureKeys?: number;
  /**
   * First exposures and conversions held between flushes before new ones are
   * dropped (10,000). A first exposure is sent once per context and flag, and
   * only for contexts a percentage split bucketed, so experiment results can
   * attribute conversions to the variant each context saw first.
   */
  maxEvents?: number;
  /** Context and flag pairs remembered as already reported; the oldest are forgotten first (10,000). */
  maxSeenContexts?: number;
  /**
   * Report this instance to the server (its SDK and runtime versions, how it
   * receives changes, the ruleset version in use) so the admin can show
   * connected, stale and outdated instances (true). Carries no contexts.
   */
  sendHeartbeats?: boolean;
  /** How often heartbeats are sent until the server says otherwise (60 s). */
  heartbeatMs?: number;
  /**
   * Report the context kinds and attributes this app evaluates, with their
   * types and a few sample values, so the admin's rule builder can offer
   * them (true). Private attributes are reported by name and type only. Sent
   * with the events flush, and only what the server has not been told.
   */
  sendContextCatalog?: boolean;
  /**
   * Attribute names whose values never leave the app, in every kind, on top
   * of each context's own `privateAttributes` list. `key` is never private.
   */
  privateAttributes?: string[];
  /** Make every attribute but `key` private: the catalog gets names and types only (false). */
  allAttributesPrivate?: boolean;
  logger?: Logger;
  fetch?: typeof fetch;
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
  /** The evaluator's reason, or OVERRIDE for a local override. */
  reason: string;
  ruleId?: string;
  errorCode?: ErrorCode;
}

/**
 * initializing: no ruleset yet, every call returns the caller's default.
 * ready: we have a ruleset and a live connection (stream or successful poll).
 * stale: we have a ruleset but can't reach the server; we keep using it.
 */
export type Status = 'initializing' | 'ready' | 'stale' | 'closed';

export interface ChangeEvent {
  version: number;
  flags: string[];
  segments: string[];
  /**
   * The W3C `traceparent` of the server's fan-out that delivered this change,
   * when the server traced it: its trace is the trace of the API call that
   * made the change, so an app can log it or start its own span under it.
   * Only stream patches carry one.
   */
  traceparent?: string;
}

const TRACEPARENT = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;

export class AuthError extends Error {}

/** The ruleset or a patch did not match the checksum the server sent with it. */
export class ChecksumError extends Error {}

/** Overrides were set but the key's environment is protected, so they are not applied. */
export class OverrideRefusedError extends Error {}

/** An offline or overrides file could not be read or is not valid. */
export class LocalFileError extends Error {}

/** A membership file a segment names could not be fetched, or did not match its hash. */
export class SegmentFileError extends Error {}

/** The largest membership file there can be: a header and a million 8-byte hashes. */
const MAX_SEGMENT_FILE_BYTES = BIG_SEGMENT_HEADER_BYTES + BIG_SEGMENT_LIMITS.keys * 8;

/** What changed between the ruleset in use and the one waiting for its files. */
interface PendingChange {
  /** A whole ruleset replaced it: compare the two. */
  diff: boolean;
  flags: Set<string>;
  segments: Set<string>;
  traceparent?: string;
}

const noChange = (): PendingChange => ({ diff: false, flags: new Set(), segments: new Set() });

/** The membership files a ruleset names. */
function namedFiles(ruleset: Ruleset | undefined): Set<string> {
  const out = new Set<string>();
  if (ruleset === undefined) return out;
  for (const segment of Object.values(ruleset.segments)) {
    if (segment.memberFile !== undefined) out.add(segment.memberFile);
  }
  return out;
}

/** The header the server answers with; `false` is the only value that allows overrides. */
const PROTECTED_HEADER = 'x-flagship-environment-protected';

const sha256 = (text: string): Uint8Array => createHash('sha256').update(text, 'utf8').digest();

const silent: Logger = { warn: () => undefined, error: () => undefined };

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

interface Events {
  ready: [];
  change: [ChangeEvent];
  status: [Status];
  error: [Error];
}

/**
 * Server-side client. Evaluation is local: a call to `variation` reads the
 * in-memory ruleset and never touches the network. The ruleset arrives over
 * SSE (resuming with Last-Event-ID after a drop) or by ETag polling, and the
 * last good copy is kept for as long as the server is unreachable.
 */
export class FlagshipClient extends EventEmitter<Events> {
  /** The ruleset in use: every evaluation reads it. */
  private ruleset: Ruleset | undefined;
  /**
   * The newest verified ruleset, which patches and deltas apply to. It is
   * `ruleset` unless it names membership files still being fetched.
   */
  private latest: Ruleset | undefined;
  /** What `latest` changes, for the change event sent when it goes into use. */
  private pending: PendingChange = noChange();
  /** Entry digests of `latest`, so each patch is checked without rehashing everything. */
  private digest: RulesetDigest | undefined;
  /** Parsed membership files by SHA-256, for the rulesets in use and waiting. */
  private readonly files = new Map<string, BigSegment>();
  /** Files being fetched, and failed attempts of each since it last arrived. */
  private readonly fetching = new Set<string>();
  private readonly fileFailures = new Map<string, number>();
  private readonly fileRetries = new Map<string, NodeJS.Timeout>();
  /** Files a ruleset waited for long enough: rulesets naming them no longer wait. */
  private readonly overdue = new Set<string>();
  private fileWait: NodeJS.Timeout | null = null;
  /** Checksum failures since the last verified snapshot; drives reconnect backoff. */
  private checksumFailures = 0;
  private etag: string | undefined;
  private lastEventId: string | undefined;
  private state: Status = 'initializing';
  private streamConnected = false;
  private pollOk = false;
  private readonly lifetime = new AbortController();
  private streamAbort: AbortController | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private exposures = new Map<string, number>();
  private exposureWindow = Date.now();
  private exposureRetryAt = 0;
  private exposureFailures = 0;
  /** First exposures waiting to be sent, by flag and context key. */
  private firstExposures = new Map<string, FirstExposure>();
  /** Flag and context pairs already reported, oldest first. */
  private seen = new Set<string>();
  private conversions: Conversion[] = [];
  private flushing: Promise<void> | null = null;
  private flushFollowUp: Promise<void> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatFailures = 0;
  /** What contexts this app evaluates, for the rule builder; undefined when not reported. */
  private catalog: ContextCatalog | undefined;
  private catalogResentAt = Date.now();
  private catalogRetryAt = 0;
  private readonly startedAt = Date.now();
  private readonly o: Required<
    Omit<
      ClientOptions,
      'logger' | 'fetch' | 'sdkKey' | 'baseUrl' | 'offlineFile' | 'overrides' | 'overridesFile'
    >
  > & {
    sdkKey: string;
    baseUrl: string;
    logger: Logger;
    fetch: typeof fetch;
  };
  private readonly offline: boolean;
  /** Overrides from the options and setOverrides(). */
  private codeOverrides: Record<string, JsonValue> = {};
  /** Overrides from `overridesFile`, which win over the others. */
  private fileOverrides: Record<string, JsonValue> = {};
  private overrides: Record<string, JsonValue> = {};
  /**
   * Whether overrides may be served: true offline, else what the server last
   * said about the environment (undefined until it has answered).
   */
  private overridesAllowed: boolean | undefined;
  private readonly watched: NodeJS.Timeout[] = [];
  /** Exposure counts discarded because the buffer was full. */
  droppedExposures = 0;
  /** First exposures and conversions discarded because the buffer was full. */
  droppedEvents = 0;
  /**
   * Full resyncs forced because a snapshot or patch did not match its
   * checksum, or a patch could not be applied. Non-zero means the stream lost
   * or garbled something and the client recovered by fetching it all again.
   */
  resyncs = 0;
  /** Polls answered with only what changed (a delta) rather than the whole ruleset. */
  deltas = 0;
  /** Names this client in heartbeats, and so on the admin's connected SDKs page. */
  readonly instanceId: string = randomUUID();
  /** Heartbeats the server accepted. */
  heartbeats = 0;
  /** Membership files fetched, checked and attached. */
  segmentFiles = 0;

  constructor(options: ClientOptions) {
    super();
    this.offline = options.offlineFile !== undefined;
    if (this.offline) {
      if (options.sdkKey !== undefined || options.baseUrl !== undefined) {
        throw new TypeError(
          'offlineFile makes no requests: leave out sdkKey and baseUrl, so a saved ruleset is never tied to a live environment',
        );
      }
    } else {
      if (options.sdkKey === undefined || !/^fss_/.test(options.sdkKey)) {
        throw new TypeError(
          'sdkKey must be a server key (fss_...); browsers use @flagship/browser',
        );
      }
      if (options.baseUrl === undefined) {
        throw new TypeError('baseUrl is required unless offlineFile is set');
      }
    }
    this.o = {
      streaming: true,
      pollIntervalMs: 30_000,
      requestTimeoutMs: 10_000,
      streamIdleTimeoutMs: 60_000,
      segmentFileWaitMs: 10_000,
      reconnectMs: { initial: 1000, max: 30_000 },
      sendExposures: true,
      exposureFlushMs: 10_000,
      maxExposureKeys: 10_000,
      maxEvents: 10_000,
      maxSeenContexts: 10_000,
      watchFiles: true,
      watchIntervalMs: 500,
      sendHeartbeats: true,
      heartbeatMs: 60_000,
      sendContextCatalog: true,
      privateAttributes: [],
      allAttributesPrivate: false,
      ...options,
      sdkKey: options.sdkKey ?? '',
      baseUrl: (options.baseUrl ?? '').replace(/\/+$/, ''),
      logger: options.logger ?? silent,
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    };
    // Unhandled 'error' events would crash the process; errors are reported, never thrown.
    this.on('error', () => undefined);
    if (options.overrides !== undefined) {
      this.codeOverrides = checkOverrides(options.overrides, 'overrides');
    }
    try {
      if (options.overridesFile !== undefined) {
        const file = options.overridesFile;
        // Watching starts before the first read, so an edit made meanwhile isn't missed.
        this.watch(file, () => {
          this.reloadOverridesFile(file);
        });
        this.fileOverrides = readOverridesFile(file);
      }
      this.overrides = { ...this.codeOverrides, ...this.fileOverrides };
      if (options.offlineFile !== undefined) {
        const file = options.offlineFile;
        this.overridesAllowed = true;
        // Offline is as connected as it gets: the status is ready from the start.
        this.pollOk = true;
        this.watch(file, () => {
          this.reloadOfflineFile(file);
        });
        if (!this.accept(readRulesetFile(file), file)) {
          throw new LocalFileError(`${file} does not match the checksum it carries`);
        }
        return;
      }
    } catch (err) {
      this.unwatchAll();
      throw err;
    }
    if (this.o.sendContextCatalog) {
      this.catalog = new ContextCatalog({
        privateAttributes: this.o.privateAttributes,
        allAttributesPrivate: this.o.allAttributesPrivate,
      });
    }
    if (this.o.streaming) void this.streamLoop();
    else this.schedulePoll(0);
    // Conversions are sent even with sendExposures off, so the timer always runs.
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.o.exposureFlushMs);
    this.flushTimer.unref();
    if (this.o.sendHeartbeats) {
      // The first beat goes with the first ruleset, so it says which one is in use.
      this.scheduleHeartbeat(this.o.heartbeatMs);
      this.once('ready', () => {
        this.scheduleHeartbeat(0);
      });
    }
  }

  get status(): Status {
    return this.state;
  }

  /** The ruleset version in use, or undefined before the first one arrives. */
  get version(): number | undefined {
    return this.ruleset?.version;
  }

  /**
   * True when overrides are being served: offline, or the server has said
   * the key's environment is not protected.
   */
  get overridesActive(): boolean {
    return this.overridesAllowed === true;
  }

  /**
   * Replaces the overrides set in code (the `overrides` option). Values from
   * `overridesFile` still win. Emits `change` for the flags whose served
   * value may have changed. Throws a TypeError for an invalid flag key.
   */
  setOverrides(overrides: Record<string, JsonValue>): void {
    this.codeOverrides = checkOverrides(overrides, 'overrides');
    this.applyOverrides();
  }

  /** The overrides in effect when allowed: code ones, then the file's on top. */
  getOverrides(): Record<string, JsonValue> {
    return { ...this.overrides };
  }

  /**
   * Checksum of the newest verified ruleset (see RulesetDigest in
   * @flagship/core), which is the one in use unless it is waiting for
   * membership files.
   */
  get checksum(): string | undefined {
    return this.digest?.checksum;
  }

  /** Resolves true once a ruleset is loaded, false if `timeoutMs` passes first. */
  ready(timeoutMs = 10_000): Promise<boolean> {
    if (this.ruleset !== undefined) return Promise.resolve(true);
    if (this.state === 'closed') return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.off('ready', onReady);
        resolve(ok);
      };
      const onReady = () => {
        done(true);
      };
      const timer = setTimeout(() => {
        done(false);
      }, timeoutMs);
      timer.unref();
      this.on('ready', onReady);
    });
  }

  /** Full evaluation result; `fallback` is returned on any error. */
  detail<T extends JsonValue>(flagKey: string, context: Context, fallback: T): Detail<T> {
    this.catalog?.observe(context);
    if (this.overridesAllowed === true && Object.hasOwn(this.overrides, flagKey)) {
      return this.overridden(flagKey) as Detail<T>;
    }
    if (this.ruleset === undefined) {
      return { value: fallback, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY' };
    }
    const e = evaluate(this.ruleset, flagKey, context);
    if (e.reason === 'ERROR') return { value: fallback, reason: 'ERROR', errorCode: e.errorCode };
    this.recordExposure(flagKey, e.variant);
    if (e.reason === 'SPLIT') {
      this.recordFirstExposure(flagKey, e.variant, canonicalContextKey(context));
    }
    const d: Detail<T> = { value: e.value as T, variant: e.variant, reason: e.reason };
    if (e.ruleId !== undefined) d.ruleId = e.ruleId;
    return d;
  }

  private overridden(flagKey: string): Detail<JsonValue> {
    const value = this.overrides[flagKey] as JsonValue;
    const d: Detail<JsonValue> = { value, reason: 'OVERRIDE' };
    const flag = this.ruleset === undefined ? undefined : own(this.ruleset.flags, flagKey);
    const text = JSON.stringify(value);
    const variant = flag?.variants.find((v) => JSON.stringify(v.value) === text);
    if (variant !== undefined) d.variant = variant.key;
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
   * Records a conversion for `context`, such as a purchase, to be sent with
   * the next flush. Experiment results count it for the variant of each flag
   * the context was first served. `value` (a price, a duration) is optional.
   * Returns false, and records nothing, if the event key or value is invalid,
   * the buffer is full, or the client is closed.
   */
  track(event: string, context: Context, value?: number): boolean {
    if (this.state === 'closed') return false;
    if (this.offline) {
      this.o.logger.warn('track() records nothing offline', { event });
      return false;
    }
    this.catalog?.observe(context);
    const key = canonicalContextKey(context);
    if (!keySchema.safeParse(event).success || !validContextKey(key)) {
      this.o.logger.warn('track() ignored an invalid event', { event });
      return false;
    }
    if (value !== undefined && !validValue(value)) {
      this.o.logger.warn('track() ignored an invalid value', { event });
      return false;
    }
    if (this.pendingEvents() >= this.o.maxEvents) {
      this.droppedEvents++;
      return false;
    }
    const c: Conversion = { id: randomUUID(), event, key, at: Date.now() };
    if (value !== undefined) c.value = value;
    this.conversions.push(c);
    return true;
  }

  /**
   * The client-side flags evaluated for `context`, for a page rendered on the
   * server to pass to the browser SDK (see `serializeBootstrap`). It holds
   * exactly what the server would answer the browser with: values, variants
   * and reasons, no rules, and no overrides, since a browser could not keep
   * serving them after its first fetch. Records no exposures: the browser
   * does once it shows a value. Undefined until a ruleset has loaded.
   */
  bootstrap(context: Context): Bootstrap | undefined {
    if (this.ruleset === undefined) return undefined;
    this.catalog?.observe(context);
    const flags: Record<string, BootstrapFlag> = {};
    for (const [key, e] of Object.entries(
      evaluateAll(this.ruleset, context, (flag) => flag.clientSide),
    )) {
      Object.defineProperty(flags, key, {
        value:
          e.reason === 'ERROR'
            ? { reason: e.reason, errorCode: e.errorCode }
            : { value: e.value, variant: e.variant, reason: e.reason },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return {
      version: this.ruleset.version,
      contextKey: canonicalContextKey(context) ?? '',
      flags,
    };
  }

  /** Keys of the flags in the current ruleset. */
  flagKeys(): string[] {
    return Object.keys(this.ruleset?.flags ?? {});
  }

  /** Stops streaming and polling and sends any pending exposure counts. */
  async close(): Promise<void> {
    if (this.state === 'closed') return;
    this.setStatus('closed');
    this.lifetime.abort();
    this.unwatchAll();
    this.streamAbort?.abort();
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    if (this.fileWait !== null) clearTimeout(this.fileWait);
    for (const timer of this.fileRetries.values()) clearTimeout(timer);
    this.fileRetries.clear();
    this.exposureRetryAt = 0;
    await this.flush();
  }

  /**
   * Polls the file's stat (editors often save by writing a new file and
   * renaming it, which fs.watch loses track of) and reloads when it differs
   * from the stat taken before the last read. fs.watchFile isn't used: it
   * takes its first stat later, so an edit made right after loading could
   * become its baseline and never be reported.
   */
  private watch(file: string, reload: () => void): void {
    if (!this.o.watchFiles) return;
    const id = (st: Stats | undefined) =>
      st === undefined ? 'missing' : `${st.ino}:${st.size}:${st.mtimeMs}`;
    let last = id(statSync(file, { throwIfNoEntry: false }));
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void stat(file)
        .then(
          (st) => id(st),
          () => 'missing',
        )
        .then((next) => {
          if (next === last || this.isClosed()) return;
          last = next;
          reload();
        })
        .finally(() => {
          busy = false;
        });
    }, this.o.watchIntervalMs);
    timer.unref();
    this.watched.push(timer);
  }

  private unwatchAll(): void {
    for (const timer of this.watched.splice(0)) clearInterval(timer);
  }

  private reloadOfflineFile(file: string): void {
    let raw: unknown;
    try {
      raw = readRulesetFile(file);
    } catch (err) {
      // Keep the ruleset in use: a half-written file must not wipe it.
      this.o.logger.error('could not reload the offline file', { file, error: String(err) });
      this.emit('error', err as Error);
      return;
    }
    this.accept(raw, file);
  }

  private reloadOverridesFile(file: string): void {
    try {
      this.fileOverrides = readOverridesFile(file);
    } catch (err) {
      this.o.logger.error('could not reload the overrides file', { file, error: String(err) });
      this.emit('error', err as Error);
      return;
    }
    this.applyOverrides();
  }

  /** Recomputes the overrides in effect and reports the flags whose value may differ. */
  private applyOverrides(): void {
    const before = this.overrides;
    this.overrides = { ...this.codeOverrides, ...this.fileOverrides };
    if (this.overridesAllowed !== true) {
      this.warnRefused();
      return;
    }
    const flags = [...new Set([...Object.keys(before), ...Object.keys(this.overrides)])].filter(
      (k) => JSON.stringify(own(before, k)) !== JSON.stringify(own(this.overrides, k)),
    );
    if (flags.length > 0) this.emit('change', { version: this.version ?? 0, flags, segments: [] });
  }

  /**
   * Takes what the server said about the environment. Anything but an
   * explicit "false" (an older server sends nothing) counts as protected.
   */
  private learnProtection(res: Response): void {
    const allowed = res.headers.get(PROTECTED_HEADER) === 'false';
    if (allowed === this.overridesAllowed) return;
    const was = this.overridesAllowed === true;
    this.overridesAllowed = allowed;
    if (!allowed) this.warnRefused();
    const flags = Object.keys(this.overrides);
    if (was !== allowed && flags.length > 0 && this.ruleset !== undefined) {
      this.emit('change', { version: this.ruleset.version, flags, segments: [] });
    }
  }

  private warnRefused(): void {
    if (this.overridesAllowed !== false || Object.keys(this.overrides).length === 0) return;
    const message =
      'overrides are not applied: the SDK key belongs to a protected environment (one that needs approvals)';
    this.o.logger.error(message);
    this.emit('error', new OverrideRefusedError(message));
  }

  private pendingEvents(): number {
    return this.firstExposures.size + this.conversions.length;
  }

  private isClosed(): boolean {
    return this.lifetime.signal.aborted;
  }

  private setStatus(next: Status): void {
    if (this.state === next || this.state === 'closed') return;
    this.state = next;
    this.emit('status', next);
  }

  private refreshStatus(): void {
    if (this.ruleset === undefined) return;
    this.setStatus(this.streamConnected || this.pollOk ? 'ready' : 'stale');
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${this.o.sdkKey}`,
      'user-agent': `flagship-node/${SDK_VERSION}`,
      ...extra,
    };
  }

  /**
   * Takes a newly verified ruleset: patches and deltas apply to it from now
   * on, and it goes into use as soon as the membership files it names are
   * attached (see `publish`).
   */
  private install(
    next: Ruleset,
    change: { flags: string[]; segments: string[]; traceparent?: string } | 'diff',
  ): void {
    this.latest = next;
    if (change === 'diff') this.pending.diff = true;
    else {
      for (const k of change.flags) this.pending.flags.add(k);
      for (const k of change.segments) this.pending.segments.add(k);
      if (change.traceparent !== undefined) this.pending.traceparent = change.traceparent;
    }
    this.publish();
  }

  /**
   * Puts `latest` into use once every membership file it names is held, or
   * has been waited for for `segmentFileWaitMs`, fetching the ones missing.
   * Held files are attached to the new segment objects first, so the swap
   * never shows a segment without its members.
   */
  private publish(): void {
    const next = this.latest;
    if (next === undefined || this.isClosed()) return;
    const named = namedFiles(next);
    let waiting = false;
    for (const sha256 of named) {
      if (this.files.has(sha256)) continue;
      this.fetchFile(sha256);
      if (!this.overdue.has(sha256)) waiting = true;
    }
    if (waiting) {
      this.fileWait ??= setTimeout(() => {
        this.fileWait = null;
        const missing = [...namedFiles(this.latest)].filter((h) => !this.files.has(h));
        for (const sha256 of missing) this.overdue.add(sha256);
        if (missing.length > 0) {
          const message = `using a ruleset without ${missing.length} membership file(s) it names; they are attached when they arrive`;
          this.o.logger.error(message, { files: missing.map((h) => h.slice(0, 12)) });
          this.emit('error', new SegmentFileError(message));
        }
        this.publish();
      }, this.o.segmentFileWaitMs);
      this.fileWait.unref();
      return;
    }
    if (this.fileWait !== null) {
      clearTimeout(this.fileWait);
      this.fileWait = null;
    }
    this.attachFiles(next);
    const previous = this.ruleset;
    const pending = this.pending;
    this.pending = noChange();
    this.ruleset = next;
    this.dropUnnamedFiles();
    if (previous === undefined) {
      this.refreshStatus();
      this.emit('ready');
      return;
    }
    const flags = new Set(pending.flags);
    const segments = new Set(pending.segments);
    if (pending.diff) {
      const changed = (a: Record<string, unknown>, b: Record<string, unknown>) =>
        [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
          (k) => JSON.stringify(own(a, k)) !== JSON.stringify(own(b, k)),
        );
      for (const k of changed(previous.flags, next.flags)) flags.add(k);
      for (const k of changed(previous.segments, next.segments)) segments.add(k);
    }
    if (flags.size > 0 || segments.size > 0) {
      this.emit('change', {
        version: next.version,
        flags: [...flags],
        segments: [...segments],
        ...(pending.traceparent === undefined ? {} : { traceparent: pending.traceparent }),
      });
    }
  }

  /** Gives every segment of `ruleset` that names a held file its file. */
  private attachFiles(ruleset: Ruleset): void {
    for (const segment of Object.values(ruleset.segments)) {
      const file =
        segment.memberFile === undefined ? undefined : this.files.get(segment.memberFile);
      if (file !== undefined) attachMemberFile(segment, file);
    }
  }

  /** Forgets files neither the ruleset in use nor the one waiting names. */
  private dropUnnamedFiles(): void {
    const named = namedFiles(this.ruleset);
    for (const h of namedFiles(this.latest)) named.add(h);
    for (const h of this.files.keys()) if (!named.has(h)) this.files.delete(h);
    for (const h of this.overdue) if (!named.has(h)) this.overdue.delete(h);
    for (const h of this.fileFailures.keys()) if (!named.has(h)) this.fileFailures.delete(h);
    for (const [h, timer] of this.fileRetries) {
      if (!named.has(h)) {
        clearTimeout(timer);
        this.fileRetries.delete(h);
      }
    }
  }

  /**
   * Fetches a membership file unless it is held, on its way or waiting for
   * a retry; checks its SHA-256 and parses it. A failure is retried with the
   * reconnect backoff for as long as a ruleset names the file.
   */
  private fetchFile(sha256: string): void {
    if (this.offline || this.isClosed()) {
      // Nothing is fetched offline: the file includes nobody, as documented.
      this.overdue.add(sha256);
      return;
    }
    if (this.files.has(sha256) || this.fetching.has(sha256) || this.fileRetries.has(sha256)) return;
    this.fetching.add(sha256);
    void this.downloadFile(sha256)
      .then(
        (file) => {
          this.fileFailures.delete(sha256);
          if (!namedFiles(this.latest).has(sha256) && !namedFiles(this.ruleset).has(sha256)) return;
          this.files.set(sha256, file);
          this.overdue.delete(sha256);
          this.segmentFiles++;
          this.fileArrived(sha256);
        },
        (err: unknown) => {
          if (this.isClosed()) return;
          const attempt = this.fileFailures.get(sha256) ?? 0;
          this.fileFailures.set(sha256, attempt + 1);
          this.o.logger.warn('could not fetch a membership file', {
            file: sha256.slice(0, 12),
            error: String(err),
          });
          this.emit('error', err instanceof Error ? err : new SegmentFileError(String(err)));
          const base = Math.min(
            this.o.reconnectMs.max,
            this.o.reconnectMs.initial * 2 ** Math.min(attempt, 20),
          );
          const timer = setTimeout(
            () => {
              this.fileRetries.delete(sha256);
              if (namedFiles(this.latest).has(sha256) || namedFiles(this.ruleset).has(sha256)) {
                this.fetchFile(sha256);
              }
            },
            base * (0.5 + Math.random() / 2),
          );
          timer.unref();
          this.fileRetries.set(sha256, timer);
        },
      )
      .finally(() => {
        this.fetching.delete(sha256);
      });
  }

  private async downloadFile(sha256: string): Promise<BigSegment> {
    const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/segment-files/${sha256}`, {
      headers: this.headers(),
      signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.o.requestTimeoutMs)]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) {
        throw new AuthError(`the server refused the SDK key (${res.status})`);
      }
      throw new SegmentFileError(`membership file ${sha256.slice(0, 12)} answered ${res.status}`);
    }
    if (Number(res.headers.get('content-length') ?? 0) > MAX_SEGMENT_FILE_BYTES) {
      await res.body?.cancel();
      throw new SegmentFileError(`membership file ${sha256.slice(0, 12)} is too large`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_SEGMENT_FILE_BYTES) {
      throw new SegmentFileError(`membership file ${sha256.slice(0, 12)} is too large`);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new SegmentFileError(`membership file ${sha256.slice(0, 12)} does not match its hash`);
    }
    return parseBigSegment(bytes);
  }

  /** A file arrived: the waiting ruleset may go into use, or the one in use gets it. */
  private fileArrived(sha256: string): void {
    const served = this.ruleset;
    if (served !== undefined) this.attachArrived(served, sha256);
    if (this.latest !== served) this.publish();
  }

  /** Attaches an arrived file to the segments in use that were served without it. */
  private attachArrived(served: Ruleset, sha256: string): void {
    const segments = Object.entries(served.segments)
      .filter(([, s]) => s.memberFile === sha256)
      .map(([key]) => key);
    for (const key of segments) {
      const file = this.files.get(sha256);
      const segment = own(served.segments, key);
      if (file !== undefined && segment !== undefined) attachMemberFile(segment, file);
    }
    if (segments.length > 0) this.emit('change', { version: served.version, flags: [], segments });
  }

  private accept(input: unknown, source: string): boolean {
    const result = validateRuleset(input);
    if (!result.ok) {
      // Keep the last good ruleset; a bad one must never replace it.
      this.o.logger.error('ignored an invalid ruleset', {
        source,
        issues: result.issues.slice(0, 5),
      });
      this.emit('error', new Error(`invalid ruleset from ${source}`));
      return false;
    }
    const digest = RulesetDigest.of(result.value, sha256);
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
    this.install(result.value, 'diff');
    return true;
  }

  /**
   * Throws away what the stream and the ETag say we have, so the next
   * connection or poll fetches the whole ruleset. The last good ruleset stays
   * in use until a verified one replaces it.
   */
  private resync(reason: string, meta: Record<string, unknown> = {}): void {
    this.resyncs++;
    this.checksumFailures++;
    this.lastEventId = undefined;
    this.etag = undefined;
    this.o.logger.error(`${reason}; fetching the whole ruleset again`, meta);
    this.emit('error', new ChecksumError(reason));
    this.streamAbort?.abort();
  }

  /** Applies a patch; false when it forced a resync, so its id must not be resumed from. */
  private patch(data: unknown, version: number): boolean {
    const current = this.latest;
    const digest = this.digest;
    const msg = data as {
      kind?: unknown;
      key?: unknown;
      value?: unknown;
      checksum?: unknown;
      traceparent?: unknown;
    };
    if (current === undefined || digest === undefined || typeof msg.key !== 'string') return true;
    if (msg.kind !== 'flag' && msg.kind !== 'segment') return true;
    const key = msg.key;
    let value: Flag | Segment | null = null;
    if (msg.value !== null) {
      const v = msg.kind === 'flag' ? validateFlag(msg.value) : validateSegment(msg.value);
      if (!v.ok) {
        // Skipping it would leave us out of step with the server for good.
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
    const traceparent =
      typeof msg.traceparent === 'string' && TRACEPARENT.test(msg.traceparent)
        ? msg.traceparent
        : undefined;
    this.install(next, {
      flags: msg.kind === 'flag' ? [key] : [],
      segments: msg.kind === 'segment' ? [key] : [],
      ...(traceparent === undefined ? {} : { traceparent }),
    });
    return true;
  }

  private onMessage(m: SseMessage): void {
    let data: unknown;
    try {
      data = JSON.parse(m.data);
    } catch {
      this.o.logger.warn('ignored a malformed stream event', { event: m.event });
      return;
    }
    if (m.event === 'put') {
      if (this.accept(data, 'stream') && m.id !== undefined) this.lastEventId = m.id;
    } else if (m.event === 'patch') {
      const version = Number(m.id);
      if (Number.isSafeInteger(version)) {
        if (this.patch(data, version) && m.id !== undefined) this.lastEventId = m.id;
      }
    }
  }

  private async streamLoop(): Promise<void> {
    let attempt = 0;
    while (!this.lifetime.signal.aborted) {
      const controller = new AbortController();
      this.streamAbort = controller;
      let received = false;
      try {
        const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/stream`, {
          headers: this.headers({
            accept: 'text/event-stream',
            ...(this.lastEventId === undefined ? {} : { 'last-event-id': this.lastEventId }),
          }),
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403) {
          throw new AuthError(`the server refused the SDK key (${res.status})`);
        }
        if (!res.ok || res.body === null) throw new Error(`stream answered ${res.status}`);
        this.learnProtection(res);
        this.streamConnected = true;
        this.stopPolling();
        const parser = new SseParser();
        const decoder = new TextDecoder();
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        let idle = setTimeout(() => {
          controller.abort();
        }, this.o.streamIdleTimeoutMs);
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            clearTimeout(idle);
            idle = setTimeout(() => {
              controller.abort();
            }, this.o.streamIdleTimeoutMs);
            for (const m of parser.feed(decoder.decode(value, { stream: true }))) {
              // A resync aborts this connection; nothing after it may be applied.
              if (controller.signal.aborted) break;
              received = true;
              this.onMessage(m);
            }
            this.refreshStatus();
          }
        } finally {
          clearTimeout(idle);
        }
      } catch (err) {
        if (this.isClosed()) break;
        if (err instanceof AuthError) {
          this.o.logger.error(err.message);
          this.emit('error', err);
          this.streamConnected = false;
          this.refreshStatus();
          return;
        }
        if (!controller.signal.aborted) {
          this.o.logger.warn('stream disconnected', { error: String(err) });
        }
      }
      this.streamConnected = false;
      this.refreshStatus();
      // While the stream is down, fall back to polling so changes still arrive.
      this.schedulePoll(this.latest === undefined ? 0 : this.o.pollIntervalMs);
      // A connection that ended in a checksum failure doesn't reset the backoff,
      // so a server that keeps sending bad data isn't hammered.
      if (received && this.checksumFailures === 0) attempt = 0;
      const base = Math.min(this.o.reconnectMs.max, this.o.reconnectMs.initial * 2 ** attempt);
      attempt = Math.min(attempt + 1, 20);
      await sleep(base * (0.5 + Math.random() / 2), this.lifetime.signal);
    }
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private schedulePoll(delay: number): void {
    if (this.lifetime.signal.aborted || this.pollTimer !== null || this.streamConnected) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll().finally(() => {
        if (!this.streamConnected) this.schedulePoll(this.o.pollIntervalMs);
      });
    }, delay);
    this.pollTimer.unref();
  }

  /**
   * One ETag-conditional fetch of the ruleset. Does nothing offline. With a
   * ruleset in use it asks only for what changed since its version; a delta
   * that does not apply (or a server that cannot give one) costs one more
   * request for the whole ruleset.
   */
  async poll(): Promise<void> {
    if (this.offline) return;
    try {
      let result = await this.fetchRuleset(true);
      if (result === 'fallback' && !this.lifetime.signal.aborted) {
        result = await this.fetchRuleset(false);
      }
      this.pollOk = result === true;
    } catch (err) {
      this.pollOk = false;
      if (!this.lifetime.signal.aborted) this.o.logger.warn('poll failed', { error: String(err) });
    }
    this.refreshStatus();
  }

  /** True when the ruleset in use is current; 'fallback' when a delta was refused. */
  private async fetchRuleset(useDelta: boolean): Promise<boolean | 'fallback'> {
    const current = this.latest;
    const since = useDelta && current !== undefined ? current.version : undefined;
    const query = since === undefined ? '' : `?since=${since}`;
    const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/ruleset${query}`, {
      headers: this.headers(this.etag === undefined ? {} : { 'if-none-match': this.etag }),
      signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.o.requestTimeoutMs)]),
    });
    if (res.ok || res.status === 304) this.learnProtection(res);
    if (res.status === 304) return true;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        this.emit('error', new AuthError(`the server refused the SDK key (${res.status})`));
      }
      return false;
    }
    const etag = res.headers.get('etag') ?? undefined;
    const body: unknown = await res.json();
    if (res.headers.get(RULESET_HEADER) === 'delta') {
      // The stream replaced the ruleset while this request was out: the
      // delta starts from a version no longer in use, and the next poll asks again.
      if (current !== this.latest) return false;
      if (!this.applyDelta(body, current)) return 'fallback';
      this.etag = etag;
      return true;
    }
    const ok = this.accept(body, 'poll');
    if (ok) this.etag = etag;
    return ok;
  }

  /** Applies a polled delta; false (after a resync) when it does not fit the ruleset in use. */
  private applyDelta(body: unknown, current: Ruleset | undefined): boolean {
    const digest = this.digest;
    if (current === undefined || digest === undefined) {
      this.resync('a delta arrived for a request that asked for the whole ruleset');
      return false;
    }
    const result = applyRulesetDelta(current, digest, body, {
      flag: validateFlag,
      segment: validateSegment,
    });
    if (!result.ok) {
      this.resync(result.reason, result.meta);
      return false;
    }
    result.commit();
    this.checksumFailures = 0;
    this.deltas++;
    this.install(result.ruleset, { flags: result.flags, segments: result.segments });
    return true;
  }

  private recordExposure(flag: string, variant: string): void {
    if (!this.o.sendExposures || this.offline || this.state === 'closed') return;
    const key = `${flag}\u0000${variant}`;
    const n = this.exposures.get(key);
    if (n !== undefined) this.exposures.set(key, n + 1);
    else if (this.exposures.size < this.o.maxExposureKeys) this.exposures.set(key, 1);
    else this.droppedExposures++;
  }

  private recordFirstExposure(flag: string, variant: string, contextKey: string | undefined): void {
    if (!this.o.sendExposures || this.offline || this.state === 'closed') return;
    const key = `${flag}\u0000${contextKey}`;
    if (this.seen.has(key) || !validContextKey(contextKey)) return;
    if (this.pendingEvents() >= this.o.maxEvents) {
      this.droppedEvents++;
      return;
    }
    // Forgetting the oldest only means a context may be reported twice; the server keeps the first.
    if (this.seen.size >= this.o.maxSeenContexts) {
      const oldest = this.seen.values().next();
      if (oldest.done !== true) this.seen.delete(oldest.value);
    }
    this.seen.add(key);
    this.firstExposures.set(key, { flag, variant, key: contextKey, at: Date.now() });
  }

  /**
   * Sends pending exposure counts, first exposures and conversions, and what
   * is new in the context catalog, now. Normally runs on a timer and at close.
   */
  flush(): Promise<void> {
    if (this.flushing === null) {
      this.flushing = this.doFlush()
        .then(() => this.sendCatalog())
        .finally(() => {
          this.flushing = null;
        });
      return this.flushing;
    }
    // A flush already running (the timer's, say) took only what was pending
    // when it started, so this caller gets one more flush after it, shared
    // with every other caller that arrives meanwhile.
    this.flushFollowUp ??= this.flushing
      .catch(() => undefined)
      .then(() => {
        this.flushFollowUp = null;
        return this.flush();
      });
    return this.flushFollowUp;
  }

  /**
   * Sends the kinds and attributes evaluated since the last report the
   * server took. A report that fails stays pending and goes with the next
   * flush; a server without the endpoint (404) turns reporting off.
   */
  private async sendCatalog(): Promise<void> {
    const catalog = this.catalog;
    if (catalog === undefined || Date.now() < this.catalogRetryAt) return;
    if (Date.now() - this.catalogResentAt >= CATALOG_RESEND_MS) {
      catalog.resend();
      this.catalogResentAt = Date.now();
    }
    const pending = catalog.report();
    if (pending === undefined) return;
    try {
      const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/contexts`, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(pending.report),
        signal: AbortSignal.timeout(this.o.requestTimeoutMs),
      });
      await res.body?.cancel();
      if (res.status === 404) {
        this.catalog = undefined;
        this.o.logger.warn('the server takes no context catalog; not reporting it');
        return;
      }
      if (res.status === 429 || res.status >= 500) {
        const header = Number(res.headers.get('retry-after'));
        if (Number.isFinite(header) && header > 0) this.catalogRetryAt = Date.now() + header * 1000;
        throw new Error(`context catalog answered ${res.status}`);
      }
      // Any other refusal would refuse the same report again.
      if (!res.ok) {
        this.o.logger.warn('server refused the context catalog', { status: res.status });
      }
      pending.sent();
    } catch (err) {
      this.o.logger.warn('could not send the context catalog; keeping it', {
        error: String(err),
      });
    }
  }

  private async doFlush(): Promise<void> {
    if (this.exposures.size === 0 && this.pendingEvents() === 0) return;
    if (Date.now() < this.exposureRetryAt) return;
    const at = this.exposureWindow;
    const counts: CountEvent[] = [...this.exposures].map(([k, count]) => {
      const [flag = '', variant = ''] = k.split('\u0000');
      return { flag, variant, count, at };
    });
    const batch: EventBatch = {
      events: counts,
      exposures: [...this.firstExposures.values()],
      conversions: this.conversions,
    };
    this.exposures = new Map();
    this.firstExposures = new Map();
    this.conversions = [];
    this.exposureWindow = Date.now();
    const requests = packEvents(batch);
    for (let i = 0; i < requests.length; i++) {
      let retryAfterMs: number | undefined;
      try {
        const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/events`, {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json' }),
          body: JSON.stringify(requests[i]),
          signal: AbortSignal.timeout(this.o.requestTimeoutMs),
        });
        if (res.status === 429 || res.status >= 500) {
          const header = Number(res.headers.get('retry-after'));
          retryAfterMs = Number.isFinite(header) && header > 0 ? header * 1000 : undefined;
          throw new Error(`events answered ${res.status}`);
        }
        // 4xx other than 429 means the batch itself is wrong; retrying won't help.
        if (!res.ok) this.o.logger.warn('server refused exposure events', { status: res.status });
        this.exposureFailures = 0;
      } catch (err) {
        this.exposureFailures++;
        const backoff = Math.min(60_000, 1000 * 2 ** this.exposureFailures);
        this.exposureRetryAt = Date.now() + (retryAfterMs ?? backoff);
        this.o.logger.warn('could not send events; keeping them', { error: String(err) });
        for (const r of requests.slice(i)) this.putBack(r);
        this.exposureWindow = Math.min(this.exposureWindow, at);
        return;
      }
    }
  }

  private scheduleHeartbeat(delayMs: number): void {
    if (this.isClosed()) return;
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      void this.heartbeat();
    }, delayMs);
    this.heartbeatTimer.unref();
  }

  /**
   * Tells the server this instance is alive and what it runs, then schedules
   * the next beat at the interval the server answers with. A failed beat is
   * not retried early: the next one says the same, only later.
   */
  private async heartbeat(): Promise<void> {
    let interval = this.o.heartbeatMs;
    try {
      const res = await this.o.fetch(`${this.o.baseUrl}/sdk/v1/heartbeat`, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          instances: [
            {
              id: this.instanceId,
              sdk: 'node',
              version: SDK_VERSION,
              runtime: `node ${process.versions.node}`,
              connection: this.streamConnected ? 'stream' : 'poll',
              rulesetVersion: this.ruleset?.version ?? null,
              startedAt: this.startedAt,
            },
          ],
        }),
        signal: AbortSignal.any([
          this.lifetime.signal,
          AbortSignal.timeout(this.o.requestTimeoutMs),
        ]),
      });
      if (!res.ok) throw new Error(`heartbeat answered ${res.status}`);
      const body = (await res.json()) as { intervalSeconds?: unknown };
      if (typeof body.intervalSeconds === 'number' && Number.isFinite(body.intervalSeconds)) {
        interval = Math.min(
          HEARTBEAT_BOUNDS_MS.max,
          Math.max(HEARTBEAT_BOUNDS_MS.min, body.intervalSeconds * 1000),
        );
      }
      this.heartbeats++;
      this.heartbeatFailures = 0;
    } catch (err) {
      if (this.isClosed()) return;
      // Once per outage: the stream or poll already reports a server that is down.
      if (this.heartbeatFailures++ === 0) {
        this.o.logger.warn('could not send heartbeat', { error: String(err) });
      }
    }
    this.scheduleHeartbeat(interval);
  }

  /** Returns unsent events to the buffers, within their bounds. */
  private putBack(r: Partial<EventBatch>): void {
    for (const e of r.events ?? []) {
      const key = `${e.flag}\u0000${e.variant}`;
      const n = this.exposures.get(key);
      if (n !== undefined) this.exposures.set(key, n + e.count);
      else if (this.exposures.size < this.o.maxExposureKeys) this.exposures.set(key, e.count);
      else this.droppedExposures += e.count;
    }
    for (const e of r.exposures ?? []) {
      const key = `${e.flag}\u0000${e.key}`;
      const pending = this.firstExposures.get(key);
      if (pending !== undefined) {
        if (e.at < pending.at) this.firstExposures.set(key, e);
      } else if (this.pendingEvents() < this.o.maxEvents) this.firstExposures.set(key, e);
      else this.droppedEvents++;
    }
    for (const c of r.conversions ?? []) {
      if (this.pendingEvents() < this.o.maxEvents) this.conversions.push(c);
      else this.droppedEvents++;
    }
  }
}

interface CountEvent {
  flag: string;
  variant: string;
  count: number;
  at: number;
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

export interface EventBatch {
  events: CountEvent[];
  exposures: FirstExposure[];
  conversions: Conversion[];
}

/** The server's limits on one events request: 1,000 items and a 256 KiB body. */
const MAX_ITEMS = 1000;
const MAX_BYTES = 200_000;

/**
 * Splits pending events into request bodies the server accepts: at most
 * 1,000 items in all, and well under its body limit even when every context
 * key is long. Empty lists are left out.
 */
export function packEvents(batch: EventBatch): Partial<EventBatch>[] {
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
    if (items >= MAX_ITEMS || bytes + size > MAX_BYTES) finish();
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

/** Checks an overrides map: flag keys as the server allows them, JSON values. */
function checkOverrides(input: unknown, source: string): Record<string, JsonValue> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError(`${source} must map flag keys to values`);
  }
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!keySchema.safeParse(key).success) {
      throw new TypeError(`${source}: ${JSON.stringify(key)} is not a valid flag key`);
    }
    if (value === undefined || !isJson(value)) {
      throw new TypeError(`${source}: the value for ${key} is not JSON`);
    }
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function isJson(v: unknown, depth = 0): v is JsonValue {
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

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    throw new LocalFileError(`could not read ${file}: ${(err as Error).message}`);
  }
}

/** A saved ruleset: JSON as `GET /sdk/v1/ruleset` answers. Checked by `accept`. */
function readRulesetFile(file: string): unknown {
  const text = readText(file);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new LocalFileError(`${file} is not JSON: ${(err as Error).message}`);
  }
  const checked = validateRuleset(raw);
  if (!checked.ok) {
    const first = checked.issues[0];
    throw new LocalFileError(
      `${file} is not a valid ruleset${first === undefined ? '' : `: ${JSON.stringify(first)}`}`,
    );
  }
  return raw;
}

/** JSON for .json files, the YAML subset @flagship/core reads for anything else. */
function readOverridesFile(file: string): Record<string, JsonValue> {
  const text = readText(file);
  let raw: unknown;
  try {
    raw = file.endsWith('.json') ? JSON.parse(text) : parseYaml(text).value;
  } catch (err) {
    throw new LocalFileError(`${file}: ${(err as Error).message}`);
  }
  if (raw === null) return {};
  try {
    return checkOverrides(raw, file);
  } catch (err) {
    throw new LocalFileError((err as Error).message);
  }
}

/** The server takes context keys of 1 to 1,024 characters. */
function validContextKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= 1024;
}

function validValue(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= 1e15;
}

export type { Context, ContextValue };
