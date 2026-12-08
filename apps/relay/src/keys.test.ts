import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  KeyCache,
  keyId,
  upstreamLookup,
  UpstreamError,
  type KeyCacheOptions,
  type KeyDetails,
  type KeyLookup,
  type Rejected,
} from './keys.js';

const key = (n: number, kind: 's' | 'c' = 's') => `fs${kind}_${String(n).padStart(43, 'k')}`;
const details: KeyDetails = {
  kind: 'server',
  project: 'shop',
  environment: 'production',
  environmentProtected: true,
};

function cache(lookup: KeyLookup, extra: Partial<KeyCacheOptions> = {}) {
  let clock = 1_000;
  const c = new KeyCache({
    lookup,
    ttlMs: 30_000,
    negativeTtlMs: 5_000,
    maxEntries: 100,
    now: () => clock,
    ...extra,
  });
  return { c, advance: (ms: number) => (clock += ms) };
}

describe('KeyCache', () => {
  it('asks the upstream once for any number of concurrent requests with one key', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c } = cache(async () => {
      calls++;
      await gate;
      return details;
    });
    const all = Promise.all(Array.from({ length: 10_000 }, () => c.get(key(1))));
    release();
    const infos = await all;
    expect(calls).toBe(1);
    expect(new Set(infos).size).toBe(1);
    expect(infos[0]).toEqual({
      ...details,
      keyId: keyId(key(1)),
      environmentId: 'shop/production',
    });
    expect(c.stats).toMatchObject({ lookups: 1, hits: 0 });
    await c.get(key(1));
    expect(c.stats.hits).toBe(1);
  });

  it('never sends something that is not a key upstream', async () => {
    const lookup = vi.fn<KeyLookup>();
    const { c } = cache(lookup);
    for (const raw of ['', 'fss_short', `fsx_${'a'.repeat(43)}`, `${key(1)} `, `${key(1)}a`]) {
      expect(await c.get(raw)).toBeUndefined();
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('remembers a refused key for the negative TTL only', async () => {
    let answer: KeyDetails | Rejected = { rejected: true };
    const lookup = vi.fn<KeyLookup>(async () => answer);
    const { c, advance } = cache(lookup);
    expect(await c.get(key(2))).toBeUndefined();
    expect(await c.get(key(2))).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);
    answer = details;
    advance(5_001);
    expect((await c.get(key(2)))?.environmentId).toBe('shop/production');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('serves a stale key while it is checked again in the background, and revokes it if refused', async () => {
    let answer: KeyDetails | Rejected = details;
    const lookup = vi.fn<KeyLookup>(async () => answer);
    const onRevoked = vi.fn();
    const { c, advance } = cache(lookup, { onRevoked });
    await c.get(key(3));
    advance(30_001);
    answer = { rejected: true };
    // Answered from the cache at once; the check runs behind it.
    expect((await c.get(key(3)))?.kind).toBe('server');
    await vi.waitFor(() => {
      expect(onRevoked).toHaveBeenCalledTimes(1);
    });
    expect(onRevoked.mock.calls[0]?.[1]).toBe(key(3));
    expect(await c.get(key(3))).toBeUndefined();
    expect(c.peek(keyId(key(3)))).toBeUndefined();
  });

  it('keeps serving accepted keys while the upstream is down, and refuses unknown ones with an error', async () => {
    let down = false;
    const lookup = vi.fn<KeyLookup>(async () => {
      if (down) throw new UpstreamError('connection refused');
      return details;
    });
    const { c, advance } = cache(lookup);
    await c.get(key(4));
    down = true;
    advance(30_001);
    await c.sweep([keyId(key(4))]);
    expect((await c.get(key(4)))?.kind).toBe('server');
    expect(c.stats.failures).toBe(1);
    await expect(c.get(key(5))).rejects.toBeInstanceOf(UpstreamError);
    // A failed first check is not remembered: the next request asks again.
    down = false;
    expect((await c.get(key(5)))?.kind).toBe('server');
  });

  it('wraps unexpected lookup failures as upstream errors', async () => {
    const { c } = cache(() => Promise.reject(new TypeError('boom')));
    await expect(c.get(key(6))).rejects.toThrow(UpstreamError);
  });

  it('checks the keys with open streams on every sweep', async () => {
    const lookup = vi.fn<KeyLookup>(async () => details);
    const inUse = new Set<string>();
    const { c } = cache(lookup, { inUse: (id) => inUse.has(id) });
    await c.get(key(7));
    await c.get(key(8));
    inUse.add(keyId(key(7)));
    lookup.mockClear();
    await c.sweep(['unknown']);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(key(7));
  });

  it('forgets the least recently used keys first, but never one with open streams', async () => {
    const inUse = new Set([keyId(key(10))]);
    const { c } = cache(async () => details, { maxEntries: 2, inUse: (id) => inUse.has(id) });
    await c.get(key(10));
    await c.get(key(11));
    await c.get(key(12));
    expect(c.size).toBe(2);
    expect(c.peek(keyId(key(10)))).toBeDefined();
    expect(c.peek(keyId(key(11)))).toBeUndefined();
    expect(c.peek(keyId(key(12)))).toBeDefined();
  });
});

describe('upstreamLookup', () => {
  async function upstream(handler: http.RequestListener) {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
      url,
      close: () =>
        new Promise<void>((r) =>
          server.close(() => {
            r();
          }),
        ),
    };
  }

  it('reads the environment a key belongs to, and refusals', async () => {
    const seen: string[] = [];
    const u = await upstream((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization}`);
      if (req.headers.authorization === `Bearer ${key(1)}`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ project: 'p', environment: 'e', keyKind: 'client', protected: false }),
        );
      } else if (req.headers.authorization === `Bearer ${key(2)}`) {
        res.writeHead(401).end('{}');
      } else if (req.headers.authorization === `Bearer ${key(3)}`) {
        res.writeHead(200).end(JSON.stringify({ project: 'p' }));
      } else {
        res.writeHead(500).end();
      }
    });
    try {
      const lookup = upstreamLookup(`${u.url}/`, 2000);
      expect(await lookup(key(1))).toEqual({
        kind: 'client',
        project: 'p',
        environment: 'e',
        environmentProtected: false,
      });
      expect(await lookup(key(2))).toEqual({ rejected: true });
      await expect(lookup(key(3))).rejects.toThrow('in a form this relay does not know');
      await expect(lookup(key(4))).rejects.toThrow('the upstream answered 500');
      expect(seen[0]).toBe(`/sdk/v1/environment Bearer ${key(1)}`);
    } finally {
      await u.close();
    }
    await expect(upstreamLookup(u.url, 500)(key(1))).rejects.toThrow(
      'could not reach the upstream',
    );
  });
});
