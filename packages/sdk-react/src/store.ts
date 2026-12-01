import type { Bootstrap, Context, Detail, Evaluated, Listener, Value } from '@flagship/browser';

/**
 * What the hooks need from a client. @flagship/browser's BrowserClient has
 * all of it; tests and stories can pass anything shaped the same.
 */
export interface FlagSource {
  /** The value served for `key`, recording nothing. */
  peek<T extends Value>(key: string, fallback: T, check?: (v: Value) => boolean): Detail<T>;
  /** Records that the value served for `key` was shown. */
  expose(key: string): void;
  /** Calls `listener` with the keys whose values changed; returns an unsubscribe. */
  on(listener: Listener): () => void;
  /** Every value, for debugging panels. */
  all(): Record<string, Value>;
  /** Records a conversion for the current user. */
  track(event: string, value?: number): boolean;
  /** Switches to another user and loads their values. */
  identify(context: Context): Promise<void>;
}

export type Kind = 'boolean' | 'string' | 'number' | 'json';

const CHECKS: Record<Kind, (v: Value) => boolean> = {
  boolean: (v) => typeof v === 'boolean',
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number',
  json: () => true,
};

/** A flag's detail with a null value on error; the hooks put the caller's fallback in. */
export type Entry = Detail<Value>;

type Side = 'live' | 'server';

/**
 * Snapshots for useSyncExternalStore. Each one is cached and keeps its
 * identity until its own flag changes to a different value, so a component
 * re-renders only for the flags it reads. "server" snapshots come from the
 * bootstrap values the page was rendered with and are what React hydrates
 * with; "live" ones come from the client. A live snapshot equal to the
 * server one is the same object, so hydration causes no second render.
 */
export class FlagStore {
  private readonly cache = { live: new Map<string, unknown>(), server: new Map<string, unknown>() };
  /** Live snapshots that may be out of date: recomputed, and kept if equal. */
  private readonly dirty = new Set<string>();
  /** Subscribers by flag key; ALL for every change. */
  private readonly subscribers = new Map<string, Set<() => void>>();

  constructor(
    readonly client: FlagSource | undefined,
    private readonly bootstrap: Bootstrap | undefined,
  ) {}

  /**
   * Starts following the client. Anything cached so far may have changed
   * unseen, so every subscriber is told to look again; equal values keep
   * their snapshots and cause no render.
   */
  attach(): () => void {
    const client = this.client;
    if (client === undefined) return () => undefined;
    const off = client.on((keys) => {
      this.changed(keys);
    });
    for (const k of this.cache.live.keys()) this.dirty.add(k);
    this.notify(null);
    return off;
  }

  subscribe(keys: readonly string[] | null, callback: () => void): () => void {
    const names = keys ?? [ALL];
    for (const k of names) {
      let set = this.subscribers.get(k);
      if (set === undefined) this.subscribers.set(k, (set = new Set()));
      set.add(callback);
    }
    return () => {
      for (const k of names) this.subscribers.get(k)?.delete(callback);
    };
  }

  entry(side: Side, key: string, kind: Kind): Entry {
    return this.cached(side, `${kind}\u0000${key}`, () => this.read(side, key, kind));
  }

  /**
   * Just the value, or MISSING on error: a component that shows only the
   * value does not re-render when the reason or variant alone changes.
   */
  value(side: Side, key: string, kind: Kind): Value | typeof MISSING {
    return this.cached(side, `${kind}:value\u0000${key}`, () => {
      const e = this.read(side, key, kind);
      return e.errorCode === undefined ? e.value : MISSING;
    });
  }

  /** Values of `keys` that evaluated without error, or of every flag when `keys` is null. */
  values(side: Side, keys: readonly string[] | null): Readonly<Record<string, Value>> {
    const id = keys === null ? ALL : `list\u0000${keys.join('\u0000')}`;
    return this.cached(side, id, () => {
      if (keys === null) return side === 'live' && this.client ? this.client.all() : this.bootAll();
      const out: Record<string, Value> = {};
      for (const k of keys) {
        const e = this.read(side, k, 'json');
        if (e.errorCode === undefined) define(out, k, e.value);
      }
      return out;
    });
  }

  private cached<T>(side: Side, id: string, compute: () => T): T {
    if (side === 'live' && this.client === undefined) side = 'server';
    const map = this.cache[side];
    const old = map.get(id) as T | undefined;
    if (old !== undefined && (side === 'server' || !this.dirty.has(id))) return old;
    const fresh = compute();
    // Same value as before, or as the server rendered: keep that object.
    const previous = old ?? (side === 'live' ? (this.cache.server.get(id) as T | undefined) : old);
    const result = previous !== undefined && equal(previous, fresh) ? previous : fresh;
    map.set(id, result);
    this.dirty.delete(id);
    return result;
  }

  private read(side: Side, key: string, kind: Kind): Entry {
    const check = CHECKS[kind];
    if (side === 'live' && this.client !== undefined) {
      return this.client.peek<Value>(key, null, check);
    }
    if (this.bootstrap === undefined) {
      return { value: null, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY' };
    }
    const flags = this.bootstrap.flags;
    return fromEvaluated(Object.hasOwn(flags, key) ? flags[key] : undefined, check);
  }

  private bootAll(): Record<string, Value> {
    const out: Record<string, Value> = {};
    for (const [k, e] of Object.entries(this.bootstrap?.flags ?? {})) {
      if (e.value !== undefined && e.reason !== 'ERROR') define(out, k, e.value);
    }
    return out;
  }

  private changed(keys: readonly string[]): void {
    const changed = new Set(keys);
    for (const id of this.cache.live.keys()) {
      if (id === ALL) this.dirty.add(id);
      else if (id.startsWith('list\u0000')) {
        if (id.split('\u0000').some((k, i) => i > 0 && changed.has(k))) this.dirty.add(id);
      } else if (changed.has(id.slice(id.indexOf('\u0000') + 1))) this.dirty.add(id);
    }
    this.notify(changed);
  }

  /** Calls the subscribers of `keys` (every subscriber when null), each once. */
  private notify(keys: ReadonlySet<string> | null): void {
    const calls = new Set<() => void>();
    for (const [k, set] of this.subscribers) {
      if (keys === null || k === ALL || keys.has(k)) for (const cb of set) calls.add(cb);
    }
    for (const cb of calls) cb();
  }
}

const ALL = '\u0000all';

/** The value snapshot of a flag that is missing, failed or of another type. */
export const MISSING: unique symbol = Symbol('missing');

function fromEvaluated(e: Evaluated | undefined, check: (v: Value) => boolean): Entry {
  if (e === undefined) return { value: null, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' };
  if (e.reason === 'ERROR' || e.value === undefined) {
    return { value: null, reason: 'ERROR', errorCode: e.errorCode ?? 'GENERAL' };
  }
  if (!check(e.value)) return { value: null, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' };
  const d: Entry = { value: e.value, reason: e.reason };
  if (e.variant !== undefined) d.variant = e.variant;
  return d;
}

function define(out: Record<string, Value>, key: string, value: Value): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Deep equality of JSON-like values, ignoring key order. */
export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k)) return false;
    if (!equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}
