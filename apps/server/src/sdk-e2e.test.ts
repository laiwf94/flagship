import type { AddressInfo } from 'node:net';
import { FlagshipClient } from '@flagship/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { attributedConversions } from './services/experimentEvents.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';

let t: TestApp;
let admin: Client;
let sdk: FlagshipClient;
let sdkKey: string;
let baseUrl: string;

const P = '/api/projects/default';
const T = `${P}/flags/new-checkout/environments/production`;
const users = Array.from({ length: 2000 }, (_, i) => ({ key: `user-${i}` }));

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let ten = new Set<string>();
let fifty = new Set<string>();

async function rollout(percent: number): Promise<void> {
  const flag = (await admin.request('GET', `${P}/flags/new-checkout`)).json();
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

const enabledUsers = () =>
  new Set(users.filter((u) => sdk.boolVariation('new-checkout', u, false)).map((u) => u.key));

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    eventsFlushMs: 50,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  const port = (t.app.server.server.address() as AddressInfo).port;
  sdkKey = (
    await admin.request('POST', `${P}/environments/production/api-keys`, {
      kind: 'server',
      name: 'e2e',
    })
  ).json().secret;
  baseUrl = `http://127.0.0.1:${port}`;
  sdk = new FlagshipClient({
    sdkKey,
    baseUrl,
    exposureFlushMs: 100,
  });
  expect(await sdk.ready()).toBe(true);
});
afterAll(async () => {
  await sdk.close();
  await t.close();
});

describe('Node SDK against the real server', () => {
  it('sees a new flag, follows a rollout from 10% to 50% without moving anyone out, and obeys the kill switch', async () => {
    await admin.request('POST', `${P}/flags`, {
      key: 'new-checkout',
      name: 'New checkout',
      type: 'boolean',
    });
    await until(() => sdk.flagKeys().includes('new-checkout'));
    expect(enabledUsers().size).toBe(0);

    await rollout(10);
    await until(() => enabledUsers().size > 0);
    ten = enabledUsers();
    expect(ten.size / users.length).toBeGreaterThan(0.08);
    expect(ten.size / users.length).toBeLessThan(0.12);

    await rollout(50);
    await until(() => enabledUsers().size > ten.size);
    fifty = enabledUsers();
    expect(fifty.size / users.length).toBeGreaterThan(0.47);
    expect(fifty.size / users.length).toBeLessThan(0.53);
    for (const u of ten) expect(fifty.has(u)).toBe(true);

    await admin.request('POST', `${T}/kill-switch`, { enabled: false });
    await until(() => enabledUsers().size === 0);
  });

  it('reports exposures that show up in the per-variant counts', async () => {
    await admin.request('POST', `${T}/kill-switch`, { enabled: true });
    await until(() => enabledUsers().size > 0);
    await sdk.flush();
    await t.app.exposures.flush();
    const summary = (
      await admin.request('GET', `${P}/flags/new-checkout/exposures?environment=production`)
    ).json();
    const total = summary.totals.reduce((n: number, v: { count: number }) => n + v.count, 0);
    expect(total).toBeGreaterThan(users.length);
    expect(summary.totals.map((v: { variant: string }) => v.variant).sort()).toEqual(['off', 'on']);
  });

  it('attributes tracked conversions to the variant each user was first served', async () => {
    // Every user was first bucketed at 10%; those who joined at 50% still count for "off".
    const converters = enabledUsers();
    expect(converters).toEqual(fifty);
    for (const u of users)
      if (converters.has(u.key)) expect(sdk.track('purchase', u, 1)).toBe(true);
    await sdk.flush();
    await t.app.experiments.flush();
    const env = await t.db
      .selectFrom('environments')
      .innerJoin('projects', 'projects.id', 'environments.project_id')
      .select('environments.id')
      .where('projects.key', '=', 'default')
      .where('environments.key', '=', 'production')
      .executeTakeFirstOrThrow();
    const results = await attributedConversions(t.db, {
      environmentId: env.id,
      flag: 'new-checkout',
      event: 'purchase',
      windowMs: 3_600_000,
    });
    expect(results).toEqual([
      {
        variant: 'off',
        exposed: users.length - ten.size,
        converted: fifty.size - ten.size,
        conversions: fifty.size - ten.size,
        value: fifty.size - ten.size,
      },
      {
        variant: 'on',
        exposed: ten.size,
        converted: ten.size,
        conversions: ten.size,
        value: ten.size,
      },
    ]);
  });

  it('keeps a polling SDK current with deltas, and verifies each against the checksum', async () => {
    const poller = new FlagshipClient({
      sdkKey,
      baseUrl,
      streaming: false,
      pollIntervalMs: 20,
      sendExposures: false,
    });
    try {
      expect(await poller.ready()).toBe(true);
      expect(poller.deltas).toBe(0);
      const sameAsStream = () =>
        users.every(
          (u) =>
            poller.boolVariation('new-checkout', u, false) ===
            sdk.boolVariation('new-checkout', u, false),
        );
      await rollout(30);
      await until(() => poller.version === sdk.version && sdk.checksum === poller.checksum);
      expect(sameAsStream()).toBe(true);
      await admin.request('POST', `${P}/flags`, {
        key: 'delta-only',
        name: 'Delta',
        type: 'boolean',
      });
      await until(() => poller.flagKeys().includes('delta-only'));
      expect(poller.deltas).toBeGreaterThanOrEqual(2);
      expect(poller.resyncs).toBe(0);
      expect(poller.checksum).toBe(sdk.checksum);
      expect(sameAsStream()).toBe(true);
    } finally {
      await poller.close();
    }
  });

  it('shows each SDK instance on the connected SDKs listing, with the ruleset it uses', async () => {
    const list = async () => {
      const res = await admin.request('GET', `${P}/environments/production/sdk-instances`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{
        rulesetVersion: number;
        instances: {
          id: string;
          sdk: string;
          connection: string;
          rulesetVersion: number | null;
          state: string;
          rulesetLagging: boolean;
        }[];
      }>();
    };
    await until(() => sdk.heartbeats >= 1);
    const poller = new FlagshipClient({
      sdkKey,
      baseUrl,
      streaming: false,
      pollIntervalMs: 20,
      sendExposures: false,
    });
    try {
      expect(await poller.ready()).toBe(true);
      await until(() => poller.heartbeats >= 1);
      const view = await list();
      const byId = new Map(view.instances.map((i) => [i.id, i]));
      expect(byId.get(sdk.instanceId)).toMatchObject({
        sdk: 'node',
        connection: 'stream',
        state: 'connected',
        rulesetLagging: false,
      });
      expect(byId.get(poller.instanceId)).toMatchObject({
        sdk: 'node',
        connection: 'poll',
        rulesetVersion: poller.version,
        state: 'connected',
      });
    } finally {
      await poller.close();
    }
  });
});
