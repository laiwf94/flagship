/**
 * Somewhere to keep the last good ruleset between isolates, so a cold start
 * evaluates from a copy nearby instead of waiting on the flagship server.
 * Values are opaque strings the client writes and verifies on read; a cache
 * may lose them at any time. Errors thrown by a cache are caught and logged.
 */
export interface RulesetCache {
  get(key: string): Promise<string | null | undefined>;
  /** `ttlSeconds` is how long the copy is worth keeping; a cache may drop it sooner. */
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

/**
 * Keeps copies in this isolate's memory only: useful in tests, and to share
 * one copy between several clients. It does not survive a cold start.
 */
export function memoryCache(now: () => number = Date.now): RulesetCache {
  const entries = new Map<string, { value: string; until: number }>();
  return {
    get(key) {
      const e = entries.get(key);
      if (e === undefined) return Promise.resolve(undefined);
      if (e.until <= now()) {
        entries.delete(key);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(e.value);
    },
    set(key, value, ttlSeconds) {
      entries.set(key, { value, until: now() + ttlSeconds * 1000 });
      return Promise.resolve();
    },
  };
}

/** The part of the web Cache API (`caches.default`, `await caches.open(...)`) used here. */
export interface WebCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/**
 * Stores copies in a web Cache API cache, which Cloudflare Workers, Deno and
 * browsers' service workers provide. Entries are keyed by a URL that never
 * leaves the cache (`origin` + the key) and expire through Cache-Control.
 */
export function webCache(cache: WebCache, origin = 'https://flagship-cache.invalid'): RulesetCache {
  const request = (key: string) => new Request(`${origin}/${encodeURIComponent(key)}`);
  return {
    async get(key) {
      const res = await cache.match(request(key));
      return res === undefined ? undefined : await res.text();
    },
    async set(key, value, ttlSeconds) {
      const headers = {
        'content-type': 'application/json',
        'cache-control': `max-age=${Math.max(1, Math.floor(ttlSeconds))}`,
      };
      await cache.put(request(key), new Response(value, { headers }));
    },
  };
}

/** The part of a key-value namespace (Cloudflare KV and similar) used here. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/**
 * Stores copies in a key-value namespace shared by every location. KV
 * stores take a minimum TTL (60 s on Cloudflare), which this respects.
 */
export function kvCache(store: KeyValueStore): RulesetCache {
  return {
    get: (key) => store.get(key),
    set: (key, value, ttlSeconds) =>
      store.put(key, value, { expirationTtl: Math.max(60, Math.floor(ttlSeconds)) }),
  };
}
