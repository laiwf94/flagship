import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '@flagship/core/evaluator';
import { Ctx, FakeServer, KEY, flag, ruleset, split, until, urlOf } from '../test/fake.js';
import { memoryCache, type RulesetCache } from './cache.js';
import {
  AuthError,
  ChecksumError,
  EdgeClient,
  SDK_VERSION,
  edgeRuntime,
  heartbeatInterval,
  type EdgeOptions,
} from './client.js';

const BASE = 'https://flags.example.com';
const alice = { key: 'alice' };

let clients: EdgeClient[] = [];

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
});

function client(server: FakeServer, options: Partial<EdgeOptions> = {}): EdgeClient {
  const c = new EdgeClient({ sdkKey: KEY, baseUrl: BASE, fetch: server.fetch, ...options });
  clients.push(c);
  return c;
}

/** The latest ruleset request, leaving out heartbeats and events. */
function lastRulesetRequest(server: FakeServer) {
  return server.requests.filter((r) => r.path === '/sdk/v1/ruleset').at(-1);
}

/** A clock tests move by hand. */
function clock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('EdgeClient options', () => {
  it('takes only server keys and http(s) base URLs', () => {
    expect(() => new EdgeClient({ sdkKey: 'fsc_x', baseUrl: BASE })).toThrow(/server key/);
    expect(() => new EdgeClient({ sdkKey: KEY, baseUrl: 'flags.example.com' })).toThrow(/http/);
  });
});

describe('loading the ruleset', () => {
  it('fetches on the first scope and serves later scopes from memory', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server);
    expect(c.status).toBe('initializing');
    const flags = await c.scope();
    expect(flags.boolVariation('checkout', alice, false)).toBe(true);
    expect(flags.version).toBe(1);
    expect(flags.flagKeys()).toEqual(['checkout']);
    expect(c.status).toBe('ready');
    expect(c.checksum).toBe(server.ruleset.checksum);
    await c.scope();
    expect(server.count('/sdk/v1/ruleset')).toBe(1);
    expect(server.requests[0]?.headers.get('user-agent')).toBe('flagship-edge/0.1.0');
  });

  it('shares one request between scopes that start together', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server);
    server.hold();
    const pending = [c.scope(), c.scope(), c.scope()];
    await until(() => server.count('/sdk/v1/ruleset') === 1);
    server.release();
    const scopes = await Promise.all(pending);
    expect(scopes.map((s) => s.version)).toEqual([1, 1, 1]);
    expect(server.count('/sdk/v1/ruleset')).toBe(1);
  });

  it('serves a stale ruleset at once and refreshes it in the background', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { now: t.now, maxAgeMs: 1000 });
    await c.scope();
    t.advance(999);
    await c.scope();
    expect(server.count('/sdk/v1/ruleset')).toBe(1);

    t.advance(1);
    const ctx = new Ctx();
    server.ruleset = ruleset([flag('checkout', { enabled: false, version: 2 })], 2);
    server.hold();
    const flags = await c.scope(ctx);
    // The request did not wait for the refresh.
    expect(flags.boolVariation('checkout', alice, true)).toBe(true);
    expect(ctx.pending.length).toBe(1);
    server.release();
    await ctx.settle();
    expect(lastRulesetRequest(server)?.headers.get('if-none-match')).toBe('"1"');
    expect((await c.scope()).boolVariation('checkout', alice, true)).toBe(false);
  });

  it('keeps the ruleset when the server answers 304', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { now: t.now, maxAgeMs: 1000 });
    await c.scope();
    t.advance(1000);
    expect(await c.refresh()).toBe(true);
    expect(c.version).toBe(1);
    // The 304 counts as fresh.
    await c.scope();
    expect(server.count('/sdk/v1/ruleset')).toBe(2);
  });

  it('returns defaults while the server cannot be reached, then recovers', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    server.down = true;
    const c = client(server, { now: t.now, maxAgeMs: 0 });
    const flags = await c.scope();
    expect(flags.boolDetail('checkout', alice, false)).toEqual({
      value: false,
      reason: 'ERROR',
      errorCode: 'PROVIDER_NOT_READY',
    });
    expect(c.status).toBe('initializing');
    server.down = false;
    expect((await c.scope()).boolVariation('checkout', alice, false)).toBe(true);
    server.down = true;
    expect(await c.refresh()).toBe(false);
    expect(c.status).toBe('stale');
    const ctx = new Ctx();
    expect((await c.scope(ctx)).boolVariation('checkout', alice, false)).toBe(true);
    await ctx.settle();
    expect(c.status).toBe('stale');
    server.rulesetStatus.push(503);
    server.down = false;
    expect(await c.refresh()).toBe(false);
    expect(await c.refresh()).toBe(true);
    expect(c.status).toBe('ready');
  });

  it('gives up on a request after requestTimeoutMs', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    server.hold();
    const c = client(server, { requestTimeoutMs: 20 });
    const flags = await c.scope();
    expect(flags.version).toBeUndefined();
    server.release();
  });

  it('reports a refused key', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const errors: Error[] = [];
    const c = new EdgeClient({ sdkKey: 'fss_wrong', baseUrl: BASE, fetch: server.fetch });
    clients.push(c);
    c.on('error', (e) => errors.push(e));
    await c.scope();
    expect(errors[0]).toBeInstanceOf(AuthError);
  });

  it('refuses an invalid ruleset and one that does not match its checksum', async () => {
    const good = ruleset([flag('checkout')]);
    const server = new FakeServer({ ...good, flags: { checkout: { key: 'checkout' } } } as never);
    const errors: Error[] = [];
    const c = client(server, { maxAgeMs: 0 });
    c.on('error', (e) => errors.push(e));
    expect(await c.refresh()).toBe(false);
    expect(errors[0]?.message).toMatch(/invalid ruleset/);
    server.ruleset = { ...good, version: 2, checksum: 'f'.repeat(64) };
    expect(await c.refresh()).toBe(false);
    expect(errors[1]).toBeInstanceOf(ChecksumError);
    expect(c.resyncs).toBe(1);
    server.ruleset = good;
    expect(await c.refresh()).toBe(true);
  });

  it('emits change events naming what changed', async () => {
    const server = new FakeServer(ruleset([flag('a'), flag('b')]));
    const c = client(server, { maxAgeMs: 0 });
    const changes: unknown[] = [];
    const statuses: string[] = [];
    c.on('status', (s) => statuses.push(s));
    const off = c.on('change', (e) => changes.push(e));
    await c.refresh();
    server.ruleset = ruleset([flag('a', { enabled: false }), flag('c')], 2);
    await c.refresh();
    expect(changes).toEqual([{ version: 2, flags: ['a', 'b', 'c'], segments: [] }]);
    off();
    server.ruleset = ruleset([flag('a')], 3);
    await c.refresh();
    expect(changes).toHaveLength(1);
    expect(statuses).toEqual(['ready']);
  });

  it('survives a listener that throws', async () => {
    const server = new FakeServer(ruleset([flag('a')]));
    const logged: string[] = [];
    const c = client(server, {
      logger: { warn: () => undefined, error: (m) => logged.push(m) },
    });
    c.on('status', () => {
      throw new Error('boom');
    });
    expect((await c.scope()).version).toBe(1);
    expect(logged).toContain('a listener threw');
  });

  it('serves defaults once closed', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server);
    await c.close();
    await c.close();
    expect(c.status).toBe('closed');
    const flags = await c.scope();
    expect(flags.boolVariation('checkout', alice, false)).toBe(false);
    expect(await c.refresh()).toBe(false);
    expect(server.count('/sdk/v1/ruleset')).toBe(0);
  });
});

describe('deltas', () => {
  it('asks for only what changed once it has a ruleset', async () => {
    const server = new FakeServer(ruleset([flag('a'), flag('b')]));
    const c = client(server, { maxAgeMs: 0 });
    const changes: unknown[] = [];
    c.on('change', (e) => changes.push(e));
    await c.refresh();
    server.ruleset = ruleset([flag('a', { enabled: false }), flag('c')], 4);
    expect(await c.refresh()).toBe(true);
    expect(server.rulesetUrls).toEqual(['/sdk/v1/ruleset', '/sdk/v1/ruleset?since=1']);
    expect(c.deltas).toBe(1);
    expect(c.resyncs).toBe(0);
    expect(c.checksum).toBe(server.ruleset.checksum);
    expect(changes).toEqual([{ version: 4, flags: ['a', 'b', 'c'], segments: [] }]);
    const flags = await c.scope();
    expect(flags.version).toBe(4);
    expect(flags.flagKeys().sort()).toEqual(['a', 'c']);
    expect(flags.boolVariation('a', alice, true)).toBe(false);
    // Current now: the next refresh asks from 4 with its ETag and gets a 304.
    expect(await c.refresh()).toBe(true);
    expect(server.rulesetUrls.at(-1)).toBe('/sdk/v1/ruleset?since=4');
    expect(lastRulesetRequest(server)?.headers.get('if-none-match')).toBe('"4"');
    expect(c.deltas).toBe(1);
  });

  it('brings a cold isolate from an old cached copy up to date with a delta', async () => {
    const t = clock();
    const cache = memoryCache(t.now);
    const server = new FakeServer(ruleset([flag('checkout'), flag('banner')]));
    const first = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    const ctx = new Ctx();
    await first.scope(ctx);
    await ctx.settle();
    server.ruleset = ruleset([flag('checkout', { enabled: false }), flag('banner')], 2);
    t.advance(1000);
    const second = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    const later = new Ctx();
    expect((await second.scope(later)).version).toBe(1);
    await later.settle();
    expect(server.rulesetUrls.at(-1)).toBe('/sdk/v1/ruleset?since=1');
    expect(second.deltas).toBe(1);
    expect(second.version).toBe(2);
    // The delta's result was written back, so a third isolate starts at 2.
    const third = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    const flags = await third.scope();
    expect(flags.version).toBe(2);
    expect(third.checksum).toBe(server.ruleset.checksum);
    expect(flags.boolVariation('checkout', alice, true)).toBe(false);
  });

  it.each([
    ['a wrong checksum', (d: Record<string, unknown>) => ({ ...d, checksum: 'e'.repeat(64) })],
    ['another starting version', (d: Record<string, unknown>) => ({ ...d, from: 0 })],
    [
      'an invalid segment',
      (d: Record<string, unknown>) => ({ ...d, segments: { s: { key: 's' } } }),
    ],
    ['a body that is not JSON object', () => null],
  ])('falls back to the whole ruleset in the same refresh after %s', async (_name, mangle) => {
    const server = new FakeServer(ruleset([flag('a')]));
    const c = client(server, { maxAgeMs: 0 });
    const errors: Error[] = [];
    c.on('error', (e) => errors.push(e));
    await c.refresh();
    server.mangleDelta = mangle;
    server.ruleset = ruleset([flag('a', { enabled: false })], 2);
    expect(await c.refresh()).toBe(true);
    expect(server.rulesetUrls.slice(1)).toEqual(['/sdk/v1/ruleset?since=1', '/sdk/v1/ruleset']);
    expect(lastRulesetRequest(server)?.headers.get('if-none-match')).toBeNull();
    expect(c.resyncs).toBe(1);
    expect(c.deltas).toBe(0);
    expect(errors[0]).toBeInstanceOf(ChecksumError);
    expect(c.checksum).toBe(server.ruleset.checksum);
    expect(c.status).toBe('ready');
  });

  it('keeps the ruleset in use while the fallback fails too', async () => {
    const server = new FakeServer(ruleset([flag('a')]));
    let calls = 0;
    // The third request, the fallback after a bad delta, finds the network down.
    const c = client(server, {
      maxAgeMs: 0,
      fetch: (input, init) =>
        ++calls === 3 ? Promise.reject(new TypeError('down')) : server.fetch(input, init),
    });
    await c.refresh();
    server.mangleDelta = (d) => ({ ...d, checksum: 'e'.repeat(64) });
    server.ruleset = ruleset([flag('a', { enabled: false })], 2);
    expect(await c.refresh()).toBe(false);
    expect(c.version).toBe(1);
    expect(c.status).toBe('stale');
    expect(c.checksum).toBe(ruleset([flag('a')]).checksum);
    server.mangleDelta = undefined;
    expect(await c.refresh()).toBe(true);
    expect(c.version).toBe(2);
    expect(c.deltas).toBe(1);
    expect(c.status).toBe('ready');
  });

  it('works with a server that ignores since', async () => {
    const server = new FakeServer(ruleset([flag('a')]));
    server.deltas = false;
    const c = client(server, { maxAgeMs: 0 });
    await c.refresh();
    server.ruleset = ruleset([flag('a', { enabled: false })], 2);
    expect(await c.refresh()).toBe(true);
    expect(c.deltas).toBe(0);
    expect(c.resyncs).toBe(0);
    expect(c.version).toBe(2);
  });
});

describe('the cache', () => {
  it('lets a cold isolate start from the copy another one stored', async () => {
    const t = clock();
    const cache = memoryCache(t.now);
    const server = new FakeServer(ruleset([flag('checkout')]));
    const first = client(server, { cache, now: t.now });
    const ctx = new Ctx();
    await first.scope(ctx);
    await ctx.settle();
    expect(server.count('/sdk/v1/ruleset')).toBe(1);

    const second = client(server, { cache, now: t.now });
    const flags = await second.scope();
    expect(flags.boolVariation('checkout', alice, false)).toBe(true);
    expect(second.checksum).toBe(server.ruleset.checksum);
    expect(server.count('/sdk/v1/ruleset')).toBe(1);
  });

  it('refreshes a cached copy past maxAgeMs in the background, with its ETag', async () => {
    const t = clock();
    const cache = memoryCache(t.now);
    const server = new FakeServer(ruleset([flag('checkout')]));
    const first = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    const ctx = new Ctx();
    await first.scope(ctx);
    await ctx.settle();
    t.advance(1000);
    const second = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    const later = new Ctx();
    expect((await second.scope(later)).version).toBe(1);
    await later.settle();
    expect(server.count('/sdk/v1/ruleset')).toBe(2);
    expect(lastRulesetRequest(server)?.headers.get('if-none-match')).toBe('"1"');
    // The 304 rewrote the entry as fresh, so a third isolate makes no request.
    const third = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    await third.scope();
    expect(server.count('/sdk/v1/ruleset')).toBe(2);
  });

  it('ignores a copy that is unreadable or fails verification', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const stored = new Map<string, string>();
    const cache: RulesetCache = {
      get: (k) => Promise.resolve(stored.get(k)),
      set: (k, v) => {
        stored.set(k, v);
        return Promise.resolve();
      },
    };
    const seed = client(server, { cache });
    const ctx = new Ctx();
    await seed.scope(ctx);
    await ctx.settle();
    const [key, value] = [...stored][0] ?? ['', ''];
    expect(key).toMatch(/^flagship:ruleset:[0-9a-f]{32}$/);
    expect(value).not.toContain(KEY);

    const tampered = JSON.parse(value) as { ruleset: { version: number } };
    tampered.ruleset.version = 99;
    const entry = (r: unknown) => JSON.stringify({ ...tampered, ruleset: r });
    const bad = [
      'not json',
      'null',
      JSON.stringify({ format: 2 }),
      JSON.stringify({ ...tampered, etag: 5 }),
      // A valid shape whose checksum no longer matches.
      entry({ ...tampered.ruleset, flags: { x: flag('x') } }),
      entry({ nope: true }),
    ];
    for (const text of bad) {
      stored.set(key, text);
      const c = client(server, { cache });
      expect((await c.scope()).version).toBe(1);
    }
    expect(server.count('/sdk/v1/ruleset')).toBe(1 + bad.length);
  });

  it('carries on when the cache fails', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const warnings: string[] = [];
    const cache: RulesetCache = {
      get: () => Promise.reject(new Error('down')),
      set: () => Promise.reject(new Error('down')),
    };
    const c = client(server, {
      cache,
      logger: { warn: (m) => warnings.push(m), error: () => undefined },
    });
    const ctx = new Ctx();
    expect((await c.scope(ctx)).version).toBe(1);
    await ctx.settle();
    expect(warnings).toEqual(['could not read the cache', 'could not write the cache']);
  });

  it('keys copies by server and SDK key', async () => {
    const t = clock();
    const cache = memoryCache(t.now);
    const a = new FakeServer(ruleset([flag('only-a')]));
    const ctx = new Ctx();
    await client(a, { cache }).scope(ctx);
    await ctx.settle();
    const elsewhere = client(a, { cache, baseUrl: 'https://other.example.com' });
    await elsewhere.scope();
    expect(a.count('/sdk/v1/ruleset')).toBe(2);
  });
});

describe('request scopes', () => {
  it('evaluate against the ruleset current when they began', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { maxAgeMs: 0 });
    const flags = await c.scope();
    server.ruleset = ruleset([flag('checkout', { enabled: false })], 2);
    await c.refresh();
    expect(c.version).toBe(2);
    expect(flags.boolVariation('checkout', alice, false)).toBe(true);
    expect((await c.scope()).boolVariation('checkout', alice, true)).toBe(false);
  });

  it('check types and report errors with the fallback', async () => {
    const server = new FakeServer(
      ruleset([
        flag('bool'),
        flag('text', {
          type: 'string',
          variants: [
            { key: 'a', value: 'blue' },
            { key: 'b', value: 'green' },
          ],
          offVariant: 'a',
          fallthrough: { variant: 'b' },
        }),
        flag('count', {
          type: 'number',
          variants: [
            { key: 'a', value: 1 },
            { key: 'b', value: 2 },
          ],
          offVariant: 'a',
          rules: [
            {
              id: 'pro',
              clauses: [{ attribute: 'plan', operator: 'equals', values: ['pro'] }],
              serve: { variant: 'b' },
            },
          ],
          fallthrough: { variant: 'a' },
        }),
      ]),
    );
    const flags = await client(server).scope();
    expect(flags.stringVariation('text', alice, 'x')).toBe('green');
    expect(flags.numberVariation('count', alice, 0)).toBe(1);
    expect(flags.numberDetail('count', { key: 'bob', plan: 'pro' }, 0)).toEqual({
      value: 2,
      variant: 'b',
      reason: 'TARGETING_MATCH',
      ruleId: 'pro',
    });
    expect(flags.jsonVariation('text', alice, null)).toBe('green');
    expect(flags.boolDetail('text', alice, false)).toEqual({
      value: false,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH',
    });
    expect(flags.stringDetail('missing', alice, 'x')).toEqual({
      value: 'x',
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND',
    });
    expect(flags.boolDetail('bool', { key: '' }, false).errorCode).toBe('INVALID_CONTEXT');
  });

  it('send exposure counts, first exposures and conversions when the request ends', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout'), split('experiment')]));
    const c = client(server, { now: t.now });
    const ctx = new Ctx();
    await c.run(ctx, (flags) => {
      flags.boolVariation('checkout', alice, false);
      flags.boolVariation('checkout', { key: 'bob' }, false);
      flags.boolVariation('experiment', alice, false);
      flags.boolVariation('experiment', alice, false);
      expect(flags.track('purchase', alice, 25)).toBe(true);
      expect(flags.track('signup', alice)).toBe(true);
      // Sent nothing yet: events wait for the end of the request.
      expect(server.events).toHaveLength(0);
    });
    await ctx.settle();
    expect(server.events).toHaveLength(1);
    const body = server.events[0] as {
      events: unknown[];
      exposures: unknown[];
      conversions: { id: string; event: string; value?: number }[];
    };
    const variant = (await c.scope()).boolDetail('experiment', alice, false).variant;
    expect(body.events).toEqual(
      expect.arrayContaining([
        { flag: 'checkout', variant: 'on', count: 2, at: 1_000_000 },
        { flag: 'experiment', variant, count: 2, at: 1_000_000 },
      ]),
    );
    expect(body.exposures).toEqual([{ flag: 'experiment', variant, key: 'alice', at: 1_000_000 }]);
    expect(body.conversions.map((x) => [x.event, x.value])).toEqual([
      ['purchase', 25],
      ['signup', undefined],
    ]);
    expect(body.conversions[0]?.id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    // A later request in the same isolate doesn't report alice's first exposure again.
    const again = new Ctx();
    await c.run(again, (flags) => {
      flags.boolVariation('experiment', alice, false);
    });
    await again.settle();
    expect(server.events[1]).toEqual({ events: [expect.objectContaining({ count: 1 })] });
  });

  it('identify a multi-kind context in events by its canonical key', async () => {
    const server = new FakeServer(ruleset([split('experiment')]));
    const c = client(server, { now: clock().now });
    const ctx = new Ctx();
    const both = { kind: 'multi' as const, organization: { key: 'acme' }, user: { key: 'u:1' } };
    await c.run(ctx, (flags) => {
      flags.boolVariation('experiment', both, false);
      expect(flags.track('purchase', both)).toBe(true);
      expect(flags.track('purchase', { kind: 'multi', user: { key: '' } })).toBe(false);
    });
    await ctx.settle();
    const body = server.events[0] as {
      exposures: { key: string }[];
      conversions: { key: string }[];
    };
    expect(body.exposures.map((e) => e.key)).toEqual(['organization:acme:user:u%3A1']);
    expect(body.conversions.map((e) => e.key)).toEqual(['organization:acme:user:u%3A1']);
  });

  it('send nothing for a request that evaluated nothing', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server);
    const flags = await c.scope();
    await flags.flush();
    flags.end();
    await flags.flush();
    expect(server.count('/sdk/v1/events')).toBe(0);
  });

  it('refuse invalid conversions and respect the per-request bound', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { maxEvents: 2 });
    const flags = await c.scope();
    expect(flags.track('-bad', alice)).toBe(false);
    expect(flags.track('ok', { key: '' })).toBe(false);
    expect(flags.track('ok', alice, Number.NaN)).toBe(false);
    expect(flags.track('ok', alice, 1e16)).toBe(false);
    expect(flags.track('ok', alice)).toBe(true);
    expect(flags.track('ok', alice)).toBe(true);
    expect(flags.track('ok', alice)).toBe(false);
    await flags.flush();
    expect(c.dropped).toEqual({ exposures: 0, events: 1 });
  });

  it('send no exposures when sendExposures is off, but still send conversions', async () => {
    const server = new FakeServer(ruleset([split('experiment')]));
    const c = client(server, { sendExposures: false });
    const flags = await c.scope();
    flags.boolVariation('experiment', alice, false);
    flags.track('purchase', alice);
    await flags.flush();
    expect(Object.keys(server.events[0] ?? {})).toEqual(['conversions']);
  });

  it('keep events that failed to send and retry them with a later request', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { now: t.now });
    server.eventsStatus.push({ status: 503, retryAfter: '5' });
    const first = await c.scope();
    first.boolVariation('checkout', alice, false);
    await first.flush();
    expect(server.count('/sdk/v1/events')).toBe(1);

    // Inside Retry-After nothing is sent; the new count joins the old one.
    t.advance(4000);
    const second = await c.scope();
    second.boolVariation('checkout', alice, false);
    await second.flush();
    expect(server.count('/sdk/v1/events')).toBe(1);

    t.advance(1000);
    const third = await c.scope();
    third.boolVariation('checkout', alice, false);
    await third.flush();
    expect(server.events.at(-1)).toEqual({
      events: [{ flag: 'checkout', variant: 'on', count: 3, at: 1_000_000 }],
    });
  });

  it('back off after network errors and drop a batch the server refuses', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    const fetchFn: typeof fetch = (input, init) => {
      if (urlOf(input).endsWith('/events') && server.eventsStatus.length === 0 && failing) {
        return Promise.reject(new TypeError('fetch failed'));
      }
      return server.fetch(input, init);
    };
    let failing = true;
    const c = client(server, { now: t.now, fetch: fetchFn });
    const a = await c.scope();
    a.boolVariation('checkout', alice, false);
    await a.flush();
    failing = false;
    t.advance(2000);
    server.eventsStatus.push({ status: 400 });
    const b = await c.scope();
    await b.flush();
    expect(server.events).toHaveLength(1);
    const d = await c.scope();
    d.boolVariation('checkout', alice, false);
    await d.flush();
    // The refused batch is gone; only the new count is sent.
    expect(server.events.at(-1)).toEqual({ events: [expect.objectContaining({ count: 1 })] });
  });

  it('split large batches into requests the server accepts', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { maxEvents: 2500 });
    const flags = await c.scope();
    for (let i = 0; i < 2500; i++) flags.track('purchase', { key: `user-${i}` });
    await flags.flush();
    const sizes = server.events.map((e) => (e.conversions as unknown[]).length);
    expect(sizes).toEqual([1000, 1000, 500]);
  });

  it('drop exposure keys past maxExposureKeys', async () => {
    const flags = Array.from({ length: 3 }, (_, i) => flag(`f${i}`));
    const server = new FakeServer(ruleset(flags));
    const c = client(server, { maxExposureKeys: 2 });
    const s = await c.scope();
    for (const f of flags) s.boolVariation(f.key, alice, false);
    await s.flush();
    expect(c.dropped.exposures).toBe(1);
    expect((server.events[0]?.events as unknown[]).length).toBe(2);
  });

  it('forget the oldest contexts past maxSeenContexts', async () => {
    const server = new FakeServer(ruleset([split('experiment')]));
    const c = client(server, { maxSeenContexts: 2 });
    const s = await c.scope();
    for (const key of ['a', 'b', 'c', 'a']) s.boolVariation('experiment', { key }, false);
    await s.flush();
    const keys = (server.events[0]?.exposures as { key: string }[]).map((e) => e.key);
    // "a" was forgotten when "c" arrived, so it is reported again (the server keeps the first).
    expect(keys).toEqual(['a', 'b', 'c']);
    const t = await c.scope();
    t.boolVariation('experiment', { key: 'a' }, false);
    t.boolVariation('experiment', { key: 'b' }, false);
    await t.flush();
    expect((server.events[1]?.exposures as { key: string }[]).map((e) => e.key)).toEqual(['b']);
  });

  it('without a context, end() still sends', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server);
    const s = await c.scope();
    s.boolVariation('checkout', alice, false);
    s.end();
    await until(() => server.count('/sdk/v1/events') === 1);
  });
});

describe('connect()', () => {
  it('applies snapshots and verified patches, and writes them to the cache', async () => {
    const t = clock();
    const cache = memoryCache(t.now);
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    const changes: unknown[] = [];
    c.on('change', (e) => changes.push(e));
    const stop = new AbortController();
    const done = c.connect({ signal: stop.signal });
    await until(() => server.streams.length === 1);
    server.put();
    await until(() => c.version === 1);
    expect(c.streaming).toBe(true);
    expect(c.status).toBe('ready');

    server.patch('flag', 'checkout', flag('checkout', { enabled: false, version: 2 }));
    await until(() => c.version === 2);
    expect(c.checksum).toBe(server.ruleset.checksum);
    expect(changes).toEqual([{ version: 2, flags: ['checkout'], segments: [] }]);
    server.patch('segment', 'beta', {
      key: 'beta',
      included: ['alice'],
      excluded: [],
      rules: [],
      version: 1,
    });
    await until(() => c.version === 3);
    server.patch('segment', 'beta', null);
    await until(() => c.version === 4);
    expect(c.resyncs).toBe(0);

    // While the stream is up, scopes never refresh, however old the last fetch.
    t.advance(10_000);
    const flags = await c.scope();
    expect(flags.boolVariation('checkout', alice, true)).toBe(false);
    expect(server.count('/sdk/v1/ruleset')).toBe(0);

    // A cold isolate starts from the streamed copy.
    await until(() => false, 20).catch(() => undefined);
    const cold = client(server, { cache, now: t.now, maxAgeMs: 1000 });
    expect((await cold.scope()).version).toBe(4);

    stop.abort();
    await done;
    expect(c.streaming).toBe(false);
  });

  it('resumes with Last-Event-ID after a drop and falls back to polling meanwhile', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { now: t.now, maxAgeMs: 1000, reconnectMs: { initial: 5, max: 10 } });
    const done = c.connect();
    await until(() => server.streams.length === 1);
    expect(server.stream.lastEventId).toBeNull();
    server.put();
    server.patch('flag', 'checkout', flag('checkout', { enabled: false, version: 2 }));
    await until(() => c.version === 2);
    t.advance(1000);
    server.drop();
    await until(() => server.streams.length === 2);
    expect(server.stream.lastEventId).toBe('2');
    // The ruleset had aged past maxAgeMs, so it was refreshed while reconnecting.
    expect(server.count('/sdk/v1/ruleset')).toBe(1);
    await c.close();
    await done;
  });

  it('resyncs from scratch when a patch fails verification', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { reconnectMs: { initial: 5, max: 10 } });
    const errors: Error[] = [];
    c.on('error', (e) => errors.push(e));
    const done = c.connect();
    await until(() => server.streams.length === 1);
    server.put();
    await until(() => c.version === 1);
    server.patch('flag', 'checkout', flag('checkout', { enabled: false }), 'e'.repeat(64));
    // Anything after the bad patch on the same connection is ignored.
    server.patch('flag', 'other', flag('other'));
    await until(() => server.streams.length === 2);
    expect(errors[0]).toBeInstanceOf(ChecksumError);
    expect(c.resyncs).toBe(1);
    expect(c.version).toBe(1);
    expect(server.stream.lastEventId).toBeNull();
    server.put();
    await until(() => c.version === 3);
    expect((await c.scope()).flagKeys().sort()).toEqual(['checkout', 'other']);

    server.write('id: 4\nevent: patch\ndata: {"kind":"flag","key":"x","value":{"key":"x"}}\n\n');
    await until(() => server.streams.length === 3);
    expect(c.resyncs).toBe(2);
    await c.close();
    await done;
  });

  it('ignores events it does not know, malformed data and pings', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const warnings: string[] = [];
    const c = client(server, { logger: { warn: (m) => warnings.push(m), error: () => undefined } });
    const done = c.connect();
    await until(() => server.streams.length === 1);
    server.write(
      'retry: 2000\n\n: ping\n\nevent: version\ndata: {}\n\nevent: put\ndata: {nope\n\n',
    );
    server.write('id: x\nevent: patch\ndata: {}\n\n');
    server.put();
    await until(() => c.version === 1);
    expect(warnings).toEqual(['ignored a malformed stream event']);
    await c.close();
    await done;
  });

  it('reconnects when the stream goes silent', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { streamIdleTimeoutMs: 30, reconnectMs: { initial: 5, max: 10 } });
    const done = c.connect();
    await until(() => server.streams.length === 2);
    await c.close();
    await done;
  });

  it('retries after an error answer, and stops for a refused key', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    server.streamStatus.push(503);
    const c = client(server, { reconnectMs: { initial: 5, max: 10 } });
    const done = c.connect();
    await until(() => server.streams.length === 1);
    // The failed attempt fetched the ruleset the plain way.
    expect(c.version).toBe(1);
    server.streamStatus.push(401);
    server.drop();
    await done;
    expect(c.streaming).toBe(false);

    const errors: Error[] = [];
    const refused = new EdgeClient({ sdkKey: 'fss_wrong', baseUrl: BASE, fetch: server.fetch });
    clients.push(refused);
    refused.on('error', (e) => errors.push(e));
    await refused.connect();
    expect(errors[0]).toBeInstanceOf(AuthError);
  });

  it('marks the ruleset stale while disconnected', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { reconnectMs: { initial: 50, max: 50 } });
    const statuses: string[] = [];
    c.on('status', (s) => statuses.push(s));
    const done = c.connect();
    await until(() => server.streams.length === 1);
    server.put();
    await until(() => c.version === 1);
    server.drop();
    await until(() => statuses.includes('stale'));
    await until(() => server.streams.length === 2);
    server.put();
    await until(() => statuses.at(-1) === 'ready');
    expect(statuses).toEqual(['ready', 'stale', 'ready']);
    await c.close();
    await done;
  });
});

describe('a ruleset with a __proto__ key', () => {
  it('is evaluated without the entry, as validateRuleset would leave it out', async () => {
    const { checksum: _, ...plain } = ruleset([flag('checkout')]);
    const text = JSON.stringify(plain).replace('"flags":{', '"flags":{"__proto__":{"x":1},');
    const server = new FakeServer(JSON.parse(text) as typeof plain);
    const flags = await client(server).scope();
    expect(flags.flagKeys()).toEqual(['checkout']);
    expect(flags.boolVariation('checkout', alice, false)).toBe(true);
  });
});

describe('heartbeats', () => {
  it('ride on the first scope, through waitUntil, with the ruleset in use', async () => {
    const server = new FakeServer(ruleset([flag('checkout')], 4));
    const c = client(server);
    const ctx = new Ctx();
    await c.scope(ctx);
    await ctx.settle();
    expect(c.heartbeats).toBe(1);
    expect(server.heartbeats).toEqual([
      {
        id: c.instanceId,
        sdk: 'edge',
        version: SDK_VERSION,
        runtime: edgeRuntime(navigator.userAgent),
        connection: 'poll',
        rulesetVersion: 4,
        startedAt: expect.any(Number) as number,
      },
    ]);
    expect(c.instanceId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    const beat = server.requests.find((r) => r.path === '/sdk/v1/heartbeat');
    expect(beat?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(beat?.headers.get('user-agent')).toBe(`flagship-edge/${SDK_VERSION}`);
  });

  it('send one per interval the server asks for, however many requests there are', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    server.heartbeatInterval = 20;
    const c = client(server, { now: t.now, heartbeatMs: 300_000, maxAgeMs: 3_600_000 });
    const scope = async () => {
      const ctx = new Ctx();
      await c.scope(ctx);
      await ctx.settle();
    };
    await scope();
    await scope();
    expect(server.heartbeats).toHaveLength(1);
    // The server asked for 20 s, not the 300 s configured.
    t.advance(19_999);
    await scope();
    expect(server.heartbeats).toHaveLength(1);
    t.advance(1);
    await scope();
    expect(server.heartbeats).toHaveLength(2);
    // An interval outside 10 s to 1 h is held to those bounds.
    server.heartbeatInterval = 1;
    t.advance(20_000);
    await scope();
    expect(server.heartbeats).toHaveLength(3);
    t.advance(9_999);
    await scope();
    expect(server.heartbeats).toHaveLength(3);
    t.advance(1);
    await scope();
    expect(server.heartbeats).toHaveLength(4);
    // Without an interval in the answer, the configured one applies.
    server.heartbeatInterval = undefined;
    t.advance(10_000);
    await scope();
    expect(server.heartbeats).toHaveLength(5);
    t.advance(299_999);
    await scope();
    expect(server.heartbeats).toHaveLength(5);
    t.advance(1);
    await scope();
    expect(server.heartbeats).toHaveLength(6);
    expect(c.heartbeats).toBe(6);
  });

  it('never send two at once', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server);
    const ctx = new Ctx();
    await Promise.all([c.scope(ctx), c.scope(ctx), c.scope(ctx)]);
    await ctx.settle();
    expect(server.heartbeats).toHaveLength(1);
  });

  it('say the stream is up while connect() holds one', async () => {
    const server = new FakeServer(ruleset([flag('checkout')], 2));
    const c = client(server);
    const stop = new AbortController();
    const connected = c.connect({ signal: stop.signal });
    await until(() => server.streams.length === 1);
    server.put();
    await until(() => c.version === 2);
    const ctx = new Ctx();
    await c.scope(ctx);
    await ctx.settle();
    expect(server.heartbeats[0]).toMatchObject({ connection: 'stream', rulesetVersion: 2 });
    stop.abort();
    await connected;
  });

  it('report no version before a ruleset, and warn once per outage', async () => {
    const t = clock();
    const warnings: string[] = [];
    const server = new FakeServer(ruleset([flag('checkout')]));
    server.down = true;
    server.heartbeatStatus = 503;
    const c = client(server, {
      now: t.now,
      heartbeatMs: 1000,
      logger: { warn: (m) => warnings.push(m), error: () => undefined },
    });
    for (let i = 0; i < 3; i++) {
      const ctx = new Ctx();
      await c.scope(ctx);
      await ctx.settle();
      t.advance(1000);
    }
    expect(server.heartbeats).toHaveLength(3);
    expect(server.heartbeats[0]).toMatchObject({ rulesetVersion: null });
    expect(c.heartbeats).toBe(0);
    expect(warnings.filter((w) => w === 'could not send heartbeat')).toHaveLength(1);
    server.heartbeatStatus = 202;
    const ctx = new Ctx();
    await c.scope(ctx);
    await ctx.settle();
    expect(c.heartbeats).toBe(1);
  });

  it('are not sent when turned off or once closed', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const off = client(server, { sendHeartbeats: false });
    const ctx = new Ctx();
    await off.scope(ctx);
    await ctx.settle();
    expect(server.heartbeats).toEqual([]);

    const closed = client(server);
    await closed.close();
    const later = new Ctx();
    await closed.scope(later);
    await later.settle();
    expect(server.heartbeats).toEqual([]);
  });

  it('carry the version in package.json', () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(SDK_VERSION).toBe(pkg.version);
  });
});

describe('the context catalog', () => {
  /** Runs one request that evaluates `contexts` and waits for what it sent. */
  async function request(c: EdgeClient, ...contexts: Context[]): Promise<void> {
    const ctx = new Ctx();
    await c.run(ctx, (flags) => {
      for (const context of contexts) flags.boolVariation('checkout', context, false);
    });
    await ctx.settle();
  }

  it('reports the kinds and attributes a request evaluated when it ends, private ones without values', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { privateAttributes: ['phone'] });
    await request(
      c,
      {
        kind: 'multi',
        user: { key: 'u1', plan: 'pro', email: 'a@example.com', privateAttributes: ['email'] },
        organization: { key: 'acme', seats: 250, tags: ['beta', 'eu'] },
      },
      { key: 'u2', plan: 'free', phone: '555-0100' },
    );
    expect(server.contexts).toEqual([
      {
        kinds: [
          {
            kind: 'user',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'plan', types: ['string'], samples: ['pro', 'free'] },
              { name: 'email', types: ['string'], private: true },
              { name: 'phone', types: ['string'], private: true },
            ],
          },
          {
            kind: 'organization',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'seats', types: ['number'], samples: [250] },
              { name: 'tags', types: ['list'], samples: ['beta', 'eu'] },
            ],
          },
        ],
      },
    ]);
    const sent = JSON.stringify(server.contexts);
    for (const secret of ['a@example.com', '555-0100', 'u1', 'acme']) {
      expect(sent).not.toContain(secret);
    }
    const report = server.requests.find((r) => r.path === '/sdk/v1/contexts');
    expect(report?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(report?.headers.get('content-type')).toBe('application/json');
  });

  it('makes every attribute private with allAttributesPrivate, and reads contexts track() gets', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { allAttributesPrivate: true });
    const ctx = new Ctx();
    await c.run(ctx, (flags) => {
      flags.track('purchase', { key: 'u1', country: 'NZ' });
    });
    await ctx.settle();
    expect(server.contexts).toEqual([
      {
        kinds: [
          {
            kind: 'user',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'country', types: ['string'], private: true },
            ],
          },
        ],
      },
    ]);
  });

  it('sends what is new at most once a minute, and everything again after a day', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, { now: t.now, maxAgeMs: 86_400_000 * 2, sendHeartbeats: false });
    await request(c, { key: 'u1', plan: 'pro' });
    expect(server.contexts).toHaveLength(1);
    // Within the minute nothing goes, however much is new.
    t.advance(59_999);
    await request(c, { key: 'u2', plan: 'free', beta: true });
    expect(server.contexts).toHaveLength(1);
    t.advance(1);
    await request(c);
    expect(server.contexts.at(-1)).toEqual({
      kinds: [
        {
          kind: 'user',
          attributes: [
            { name: 'plan', types: ['string'], samples: ['free'] },
            { name: 'beta', types: ['boolean'], samples: [true] },
          ],
        },
      ],
    });
    // Nothing new: no request at all.
    t.advance(60_000);
    await request(c, { key: 'u3', plan: 'pro' });
    expect(server.contexts).toHaveLength(2);
    expect(server.count('/sdk/v1/contexts')).toBe(2);
    t.advance(86_400_000);
    await request(c);
    expect(server.contexts.at(-1)?.kinds[0]?.attributes).toEqual([
      { name: 'key', types: ['string'] },
      { name: 'plan', types: ['string'], samples: ['pro', 'free'] },
      { name: 'beta', types: ['boolean'], samples: [true] },
    ]);
  });

  it('keeps a report the server could not take, honouring Retry-After, and drops one it refuses', async () => {
    const t = clock();
    const warnings: string[] = [];
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, {
      now: t.now,
      maxAgeMs: 86_400_000,
      sendHeartbeats: false,
      logger: { warn: (m) => warnings.push(m), error: () => undefined },
    });
    server.contextsStatus.push({ status: 429, retryAfter: '120' });
    await request(c, { key: 'u1', plan: 'pro' });
    expect(server.count('/sdk/v1/contexts')).toBe(1);
    expect(warnings).toContain('could not send the context catalog; keeping it');
    // The server asked for two minutes, not the usual one.
    t.advance(60_000);
    await request(c);
    expect(server.count('/sdk/v1/contexts')).toBe(1);
    t.advance(60_000);
    server.contextsStatus.push({ status: 503 });
    await request(c);
    expect(server.count('/sdk/v1/contexts')).toBe(2);
    t.advance(60_000);
    await request(c);
    expect(server.contexts).toEqual([
      {
        kinds: [
          {
            kind: 'user',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'plan', types: ['string'], samples: ['pro'] },
            ],
          },
        ],
      },
    ]);
    // A refusal would be refused again: the report is dropped, not retried.
    server.contextsStatus.push({ status: 400 });
    t.advance(60_000);
    await request(c, { key: 'u2', region: 'eu' });
    expect(warnings).toContain('server refused the context catalog');
    t.advance(60_000);
    await request(c);
    expect(server.count('/sdk/v1/contexts')).toBe(4);
    expect(server.contexts).toHaveLength(1);
  });

  it('keeps a report through a network error', async () => {
    const t = clock();
    const server = new FakeServer(ruleset([flag('checkout')]));
    let fail = true;
    const c = client(server, {
      now: t.now,
      maxAgeMs: 86_400_000,
      sendHeartbeats: false,
      fetch: (input, init) =>
        fail && urlOf(input).endsWith('/sdk/v1/contexts')
          ? Promise.reject(new TypeError('fetch failed'))
          : server.fetch(input, init),
    });
    await request(c, { key: 'u1', plan: 'pro' });
    fail = false;
    t.advance(60_000);
    await request(c);
    expect(server.contexts).toHaveLength(1);
    expect(server.contexts[0]?.kinds[0]?.attributes).toHaveLength(2);
  });

  it('stops for good against a server without the endpoint', async () => {
    const t = clock();
    const warnings: string[] = [];
    const server = new FakeServer(ruleset([flag('checkout')]));
    const c = client(server, {
      now: t.now,
      maxAgeMs: 86_400_000,
      sendHeartbeats: false,
      logger: { warn: (m) => warnings.push(m), error: () => undefined },
    });
    server.contextsStatus.push({ status: 404 });
    await request(c, { key: 'u1', plan: 'pro' });
    t.advance(120_000);
    await request(c, { key: 'u2', region: 'eu' });
    expect(server.count('/sdk/v1/contexts')).toBe(1);
    expect(warnings).toEqual(['the server takes no context catalog; not reporting it']);
    expect(c.catalog).toBeUndefined();
  });

  it('sends nothing when turned off or once closed', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    const off = client(server, { sendContextCatalog: false });
    await request(off, { key: 'u1', plan: 'pro' });
    expect(off.catalog).toBeUndefined();

    const closed = client(server);
    const flags = await closed.scope();
    flags.boolVariation('checkout', { key: 'u1', plan: 'pro' }, false);
    await closed.close();
    await flags.flush();
    expect(server.count('/sdk/v1/contexts')).toBe(0);
  });

  it('still reads contexts while the ruleset is missing', async () => {
    const server = new FakeServer(ruleset([flag('checkout')]));
    server.down = true;
    const c = client(server, { sendHeartbeats: false });
    await request(c, { key: 'u1', plan: 'pro' });
    expect(server.contexts[0]?.kinds[0]?.attributes.map((a) => a.name)).toEqual(['key', 'plan']);
  });
});

describe('heartbeat helpers', () => {
  it('hold the answered interval to 10 s to 1 h and fall back without one', () => {
    expect(heartbeatInterval({ intervalSeconds: 60 }, 5)).toBe(60_000);
    expect(heartbeatInterval({ intervalSeconds: 1 }, 5)).toBe(10_000);
    expect(heartbeatInterval({ intervalSeconds: 7200 }, 5)).toBe(3_600_000);
    expect(heartbeatInterval({ intervalSeconds: Infinity }, 5)).toBe(5);
    expect(heartbeatInterval({}, 5)).toBe(5);
    expect(heartbeatInterval(null, 5)).toBe(5);
    expect(heartbeatInterval([60], 5)).toBe(5);
  });

  it('name the runtime in at most 64 printable characters', () => {
    expect(edgeRuntime('Cloudflare-Workers')).toBe('Cloudflare-Workers');
    expect(edgeRuntime('Deno/2.1.4')).toBe('Deno/2.1.4');
    expect(edgeRuntime(' Node.js/22\n')).toBe('Node.js/22');
    expect(edgeRuntime('x'.repeat(100))).toBe('x'.repeat(64));
    expect(edgeRuntime('Bün/1')).toBe('Bn/1');
    expect(edgeRuntime('')).toBeUndefined();
    expect(edgeRuntime(undefined)).toBeUndefined();
    expect(edgeRuntime(42)).toBeUndefined();
  });
});
