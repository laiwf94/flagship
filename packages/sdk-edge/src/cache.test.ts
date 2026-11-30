import { describe, expect, it } from 'vitest';
import { kvCache, memoryCache, webCache, type KeyValueStore, type WebCache } from './cache.js';

describe('memoryCache', () => {
  it('forgets entries after their TTL', async () => {
    let t = 0;
    const cache = memoryCache(() => t);
    await cache.set('k', 'v', 10);
    expect(await cache.get('k')).toBe('v');
    t = 9_999;
    expect(await cache.get('k')).toBe('v');
    t = 10_000;
    expect(await cache.get('k')).toBeUndefined();
    expect(await cache.get('other')).toBeUndefined();
  });
});

describe('webCache', () => {
  it('stores responses under a private URL with a max-age', async () => {
    const stored = new Map<string, Response>();
    const store: WebCache = {
      match: (req) => Promise.resolve(stored.get(req.url)?.clone()),
      put: (req, res) => {
        stored.set(req.url, res);
        return Promise.resolve();
      },
    };
    const cache = webCache(store);
    expect(await cache.get('flagship:ruleset:abc')).toBeUndefined();
    await cache.set('flagship:ruleset:abc', '{"a":1}', 0.5);
    const [url, res] = [...stored][0] ?? [];
    expect(url).toBe('https://flagship-cache.invalid/flagship%3Aruleset%3Aabc');
    expect(res?.headers.get('cache-control')).toBe('max-age=1');
    expect(await cache.get('flagship:ruleset:abc')).toBe('{"a":1}');
    await webCache(store, 'https://cache.example').set('k', 'v', 3600);
    expect([...stored.keys()]).toContain('https://cache.example/k');
  });
});

describe('kvCache', () => {
  it('passes values through with an expiration of at least 60 seconds', async () => {
    const puts: unknown[] = [];
    const store: KeyValueStore = {
      get: (key) => Promise.resolve(key === 'k' ? 'v' : null),
      put: (key, value, options) => {
        puts.push([key, value, options]);
        return Promise.resolve();
      },
    };
    const cache = kvCache(store);
    expect(await cache.get('k')).toBe('v');
    expect(await cache.get('x')).toBeNull();
    await cache.set('k', 'v', 5);
    await cache.set('k', 'v', 86_400.7);
    expect(puts).toEqual([
      ['k', 'v', { expirationTtl: 60 }],
      ['k', 'v', { expirationTtl: 86_400 }],
    ]);
  });
});
