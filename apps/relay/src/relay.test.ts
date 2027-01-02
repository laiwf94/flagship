import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { FlagshipClient } from '@flagship/node';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp, type TestApp } from '../../server/test/app.js';
import { PASSWORD, signIn, type Client } from '../../server/test/session.js';
import { openStream, type SseClient } from '../../server/test/sse.js';
import { BundleError, bundleCli, generateBundleKeys } from './bundle.js';
import { loadConfig, type RelayConfig } from './config.js';
import { createLogger } from './log.js';
import { startRelay, type Relay } from './relay.js';

/**
 * The relay in front of a real server and database: what SDKs see through
 * it, what the server sees from it, and what happens when the connection
 * between them is cut.
 */

let t: TestApp;
let admin: Client;
let serverUrl: string;
let serverKey: string;
let clientKey: string;
const logs: string[] = [];
const relays: Relay[] = [];

const P = '/api/projects/default';
const KEYS = `${P}/environments/production/api-keys`;

async function kill(key: string, enabled: boolean): Promise<void> {
  const res = await admin.request('POST', `${P}/flags/${key}/environments/production/kill-switch`, {
    enabled,
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function newKey(kind: 'server' | 'client', environment = 'production') {
  const res = await admin.request('POST', `${P}/environments/${environment}/api-keys`, {
    kind,
    name: `${kind}-${Math.random()}`,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ id: string; secret: string }>();
}

async function relay(overrides: Partial<RelayConfig> = {}, upstream = serverUrl): Promise<Relay> {
  const config = {
    ...loadConfig({
      FLAGSHIP_UPSTREAM_URL: upstream,
      FLAGSHIP_PORT: '0',
      FLAGSHIP_HOST: '127.0.0.1',
    }),
    reconnectMs: { initial: 50, max: 200 },
    ...overrides,
  };
  const r = await startRelay(config, {
    logger: createLogger('debug', (line) => {
      logs.push(line);
    }),
  });
  relays.push(r);
  return r;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** A TCP proxy between the relay and the server that the test can cut and restore. */
async function cuttableProxy(target: string) {
  const { hostname, port } = new URL(target);
  const sockets = new Set<net.Socket>();
  let open = true;
  const server = net.createServer((client) => {
    if (!open) {
      client.destroy();
      return;
    }
    const upstream = net.connect(Number(port), hostname);
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream).pipe(client);
    const done = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', done).on('close', done);
    upstream.on('error', done).on('close', done);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut() {
      open = false;
      for (const s of sockets) s.destroy();
    },
    restore() {
      open = true;
    },
    close: () =>
      new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      ),
  };
}

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    heartbeatSeconds: 1,
    changeRetention: 50,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  serverUrl = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
  serverKey = (await newKey('server')).secret;
  clientKey = (await newKey('client')).secret;
  for (const key of ['checkout', 'banner']) {
    const res = await admin.request('POST', `${P}/flags`, {
      key,
      name: key,
      type: 'boolean',
      clientSide: true,
    });
    expect(res.statusCode, res.body).toBe(201);
  }
});

afterAll(async () => {
  for (const r of relays) await r.close();
  await t.close();
});

describe('relay', () => {
  it('serves the Node SDK from one upstream stream however many SDK streams it holds', async () => {
    const r = await relay();
    const before = t.app.hub.connections;
    const sdk = new FlagshipClient({ sdkKey: serverKey, baseUrl: r.url, sendExposures: false });
    try {
      expect(await sdk.ready(5000)).toBe(true);
      expect(sdk.boolVariation('checkout', { key: 'u1' }, false)).toBe(false);

      const streams: SseClient[] = await Promise.all(
        Array.from({ length: 500 }, () => openStream(`${r.url}/sdk/v1/stream`, bearer(serverKey))),
      );
      await Promise.all(streams.map((s) => s.next((e) => e.event === 'put')));
      // 501 SDK streams, one upstream stream, and the key was checked upstream once.
      expect(r.hub.connections).toBe(501);
      expect(t.app.hub.connections - before).toBe(1);
      expect(r.keys.stats.lookups).toBe(1);

      await kill('checkout', false);
      await vi.waitFor(
        () => {
          expect(sdk.boolVariation('checkout', { key: 'u1' }, true)).toBe(false);
        },
        {
          timeout: 5000,
        },
      );
      // The patch every SDK stream receives is the server's, checksum and all.
      const patches = await Promise.all(streams.map((s) => s.next((e) => e.event === 'patch')));
      expect(new Set(patches.map((p) => p.data)).size).toBe(1);
      expect(JSON.parse(patches[0]!.data)).toMatchObject({ kind: 'flag', key: 'checkout' });
      expect(sdk.checksum).toBe(JSON.parse(patches[0]!.data).checksum);
      for (const s of streams) s.close();
      await vi.waitFor(() => {
        expect(r.hub.connections).toBe(1);
      });
    } finally {
      await sdk.close();
    }
  });

  it('resumes SDK streams from Last-Event-ID with the patches the relay holds', async () => {
    const r = await relay();
    const first = await openStream(`${r.url}/sdk/v1/stream`, bearer(serverKey));
    const putEvent = await first.next((e) => e.event === 'put');
    first.close();
    await kill('banner', false);
    await kill('banner', true);
    await vi.waitFor(() => {
      expect(r.feeds.get('default/production')?.feed.current?.version).toBe(
        Number(putEvent.id) + 2,
      );
    });
    const resumed = await openStream(`${r.url}/sdk/v1/stream`, {
      ...bearer(serverKey),
      'last-event-id': putEvent.id!,
    });
    const a = await resumed.next((e) => e.event === 'patch');
    const b = await resumed.next((e) => e.event === 'patch' && e !== a);
    expect([a.id, b.id]).toEqual([
      String(Number(putEvent.id) + 1),
      String(Number(putEvent.id) + 2),
    ]);
    expect(resumed.events.some((e) => e.event === 'put')).toBe(false);
    resumed.close();
  });

  it('answers ruleset polls with the bytes the server would, ETags, 304s and deltas', async () => {
    const r = await relay();
    const direct = await fetch(`${serverUrl}/sdk/v1/ruleset`, { headers: bearer(serverKey) });
    const relayed = await fetch(`${r.url}/sdk/v1/ruleset`, {
      headers: { ...bearer(serverKey), 'accept-encoding': 'identity' },
    });
    expect(relayed.status).toBe(200);
    expect(relayed.headers.get('x-flagship-ruleset')).toBe('full');
    const body = await relayed.json();
    expect(body).toEqual(await direct.json());
    const etag = relayed.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{8}-\d+"$/);

    const br = await fetch(`${r.url}/sdk/v1/ruleset`, {
      headers: { ...bearer(serverKey), 'accept-encoding': 'br' },
    });
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(await br.json()).toEqual(body);
    const gz = await fetch(`${r.url}/sdk/v1/ruleset`, {
      headers: { ...bearer(serverKey), 'accept-encoding': 'gzip' },
    });
    expect(gz.headers.get('etag')).toBe(etag.replace(/"$/, '.gz"'));

    const same = await fetch(`${r.url}/sdk/v1/ruleset`, {
      headers: { ...bearer(serverKey), 'if-none-match': etag },
    });
    expect(same.status).toBe(304);

    await kill('checkout', true);
    await vi.waitFor(() => {
      expect(r.feeds.get('default/production')?.feed.current?.version).toBe(body.version + 1);
    });
    const delta = await fetch(`${r.url}/sdk/v1/ruleset?since=${body.version}`, {
      headers: bearer(serverKey),
    });
    expect(delta.headers.get('x-flagship-ruleset')).toBe('delta');
    const d = await delta.json();
    expect(d).toMatchObject({ from: body.version, version: body.version + 1, segments: {} });
    expect(Object.keys(d.flags)).toEqual(['checkout']);
    const serverDelta = await (
      await fetch(`${serverUrl}/sdk/v1/ruleset?since=${body.version}`, {
        headers: bearer(serverKey),
      })
    ).json();
    expect(d).toEqual(serverDelta);

    // Too far back for the relay's history: the whole ruleset.
    const old = await fetch(`${r.url}/sdk/v1/ruleset?since=0`, { headers: bearer(serverKey) });
    expect(old.headers.get('x-flagship-ruleset')).toBe('full');
    const bad = await fetch(`${r.url}/sdk/v1/ruleset?since=x`, { headers: bearer(serverKey) });
    expect(bad.status).toBe(400);
  });

  it('evaluates for client keys exactly as the server does, and streams them versions', async () => {
    const r = await relay();
    // A client key is served once the relay holds a server key for the environment.
    const early = await fetch(`${r.url}/sdk/v1/evaluate`, {
      method: 'POST',
      headers: { ...bearer(clientKey), 'content-type': 'application/json' },
      body: JSON.stringify({ context: { key: 'u1' } }),
    });
    expect(early.status).toBe(503);
    expect(early.headers.get('retry-after')).toBe('5');
    expect((await early.json()).error.message).toContain('FLAGSHIP_RELAY_SERVER_KEYS');

    await fetch(`${r.url}/sdk/v1/environment`, { headers: bearer(serverKey) });
    const request = (base: string) =>
      fetch(`${base}/sdk/v1/evaluate?since=1&base=${'0'.repeat(64)}`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({ context: { key: 'u1', country: 'NZ' } }),
      });
    const relayed = await request(r.url);
    expect(relayed.status).toBe(200);
    const answer = await relayed.json();
    const direct = await (await request(serverUrl)).json();
    // The server may answer with a delta; the relay always answers in full.
    expect(answer.flags).toHaveProperty('checkout');
    expect(answer.version).toBe(direct.version);
    const full = await (
      await fetch(`${serverUrl}/sdk/v1/evaluate`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({ context: { key: 'u1', country: 'NZ' } }),
      })
    ).json();
    expect(answer).toEqual(full);

    const s = await openStream(`${r.url}/sdk/v1/client-stream?key=${clientKey}`);
    const first = await s.next((e) => e.event === 'version');
    await kill('banner', false);
    const next = await s.next((e) => e.event === 'version' && e !== first);
    expect(JSON.parse(next.data).version).toBe(Number(first.id) + 1);
    s.close();

    const invalid = await fetch(`${r.url}/sdk/v1/evaluate`, {
      method: 'POST',
      headers: bearer(clientKey),
      body: JSON.stringify({ context: {} }),
    });
    expect(invalid.status).toBe(400);
    const notJson = await fetch(`${r.url}/sdk/v1/evaluate`, {
      method: 'POST',
      headers: bearer(clientKey),
      body: '{',
    });
    expect(notJson.status).toBe(400);
    const tooBig = await fetch(`${r.url}/sdk/v1/evaluate`, {
      method: 'POST',
      headers: bearer(clientKey),
      body: JSON.stringify({ context: { key: 'x'.repeat(70_000) } }),
    });
    expect(tooBig.status).toBe(413);
  });

  it('passes events through to the server', async () => {
    const r = await relay();
    const res = await fetch(`${r.url}/sdk/v1/events?key=${clientKey}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ events: [{ flag: 'checkout', variant: 'on', count: 3 }] }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
    const refused = await fetch(`${r.url}/sdk/v1/events`, {
      method: 'POST',
      headers: { ...bearer(serverKey), 'content-type': 'application/json' },
      body: JSON.stringify({ events: [] }),
    });
    expect(refused.status).toBe(400);
  });

  it('passes context catalog reports on under the SDK’s key, refusing bad ones itself', async () => {
    const r = await relay();
    await t.app.contexts.flush();
    const res = await fetch(`${r.url}/sdk/v1/contexts?key=${clientKey}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({
        kinds: [
          {
            kind: 'device',
            attributes: [
              { name: 'os', types: ['string'], samples: ['ios'] },
              { name: 'serial', types: ['string'], private: true },
            ],
          },
        ],
      }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 2 });
    const held = t.app.contexts.pendingFor(
      (
        await t.db
          .selectFrom('environments')
          .select('id')
          .where('key', '=', 'production')
          .executeTakeFirstOrThrow()
      ).id,
    );
    expect(held.map((h) => [h.kind, h.name, h.private, [...h.samples.values()]])).toEqual([
      ['device', 'os', false, ['ios']],
      ['device', 'serial', true, []],
    ]);
    const before = t.app.contexts.size;
    const refused = await fetch(`${r.url}/sdk/v1/contexts`, {
      method: 'POST',
      headers: { ...bearer(serverKey), 'content-type': 'application/json' },
      body: JSON.stringify({
        kinds: [
          { kind: 'device', attributes: [{ name: 'key', types: ['string'], samples: ['d'] }] },
        ],
      }),
    });
    expect(refused.status).toBe(400);
    expect(t.app.contexts.size).toBe(before);
    const unknown = await fetch(`${r.url}/sdk/v1/contexts`, {
      method: 'POST',
      headers: { ...bearer('fss_unknown'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unknown.status).toBe(401);
  });

  it('collects SDK heartbeats and sends them on with one request per key per interval', async () => {
    // A long first delay keeps the collector's own timer out of the way; the test flushes.
    const r = await relay({
      sdkHeartbeats: { limit: 1000, firstDelayMs: 60_000, intervalSeconds: 60 },
    });
    const sdks = [1, 2, 3].map(
      () => new FlagshipClient({ sdkKey: serverKey, baseUrl: r.url, sendExposures: false }),
    );
    try {
      for (const sdk of sdks) expect(await sdk.ready()).toBe(true);
      await vi.waitFor(() => {
        for (const sdk of sdks) expect(sdk.heartbeats).toBe(1);
      });
      const tabs = ['browser-tab-1', 'browser-tab-2'].map((id) =>
        fetch(`${r.url}/sdk/v1/heartbeat?key=${clientKey}`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({
            instances: [
              {
                id,
                sdk: 'browser',
                version: '0.1.0',
                connection: 'stream',
                rulesetVersion: null,
                startedAt: Date.now(),
              },
            ],
          }),
        }),
      );
      for (const beacon of await Promise.all(tabs)) {
        expect(beacon.status, await beacon.clone().text()).toBe(202);
        expect(await beacon.json()).toEqual({ accepted: 1, intervalSeconds: 60 });
      }
      expect(r.heartbeats.size).toBe(5);
      expect(r.heartbeats.stats.requests.delivered).toBe(0);

      await r.heartbeats.flush(true);
      // Five SDKs behind two keys: two requests upstream.
      expect(r.heartbeats.stats.requests).toEqual({ delivered: 2, retry: 0, refused: 0 });
      expect(r.heartbeats.stats.forwarded).toBe(5);
      // The server's interval replaces the relay's default.
      expect(r.heartbeats.intervalSeconds).toBe(t.config.sdkHeartbeatSeconds);
      const list = await admin.request('GET', `${P}/environments/production/sdk-instances`);
      const kinds = new Map(
        list
          .json<{ instances: { id: string; keyKind: string }[] }>()
          .instances.map((i) => [i.id, i.keyKind]),
      );
      for (const sdk of sdks) expect(kinds.get(sdk.instanceId)).toBe('server');
      expect(kinds.get('browser-tab-1')).toBe('client');
      expect(kinds.get('browser-tab-2')).toBe('client');

      const metrics = await (await fetch(`${r.url}/metrics`)).text();
      expect(metrics).toContain('flagship_relay_heartbeats_total{result="accepted"} 5');
      expect(metrics).toContain('flagship_relay_heartbeats_total{result="forwarded"} 5');
      expect(metrics).toContain('flagship_relay_heartbeat_requests_total{result="delivered"} 2');
      expect(metrics).toContain('flagship_relay_heartbeat_instances 0');

      // The relay checks requests itself rather than learn of a bad one a round later.
      const refused = await fetch(`${r.url}/sdk/v1/heartbeat`, {
        method: 'POST',
        headers: { ...bearer(serverKey), 'content-type': 'application/json' },
        body: JSON.stringify({ instances: [] }),
      });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toMatch(/heartbeat request is not valid/);
      const notJson = await fetch(`${r.url}/sdk/v1/heartbeat`, {
        method: 'POST',
        headers: bearer(serverKey),
        body: '{',
      });
      expect(notJson.status).toBe(400);
      expect(
        (await fetch(`${r.url}/sdk/v1/heartbeat`, { method: 'POST', body: '{}' })).status,
      ).toBe(401);
    } finally {
      for (const sdk of sdks) await sdk.close();
    }
  });

  it('refuses heartbeats from new instances with 429 once it holds as many as it may', async () => {
    const r = await relay({
      sdkHeartbeats: { limit: 1, firstDelayMs: 60_000, intervalSeconds: 60 },
    });
    const send = (id: string) =>
      fetch(`${r.url}/sdk/v1/heartbeat`, {
        method: 'POST',
        headers: { ...bearer(serverKey), 'content-type': 'application/json' },
        body: JSON.stringify({
          instances: [
            {
              id,
              sdk: 'go',
              version: '0.1.0',
              connection: 'poll',
              rulesetVersion: 1,
              startedAt: 1,
            },
          ],
        }),
      });
    expect((await send('held-instance')).status).toBe(202);
    const full = await send('new-instance');
    expect(full.status).toBe(429);
    expect(full.headers.get('retry-after')).toBe('60');
    // The instance it holds can still report.
    expect((await send('held-instance')).status).toBe(202);
    expect(r.heartbeats.stats.refused).toBe(1);
  });

  it('keeps heartbeats through an upstream outage and delivers them once it is back', async () => {
    const proxy = await cuttableProxy(serverUrl);
    try {
      const r = await relay(
        { sdkHeartbeats: { limit: 1000, firstDelayMs: 60_000, intervalSeconds: 60 } },
        proxy.url,
      );
      expect(
        (await fetch(`${r.url}/sdk/v1/environment`, { headers: bearer(clientKey) })).status,
      ).toBe(200);
      proxy.cut();
      const beat = await fetch(`${r.url}/sdk/v1/heartbeat`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({
          instances: [
            {
              id: 'through-outage',
              sdk: 'browser',
              version: '0.1.0',
              connection: 'poll',
              rulesetVersion: null,
              startedAt: Date.now(),
            },
          ],
        }),
      });
      expect(beat.status).toBe(202);
      await r.heartbeats.flush(true);
      expect(r.heartbeats.stats.requests.retry).toBe(1);
      expect(r.heartbeats.size).toBe(1);

      proxy.restore();
      await r.heartbeats.flush(true);
      expect(r.heartbeats.stats.requests.delivered).toBe(1);
      const list = await admin.request('GET', `${P}/environments/production/sdk-instances`);
      expect(list.json<{ instances: { id: string }[] }>().instances.map((i) => i.id)).toContain(
        'through-outage',
      );
    } finally {
      proxy.cut();
      await proxy.close();
    }
  });

  it('drops heartbeats held for a key the upstream revokes', async () => {
    const key = await newKey('client');
    const r = await relay({
      sdkHeartbeats: { limit: 1000, firstDelayMs: 60_000, intervalSeconds: 60 },
    });
    const beat = await fetch(`${r.url}/sdk/v1/heartbeat`, {
      method: 'POST',
      headers: { ...bearer(key.secret), 'content-type': 'application/json' },
      body: JSON.stringify({
        instances: [
          {
            id: 'revoked-key-tab',
            sdk: 'browser',
            version: '0.1.0',
            connection: 'poll',
            rulesetVersion: null,
            startedAt: Date.now(),
          },
        ],
      }),
    });
    expect(beat.status).toBe(202);
    expect(r.heartbeats.size).toBe(1);
    const revoked = await admin.request('DELETE', `${KEYS}/${key.id}`);
    expect(revoked.statusCode, revoked.body).toBeLessThan(300);
    // The upstream refuses the batch, and the collector drops it rather than retry.
    await r.heartbeats.flush(true);
    expect(r.heartbeats.stats.requests.refused).toBe(1);
    expect(r.heartbeats.size).toBe(0);
  });

  it('checks each key upstream once, refuses bad ones from its cache, and enforces key kinds', async () => {
    const r = await relay();
    const unknown = `fss_${'z'.repeat(43)}`;
    const answers = await Promise.all(
      Array.from({ length: 200 }, () =>
        fetch(`${r.url}/sdk/v1/stream`, { headers: bearer(unknown) }).then((res) => res.status),
      ),
    );
    expect(new Set(answers)).toEqual(new Set([401]));
    expect(r.keys.stats.lookups).toBe(1);
    expect((await fetch(`${r.url}/sdk/v1/stream`)).status).toBe(401);
    expect((await fetch(`${r.url}/sdk/v1/stream`, { headers: bearer('nonsense') })).status).toBe(
      401,
    );
    // Server keys never go in a query string, and client keys never get rules.
    expect((await fetch(`${r.url}/sdk/v1/client-stream?key=${serverKey}`)).status).toBe(401);
    expect((await fetch(`${r.url}/sdk/v1/ruleset`, { headers: bearer(clientKey) })).status).toBe(
      403,
    );
    expect(
      (await fetch(`${r.url}/sdk/v1/client-stream`, { headers: bearer(serverKey) })).status,
    ).toBe(403);
    const env = await fetch(`${r.url}/sdk/v1/environment`, { headers: bearer(clientKey) });
    expect(await env.json()).toEqual({
      project: 'default',
      environment: 'production',
      keyKind: 'client',
      protected: false,
    });
    expect(r.keys.stats.lookups).toBe(3);
  });

  it('closes the streams of a key revoked upstream within one sweep, and moves its subscription to another key', async () => {
    const r = await relay();
    const doomed = await newKey('server');
    const spare = await newKey('server');
    const s = await openStream(`${r.url}/sdk/v1/stream`, bearer(doomed.secret));
    await s.next((e) => e.event === 'put');
    const other = await openStream(`${r.url}/sdk/v1/stream`, bearer(spare.secret));
    await other.next((e) => e.event === 'put');
    await admin.request('DELETE', `${KEYS}/${doomed.id}`);
    await r.sweep();
    await s.ended;
    expect(logs.some((l) => l.includes('upstream no longer accepts a key'))).toBe(true);
    expect((await fetch(`${r.url}/sdk/v1/stream`, { headers: bearer(doomed.secret) })).status).toBe(
      401,
    );
    // The environment's subscription went on with the other key, so changes still arrive.
    await kill('checkout', false);
    await other.next((e) => e.event === 'patch');
    other.close();

    await admin.request('DELETE', `${KEYS}/${spare.id}`);
    // A relay that holds no other key for an environment stops following it.
    const lone = await relay();
    const third = await newKey('server');
    const st = await openStream(`${lone.url}/sdk/v1/stream`, bearer(third.secret));
    await st.next((e) => e.event === 'put');
    await admin.request('DELETE', `${KEYS}/${third.id}`);
    await kill('checkout', true);
    await lone.sweep();
    await st.ended;
    await vi.waitFor(() => {
      expect(lone.feeds.size).toBe(0);
    });
  });

  it('keeps serving while the server is unreachable and catches up when it is back', async () => {
    const proxy = await cuttableProxy(serverUrl);
    try {
      const r = await relay({ upstreamIdleMs: 1500 }, proxy.url);
      const s = await openStream(`${r.url}/sdk/v1/stream`, bearer(serverKey));
      const putEvent = await s.next((e) => e.event === 'put');
      const evaluate = () =>
        fetch(`${r.url}/sdk/v1/evaluate`, {
          method: 'POST',
          headers: { ...bearer(clientKey), 'content-type': 'application/json' },
          body: JSON.stringify({ context: { key: 'u2' } }),
        });
      expect((await evaluate()).status).toBe(200);

      proxy.cut();
      await kill('banner', true);
      await kill('banner', false);
      // Known keys keep working from the cache, and so do streams and answers.
      expect((await evaluate()).status).toBe(200);
      const fresh = await openStream(`${r.url}/sdk/v1/stream`, bearer(serverKey));
      expect((await fresh.next((e) => e.event === 'put')).id).toBe(putEvent.id);
      fresh.close();
      // A key the relay has never seen can't be checked.
      const unseen = await newKey('server');
      const res = await fetch(`${r.url}/sdk/v1/ruleset`, { headers: bearer(unseen.secret) });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');

      proxy.restore();
      // The feed resumes from its last version and passes on exactly the missed patches.
      const a = await s.next((e) => e.event === 'patch', 10_000);
      const b = await s.next((e) => e.event === 'patch' && e !== a, 10_000);
      expect([Number(a.id), Number(b.id)]).toEqual([
        Number(putEvent.id) + 1,
        Number(putEvent.id) + 2,
      ]);
      expect(s.events.filter((e) => e.event === 'put')).toHaveLength(1);
      s.close();
    } finally {
      proxy.cut();
      await proxy.close();
    }
  });

  it('subscribes configured keys at start, reports readiness and metrics, and drops idle environments', async () => {
    const dev = await newKey('server', 'development');
    let clock = Date.now();
    const config = {
      ...loadConfig({
        FLAGSHIP_UPSTREAM_URL: serverUrl,
        FLAGSHIP_PORT: '0',
        FLAGSHIP_HOST: '127.0.0.1',
        FLAGSHIP_RELAY_SERVER_KEYS: `${serverKey}, fss_${'q'.repeat(43)}`,
        FLAGSHIP_MAX_STREAMS: '2',
      }),
    };
    const r = await startRelay(config, { logger: createLogger('silent'), now: () => clock });
    relays.push(r);
    expect([...r.feeds.keys()]).toEqual(['default/production']);
    await vi.waitFor(async () => {
      expect((await fetch(`${r.url}/readyz`)).status).toBe(200);
    });
    expect(await (await fetch(`${r.url}/healthz`)).json()).toEqual({ status: 'ok' });

    // Development is followed on first use, and dropped once idle; production is pinned.
    expect((await fetch(`${r.url}/sdk/v1/ruleset`, { headers: bearer(dev.secret) })).status).toBe(
      200,
    );
    const a = await openStream(`${r.url}/sdk/v1/stream`, bearer(serverKey));
    const b = await openStream(`${r.url}/sdk/v1/stream`, bearer(dev.secret));
    await a.next((e) => e.event === 'put');
    await b.next((e) => e.event === 'put');
    const full = await fetch(`${r.url}/sdk/v1/stream`, { headers: bearer(serverKey) });
    expect(full.status).toBe(429);

    const metrics = await (await fetch(`${r.url}/metrics`)).text();
    expect(metrics).toContain('flagship_sse_connections{kind="server"} 2');
    expect(metrics).toContain('flagship_relay_environments 2');
    expect(metrics).toContain('flagship_relay_upstream_connected 2');
    b.close();
    await vi.waitFor(() => {
      expect(r.hub.connections).toBe(1);
    });
    clock += 301_000;
    await r.sweep();
    expect([...r.feeds.keys()]).toEqual(['default/production']);
    a.close();

    const pre = await fetch(`${r.url}/sdk/v1/ruleset`, { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toContain('last-event-id');
    expect((await fetch(`${r.url}/nowhere`)).status).toBe(404);
  });

  it('refuses a bad configuration with every problem listed', () => {
    expect(() =>
      loadConfig({ FLAGSHIP_UPSTREAM_URL: 'ftp://x', FLAGSHIP_RELAY_SERVER_KEYS: 'fsc_x' }),
    ).toThrow(/FLAGSHIP_UPSTREAM_URL[\s\S]*FLAGSHIP_RELAY_SERVER_KEYS/);
    const c = loadConfig({ FLAGSHIP_UPSTREAM_URL: 'https://flags.example.com/' });
    expect(c.upstream).toBe('https://flags.example.com');
    expect(c.port).toBe(8090);
    expect(c.serverKeys).toEqual([]);
    expect(c.bundle).toBeUndefined();
    expect(c.eventBuffer).toBeUndefined();
    expect(() =>
      loadConfig({ FLAGSHIP_UPSTREAM_URL: 'https://x', FLAGSHIP_RELAY_BUNDLE: '/b.json' }),
    ).toThrow(/FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY: is required/);
    const full = loadConfig({
      FLAGSHIP_UPSTREAM_URL: 'https://x',
      FLAGSHIP_RELAY_BUNDLE: '/b.json',
      FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY: 'A'.repeat(43),
      FLAGSHIP_RELAY_EVENT_BUFFER_DIR: '/var/lib/relay/events',
      FLAGSHIP_RELAY_EVENT_BUFFER_MAX_MB: '8',
    });
    expect(full.bundle).toEqual({ file: '/b.json', publicKey: 'A'.repeat(43) });
    expect(full.eventBuffer).toEqual({
      dir: '/var/lib/relay/events',
      maxBytes: 8 * 1024 * 1024,
      maxAgeMs: 24 * 3_600_000,
    });
  });
});

describe('relay offline', () => {
  let dir: string;
  const bundleKeys = generateBundleKeys();

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'flagship-relay-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const makeBundle = async (file: string, keys: string[]) => {
    const out: string[] = [];
    const code = await bundleCli(
      ['create', file],
      {
        FLAGSHIP_UPSTREAM_URL: serverUrl,
        FLAGSHIP_RELAY_BUNDLE_KEYS: keys.join(','),
        FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY: bundleKeys.signingKey,
      },
      { out: (t) => out.push(t), err: (t) => out.push(t) },
    );
    expect(code, out.join('')).toBe(0);
    return out.join('');
  };

  const exposures = async (variant: string) => {
    await t.app.exposures.flush();
    const res = await admin.request(
      'GET',
      `${P}/flags/checkout/exposures?environment=production&hours=2`,
    );
    const totals = res.json<{ totals: { variant: string; count: number }[] }>().totals;
    return totals.find((x) => x.variant === variant)?.count ?? 0;
  };

  it('starts from a signed bundle with the server unreachable, then catches up from its version', async () => {
    const file = path.join(dir, 'bundle.json');
    const summary = await makeBundle(file, [serverKey, clientKey]);
    expect(summary).toMatch(/1 environments, 2 keys/);
    const bundled = JSON.parse(await readFile(file, 'utf8')) as { payload: string };
    // Keys are in the bundle only as hashes.
    expect(Buffer.from(bundled.payload, 'base64').toString()).not.toContain(serverKey);

    const server = (await (
      await fetch(`${serverUrl}/sdk/v1/ruleset`, { headers: bearer(serverKey) })
    ).json()) as { version: number };
    const proxy = await cuttableProxy(serverUrl);
    proxy.cut();
    try {
      const r = await relay(
        {
          upstreamIdleMs: 1500,
          bundle: { file, publicKey: bundleKeys.publicKey },
          serverKeys: [],
        },
        proxy.url,
      );
      expect(r.bundle?.environments).toHaveLength(1);
      // Ready at once: the bundle's environments are pinned and hold their rulesets.
      expect((await fetch(`${r.url}/readyz`)).status).toBe(200);

      // A client key works before any server key has been seen, from the bundle alone.
      const evaluated = await fetch(`${r.url}/sdk/v1/evaluate`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({ context: { key: 'u-offline' } }),
      });
      expect(evaluated.status).toBe(200);
      const fromServer = await fetch(`${serverUrl}/sdk/v1/evaluate`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({ context: { key: 'u-offline' } }),
      });
      expect(await evaluated.json()).toEqual(await fromServer.json());

      const ruleset = await fetch(`${r.url}/sdk/v1/ruleset`, { headers: bearer(serverKey) });
      expect(ruleset.status).toBe(200);
      expect(((await ruleset.json()) as { version: number }).version).toBe(server.version);
      const s = await openStream(`${r.url}/sdk/v1/stream`, bearer(serverKey));
      expect(Number((await s.next((e) => e.event === 'put')).id)).toBe(server.version);

      // Keys outside the bundle still can't be checked.
      const unseen = await newKey('client');
      const refused = await fetch(`${r.url}/sdk/v1/environment`, {
        headers: bearer(unseen.secret),
      });
      expect(refused.status).toBe(503);
      const metrics = await (await fetch(`${r.url}/metrics`)).text();
      expect(metrics).toMatch(/flagship_relay_key_checks_total\{result="bundle"\} 2/);

      // The server comes back: the feed asks for the changes since the bundle's version.
      await kill('banner', true);
      proxy.restore();
      const patch = await s.next((e) => e.event === 'patch', 10_000);
      expect(Number(patch.id)).toBe(server.version + 1);
      expect(s.events.filter((e) => e.event === 'put')).toHaveLength(1);
      s.close();
      await kill('banner', false);
    } finally {
      proxy.cut();
      await proxy.close();
    }
  });

  it('refuses to start from a bundle that was edited, or signed with another key', async () => {
    const file = path.join(dir, 'edited.json');
    await makeBundle(file, [serverKey]);
    const original = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    const payload = Buffer.from(original.payload ?? '', 'base64')
      .toString()
      .replace('"protected":false', '"protected":true');
    await writeFile(
      file,
      JSON.stringify({ ...original, payload: Buffer.from(payload).toString('base64') }),
    );
    await expect(relay({ bundle: { file, publicKey: bundleKeys.publicKey } })).rejects.toThrow(
      BundleError,
    );
    await makeBundle(file, [serverKey]);
    await expect(
      relay({ bundle: { file, publicKey: generateBundleKeys().publicKey } }),
    ).rejects.toThrow(/signed with key/);
    // A bundle with only a client key for an environment can't hold its ruleset.
    const out: string[] = [];
    const code = await bundleCli(
      ['create', file],
      {
        FLAGSHIP_UPSTREAM_URL: serverUrl,
        FLAGSHIP_RELAY_BUNDLE_KEYS: clientKey,
        FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY: bundleKeys.signingKey,
      },
      { out: (x) => out.push(x), err: (x) => out.push(x) },
    );
    expect(code).toBe(1);
    expect(out.join('')).toMatch(/has only client keys/);
  });

  it('refuses events with 503 while the server is down and no buffer is configured', async () => {
    const proxy = await cuttableProxy(serverUrl);
    try {
      const r = await relay({}, proxy.url);
      expect(
        (await fetch(`${r.url}/sdk/v1/environment`, { headers: bearer(clientKey) })).status,
      ).toBe(200);
      proxy.cut();
      const res = await fetch(`${r.url}/sdk/v1/events`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({ events: [{ flag: 'checkout', variant: 'nobuffer', count: 1 }] }),
      });
      expect(res.status).toBe(503);
    } finally {
      proxy.cut();
      await proxy.close();
    }
  });

  it('answers 503 to a context catalog report while the server is down', async () => {
    const proxy = await cuttableProxy(serverUrl);
    try {
      const r = await relay({}, proxy.url);
      expect(
        (await fetch(`${r.url}/sdk/v1/environment`, { headers: bearer(clientKey) })).status,
      ).toBe(200);
      proxy.cut();
      const res = await fetch(`${r.url}/sdk/v1/contexts`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({
          kinds: [{ kind: 'user', attributes: [{ name: 'plan', types: ['string'] }] }],
        }),
      });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
    } finally {
      proxy.cut();
      await proxy.close();
    }
  });

  it('buffers events on disk through an outage and a restart, and delivers each once', async () => {
    const buffered = path.join(dir, 'events');
    const eventBuffer = { dir: buffered, maxBytes: 1024 * 1024, maxAgeMs: 3_600_000 };
    const proxy = await cuttableProxy(serverUrl);
    const before = await exposures('buffered');
    const post = (url: string, count: number, key = clientKey) =>
      fetch(`${url}/sdk/v1/events?key=${key}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ events: [{ flag: 'checkout', variant: 'buffered', count }] }),
      });
    try {
      const first = await relay({ eventBuffer, eventRetryMs: 60_000 }, proxy.url);
      // The key is checked while the server is up, and events pass straight through.
      expect((await post(first.url, 1)).status).toBe(202);
      await vi.waitFor(async () => {
        expect(await exposures('buffered')).toBe(before + 1);
      });

      proxy.cut();
      const a = await post(first.url, 2);
      expect(a.status).toBe(202);
      expect(await a.json()).toEqual({ accepted: 1, dropped: 0 });
      expect((await post(first.url, 4)).status).toBe(202);
      // Not something the server would take: refused now rather than buffered.
      const bad = await fetch(`${first.url}/sdk/v1/events`, {
        method: 'POST',
        headers: { ...bearer(clientKey), 'content-type': 'application/json' },
        body: JSON.stringify({ events: [] }),
      });
      expect(bad.status).toBe(400);
      expect(first.eventBuffer?.pending).toBe(2);
      // Still down: the drain stops at the first record and keeps it.
      await first.drainEvents();
      expect(first.eventBuffer?.pending).toBe(2);
      const metrics = await (await fetch(`${first.url}/metrics`)).text();
      expect(metrics).toContain('flagship_relay_events_total{result="buffered"} 2');
      expect(metrics).toContain('flagship_relay_events_buffered 2');
      await first.close();

      // A new relay on the same directory, with the server back.
      proxy.restore();
      const second = await relay({ eventBuffer, eventRetryMs: 60_000 }, proxy.url);
      expect(second.eventBuffer?.pending).toBe(2);
      // It has not seen the key since the restart, so the records wait for it.
      await second.drainEvents();
      expect(second.eventBuffer?.pending).toBe(2);
      expect(await exposures('buffered')).toBe(before + 1);
      // New events queue behind the buffered ones, and the SDK's key comes back with them.
      expect((await post(second.url, 8)).status).toBe(202);
      await second.drainEvents();
      expect(second.eventBuffer?.pending).toBe(0);
      expect(await exposures('buffered')).toBe(before + 1 + 2 + 4 + 8);
      const after = await (await fetch(`${second.url}/metrics`)).text();
      expect(after).toContain('flagship_relay_events_total{result="replayed"} 3');
      // Passing straight through again.
      expect((await post(second.url, 16)).status).toBe(202);
      expect(second.eventBuffer?.pending).toBe(0);
      expect(await exposures('buffered')).toBe(before + 31);
    } finally {
      proxy.cut();
      await proxy.close();
    }
  });
});

describe('large segment membership files through the relay', () => {
  it('fetches the files a ruleset names ahead of SDKs and serves them while the upstream is down', async () => {
    const seg = await admin.request('POST', `${P}/environments/production/segments`, {
      key: 'big-testers',
      name: 'big-testers',
      included: [],
      excluded: [],
      rules: [],
    });
    expect(seg.statusCode, seg.body).toBe(201);
    const flag = await admin.request('POST', `${P}/flags`, {
      key: 'big-beta',
      name: 'big-beta',
      type: 'boolean',
    });
    expect(flag.statusCode, flag.body).toBe(201);
    const targeting = await admin.request('PUT', `${P}/flags/big-beta/environments/production`, {
      version: 1,
      enabled: true,
      offVariant: 'off',
      prerequisites: [],
      rules: [
        {
          id: 'big',
          clauses: [{ operator: 'inSegment', segments: ['big-testers'] }],
          serve: { variant: 'on' },
        },
      ],
      fallthrough: { variant: 'off' },
    });
    expect(targeting.statusCode, targeting.body).toBe(200);

    const proxy = await cuttableProxy(serverUrl);
    try {
      const r = await relay({ serverKeys: [serverKey] }, proxy.url);
      const keys = Array.from({ length: 20_000 }, (_, i) => `member-${i}`).join('\n');
      const uploaded = await admin.request(
        'PUT',
        `${P}/environments/production/segments/big-testers/members?version=${seg.json<{ version: number }>().version}`,
        keys,
        { headers: { 'content-type': 'text/plain' } },
      );
      expect(uploaded.statusCode, uploaded.body).toBe(200);
      const { sha256 } = uploaded.json<{ memberFile: { sha256: string } }>().memberFile;

      // The relay fetched the file when its feed brought the segment change.
      await vi.waitFor(() => {
        expect(r.segmentFiles.holds(`default/production`, sha256)).toBe(true);
      });
      await r.segmentFilesSettled();
      expect(r.segmentFiles.stats.fetched).toBe(1);
      expect(r.segmentFiles.bytes).toBe(16 + 20_000 * 8);

      const direct = await fetch(`${serverUrl}/sdk/v1/segment-files/${sha256}`, {
        headers: bearer(serverKey),
      });
      const relayed = await fetch(`${r.url}/sdk/v1/segment-files/${sha256}`, {
        headers: bearer(serverKey),
      });
      expect(relayed.status).toBe(200);
      expect(relayed.headers.get('etag')).toBe(`"${sha256}"`);
      expect(relayed.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      expect(Buffer.from(await relayed.arrayBuffer())).toEqual(
        Buffer.from(await direct.arrayBuffer()),
      );
      const again = await fetch(`${r.url}/sdk/v1/segment-files/${sha256}`, {
        headers: { ...bearer(serverKey), 'if-none-match': `"${sha256}"` },
      });
      expect(again.status).toBe(304);

      // Client keys never get files, other environments' keys don't get this one,
      // and a hash is checked before anything is asked upstream.
      expect(
        (await fetch(`${r.url}/sdk/v1/segment-files/${sha256}`, { headers: bearer(clientKey) }))
          .status,
      ).toBe(403);
      const devKey = (await newKey('server', 'development')).secret;
      expect(
        (await fetch(`${r.url}/sdk/v1/segment-files/${sha256}`, { headers: bearer(devKey) }))
          .status,
      ).toBe(404);
      expect(
        (await fetch(`${r.url}/sdk/v1/segment-files/NOT-A-HASH`, { headers: bearer(serverKey) }))
          .status,
      ).toBe(400);

      // An SDK that starts while the upstream is down gets the file from the relay.
      proxy.cut();
      const sdk = new FlagshipClient({
        sdkKey: serverKey,
        baseUrl: r.url,
        sendExposures: false,
        sendHeartbeats: false,
        sendContextCatalog: false,
      });
      try {
        expect(await sdk.ready(5000)).toBe(true);
        expect(sdk.segmentFiles).toBe(1);
        expect(sdk.boolVariation('big-beta', { key: 'member-19999' }, false)).toBe(true);
        expect(sdk.boolVariation('big-beta', { key: 'member-20000' }, false)).toBe(false);
      } finally {
        await sdk.close();
      }
      const metrics = await (await fetch(`${r.url}/metrics`)).text();
      expect(metrics).toMatch(/flagship_relay_segment_files_total\{result="cached"\} [1-9]/);
      expect(metrics).toContain(`flagship_relay_segment_file_cache_bytes ${16 + 20_000 * 8}`);

      // A file it does not hold can't be had while the upstream is down.
      const other = await fetch(`${r.url}/sdk/v1/segment-files/${'0'.repeat(64)}`, {
        headers: bearer(serverKey),
      });
      expect(other.status).toBe(503);
    } finally {
      proxy.restore();
      await proxy.close();
    }
  });
});
