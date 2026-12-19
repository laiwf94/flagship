import type { AddressInfo } from 'node:net';
import { EdgeClient, memoryCache, type WaitUntil } from '@flagship/edge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';

let t: TestApp;
let admin: Client;
let base: string;
let key: string;

const P = '/api/projects/default';
const T = `${P}/flags/edge-checkout/environments/production`;

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** What a Workers fetch handler gets as `ctx`, keeping hold of the work. */
class Ctx implements WaitUntil {
  readonly pending: Promise<unknown>[] = [];
  waitUntil(p: Promise<unknown>): void {
    this.pending.push(p);
  }
  async settle(): Promise<void> {
    while (this.pending.length > 0) await Promise.all(this.pending.splice(0));
  }
}

/** fetch that counts requests by path. */
function counting(): { fetch: typeof fetch; count: (path: string) => number } {
  const paths: string[] = [];
  return {
    fetch: (input, init) => {
      paths.push(new URL(input instanceof Request ? input.url : input).pathname);
      return fetch(input, init);
    },
    count: (path) => paths.filter((p) => p === path).length,
  };
}

async function split(percent: number): Promise<void> {
  const flag = (await admin.request('GET', `${P}/flags/edge-checkout`)).json();
  const on = percent * 1000;
  const res = await admin.request('PUT', T, {
    version: flag.environments.production.version,
    enabled: true,
    offVariant: 'off',
    prerequisites: [],
    rules: [],
    fallthrough: {
      rollout: {
        variants: [
          { variant: 'on', weight: on },
          { variant: 'off', weight: 100_000 - on },
        ],
      },
    },
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    eventsFlushMs: 50,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
  const created = await admin.request('POST', `${P}/flags`, {
    key: 'edge-checkout',
    name: 'Edge checkout',
    type: 'boolean',
  });
  expect(created.statusCode, created.body).toBe(201);
  key = (
    await admin.request('POST', `${P}/environments/production/api-keys`, {
      kind: 'server',
      name: 'edge',
    })
  ).json().secret;
});
afterAll(() => t.close());

describe('the edge SDK against the real server', () => {
  it('starts cold from the server, then other isolates start from the cache', async () => {
    const cache = memoryCache();
    const first = counting();
    const a = new EdgeClient({ sdkKey: key, baseUrl: base, cache, fetch: first.fetch });
    const ctx = new Ctx();
    const flags = await a.scope(ctx);
    expect(flags.boolDetail('edge-checkout', { key: 'alice' }, true)).toEqual({
      value: false,
      variant: 'off',
      // A new flag starts switched off in every environment.
      reason: 'DISABLED',
    });
    await ctx.settle();
    expect(first.count('/sdk/v1/ruleset')).toBe(1);

    const second = counting();
    const b = new EdgeClient({ sdkKey: key, baseUrl: base, cache, fetch: second.fetch });
    expect((await b.scope()).version).toBe(a.version);
    expect(b.checksum).toBe(a.checksum);
    expect(second.count('/sdk/v1/ruleset')).toBe(0);
    await Promise.all([a.close(), b.close()]);
  });

  it('follows edits over the stream with verified patches, and refreshes with deltas and ETags', async () => {
    const cache = memoryCache();
    const streamed = new EdgeClient({ sdkKey: key, baseUrl: base, cache });
    const stop = new AbortController();
    const connected = streamed.connect({ signal: stop.signal });
    await until(() => streamed.streaming && streamed.version !== undefined);

    const polled = new EdgeClient({ sdkKey: key, baseUrl: base, maxAgeMs: 0 });
    await polled.scope();
    const before = streamed.version ?? 0;

    await admin.request('POST', `${T}/kill-switch`, { enabled: false });
    await split(100);
    await until(() => (streamed.version ?? 0) >= before + 2);
    const live = await streamed.scope();
    expect(live.boolVariation('edge-checkout', { key: 'alice' }, false)).toBe(true);
    expect(streamed.resyncs).toBe(0);

    expect(await polled.refresh()).toBe(true);
    expect(polled.version).toBe(streamed.version);
    expect(polled.checksum).toBe(streamed.checksum);
    // The refresh asked for what changed since its version and verified the delta.
    expect(polled.deltas).toBe(1);
    expect(polled.resyncs).toBe(0);
    // Nothing changed since, so the next refresh is a 304 that keeps the same ruleset.
    expect(await polled.refresh()).toBe(true);
    expect(polled.version).toBe(streamed.version);

    // A cold isolate starts from what the stream wrote to the cache.
    const cold = counting();
    const fresh = new EdgeClient({ sdkKey: key, baseUrl: base, cache, fetch: cold.fetch });
    await until(() => false, 50).catch(() => undefined);
    expect((await fresh.scope()).version).toBe(streamed.version);
    expect(cold.count('/sdk/v1/ruleset')).toBe(0);

    stop.abort();
    await connected;
    await Promise.all([streamed.close(), polled.close(), fresh.close()]);
  });

  it('sends exposures and conversions at the end of each request', async () => {
    await split(50);
    const client = new EdgeClient({ sdkKey: key, baseUrl: base });
    const users = Array.from({ length: 400 }, (_, i) => ({ key: `edge-user-${i}` }));
    const served = new Map<string, boolean>();
    for (let i = 0; i < users.length; i += 100) {
      const ctx = new Ctx();
      await client.run(ctx, (flags) => {
        for (const u of users.slice(i, i + 100)) {
          const on = flags.boolVariation('edge-checkout', u, false);
          served.set(u.key, on);
          if (on) expect(flags.track('edge-purchase', u, 2)).toBe(true);
        }
      });
      await ctx.settle();
    }
    await t.app.exposures.flush();
    await t.app.experiments.flush();
    const summary = (
      await admin.request('GET', `${P}/flags/edge-checkout/exposures?environment=production`)
    ).json();
    const total = summary.totals.reduce((n: number, v: { count: number }) => n + v.count, 0);
    expect(total).toBeGreaterThanOrEqual(users.length);

    const rows = await t.db
      .selectFrom('experiment_exposures')
      .select(['context_key', 'variant'])
      .where('flag_key', '=', 'edge-checkout')
      .execute();
    const firsts = new Map(rows.map((r) => [r.context_key, r.variant]));
    for (const u of users) expect(firsts.get(u.key)).toBe(served.get(u.key) ? 'on' : 'off');
    const conversions = await t.db
      .selectFrom('conversion_events')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('event_key', '=', 'edge-purchase')
      .executeTakeFirstOrThrow();
    expect(Number(conversions.n)).toBe([...served.values()].filter(Boolean).length);
    await client.close();
  });

  it('reports the isolate on the connected SDKs listing, with the ruleset it uses', async () => {
    const client = new EdgeClient({ sdkKey: key, baseUrl: base });
    try {
      const ctx = new Ctx();
      const flags = await client.scope(ctx);
      await ctx.settle();
      expect(client.heartbeats).toBe(1);
      const res = await admin.request('GET', `${P}/environments/production/sdk-instances`);
      expect(res.statusCode, res.body).toBe(200);
      const view = res.json<{
        rulesetVersion: number;
        instances: { id: string; sdk: string; version: string; runtime: string | null }[];
      }>();
      const mine = view.instances.find((i) => i.id === client.instanceId);
      expect(mine).toMatchObject({
        sdk: 'edge',
        version: '0.1.0',
        runtime: `Node.js/${process.versions.node.split('.')[0]}`,
        connection: 'poll',
        rulesetVersion: flags.version,
        state: 'connected',
        rulesetLagging: false,
      });
    } finally {
      await client.close();
    }
  });
});
