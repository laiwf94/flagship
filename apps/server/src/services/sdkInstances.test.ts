import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, type Client } from '../../test/session.js';
import { createLogger } from '../log.js';
import { createMetrics } from '../metrics.js';
import {
  pruneSdkInstances,
  RULESET_LAG_GRACE_MS,
  SdkInstanceQueue,
  sdkInstanceWriter,
  type Heartbeat,
  type InstanceRow,
  type SdkInstanceList,
} from './sdkInstances.js';

let t: TestApp;
let admin: Client;
let serverKey: string;
let clientKey: string;
let developmentKey: string;
/** Moves the app's clock; ruleset changes are stamped by Postgres at real time. */
let offset = 0;
const now = () => new Date(Date.now() + offset);

const P = '/api/projects/default';
const LIST = `${P}/environments/production/sdk-instances`;
const HEARTBEAT_SECONDS = 20;
const STALE_MS = 3 * HEARTBEAT_SECONDS * 1000;

let seq = 0;
function beat(over: Partial<Heartbeat> = {}): Heartbeat {
  seq += 1;
  return {
    id: `inst-${String(seq).padStart(4, '0')}`,
    sdk: 'node',
    version: '0.1.0',
    runtime: 'node 22.12.0',
    connection: 'stream',
    rulesetVersion: null,
    startedAt: now().getTime() - 1000,
    ...over,
  };
}

const send = (instances: unknown, key = serverKey, query = '') =>
  t.app.server.inject({
    method: 'POST',
    url: `/sdk/v1/heartbeat${query}`,
    headers: query === '' ? { authorization: `Bearer ${key}` } : {},
    payload: { instances },
  });

async function list(url = LIST): Promise<SdkInstanceList> {
  const res = await admin.request('GET', url);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

async function heartbeats(result: string): Promise<number> {
  const res = await t.app.server.inject({ url: '/metrics', remoteAddress: '127.0.0.1' });
  const m = new RegExp(`flagship_sdk_heartbeats_total\\{result="${result}"\\} (\\d+)`).exec(
    res.body,
  );
  return m === null ? 0 : Number(m[1]);
}

async function version(): Promise<number> {
  return (await list()).rulesetVersion;
}

beforeAll(async () => {
  t = await testApp(
    {
      bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
      eventsQueueLimit: 6,
      eventsFlushMs: 3_600_000,
      sdkHeartbeatSeconds: HEARTBEAT_SECONDS,
    },
    { now },
  );
  admin = await signIn(t.app.server, 'root@example.com');
  const keys = `${P}/environments/production/api-keys`;
  serverKey = (await admin.request('POST', keys, { kind: 'server', name: 'svc' })).json().secret;
  clientKey = (await admin.request('POST', keys, { kind: 'client', name: 'web' })).json().secret;
  developmentKey = (
    await admin.request('POST', `${P}/environments/development/api-keys`, {
      kind: 'server',
      name: 'stg',
    })
  ).json().secret;
});
afterAll(() => t.close());

beforeEach(async () => {
  offset = 0;
  await t.app.instances.flush();
  await t.db.deleteFrom('sdk_instances').execute();
});

describe('POST /sdk/v1/heartbeat', () => {
  it('accepts a heartbeat from a server or client key and answers with the interval', async () => {
    const res = await send([beat()]);
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ accepted: 1, intervalSeconds: HEARTBEAT_SECONDS });
    expect(res.headers['access-control-allow-origin']).toBe('*');
    // Browsers may send it with the client key in the query, as a beacon.
    const beacon = await send([beat({ sdk: 'browser' })], clientKey, `?key=${clientKey}`);
    expect(beacon.statusCode, beacon.body).toBe(202);
    const { instances } = await list();
    expect(instances.map((i) => [i.sdk, i.keyKind]).sort()).toEqual([
      ['browser', 'client'],
      ['node', 'server'],
    ]);
  });

  it('refuses requests without a valid key, and bodies that are not heartbeats', async () => {
    const noKey = await t.app.server.inject({
      method: 'POST',
      url: '/sdk/v1/heartbeat',
      payload: { instances: [beat()] },
    });
    expect(noKey.statusCode).toBe(401);
    // A server key is never accepted from the query string.
    expect((await send([beat()], serverKey, `?key=${serverKey}`)).statusCode).toBe(401);
    const bad: unknown[] = [
      [],
      [beat({ id: 'short' })],
      [beat({ sdk: 'Node' })],
      [beat({ version: '' })],
      [beat({ runtime: 'node\n22' })],
      [{ ...beat(), connection: 'carrier-pigeon' }],
      [beat({ rulesetVersion: -1 })],
      [{ ...beat(), extra: true }],
      [beat({ id: 'same-id-1' }), beat({ id: 'same-id-1' })],
      Array.from({ length: 501 }, () => beat()),
    ];
    for (const body of bad) {
      const res = await send(body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 200)).toBe(400);
      expect(res.json().error.code).toBe('invalid_argument');
    }
    expect(t.app.instances.size).toBe(0);
  });

  it('holds one row per instance however often it beats, and refuses new instances when full', async () => {
    const accepted = await heartbeats('accepted');
    const refused = await heartbeats('refused');
    const a = beat();
    for (let i = 0; i < 5; i++) {
      expect((await send([{ ...a, rulesetVersion: i }])).statusCode).toBe(202);
    }
    expect(t.app.instances.size).toBe(1);
    const five = Array.from({ length: 5 }, () => beat());
    expect((await send(five)).statusCode).toBe(202);
    expect(t.app.instances.size).toBe(6);
    const over = await send([beat()]);
    expect(over.statusCode).toBe(429);
    expect(over.headers['retry-after']).toBe(String(HEARTBEAT_SECONDS));
    // Instances already held still report while the queue is full.
    expect((await send([{ ...a, rulesetVersion: 9 }])).statusCode).toBe(202);
    await t.app.instances.flush();
    expect(t.app.instances.size).toBe(0);
    const rows = await t.db.selectFrom('sdk_instances').selectAll().execute();
    expect(rows).toHaveLength(6);
    expect(rows.find((r) => r.instance_id === a.id)?.ruleset_version).toBe(9);

    const metrics = await t.app.server.inject({ url: '/metrics', remoteAddress: '127.0.0.1' });
    expect((await heartbeats('accepted')) - accepted).toBe(11);
    expect((await heartbeats('refused')) - refused).toBe(1);
    expect(metrics.body).toContain('flagship_sdk_instance_queue_entries 0');
    expect(metrics.body).toMatch(
      /flagship_ingest_flush_duration_seconds_count\{queue="sdk_instances",result="ok"\} \d+/,
    );
  });
});

describe('GET /api/projects/:project/environments/:environment/sdk-instances', () => {
  it('lists instances most recently seen first, merging heartbeats not written yet', async () => {
    const old = beat({ sdk: 'go', version: '0.1.0', runtime: 'go1.24.1', connection: 'poll' });
    expect((await send([old])).statusCode).toBe(202);
    await t.app.instances.flush();
    offset = 5000;
    const fresh = beat();
    expect((await send([fresh])).statusCode).toBe(202);
    const before = await list();
    expect(before.instances.map((i) => i.id)).toEqual([fresh.id, old.id]);
    expect(before.instances[1]).toMatchObject({
      sdk: 'go',
      version: '0.1.0',
      runtime: 'go1.24.1',
      keyKind: 'server',
      connection: 'poll',
      state: 'connected',
    });
    // The pending heartbeat of a stored instance wins, and its first sighting is kept.
    offset = 9000;
    expect((await send([{ ...old, rulesetVersion: 0 }])).statusCode).toBe(202);
    const merged = await list();
    const o = merged.instances[0];
    expect(o?.id).toBe(old.id);
    expect(o?.rulesetVersion).toBe(0);
    expect(Date.parse(o?.lastSeenAt ?? '') - Date.parse(o?.firstSeenAt ?? '')).toBeGreaterThan(
      8000,
    );
    await t.app.instances.flush();
    expect((await list()).instances).toEqual(merged.instances);
    // Another environment's instances are not listed.
    expect((await send([beat()], developmentKey)).statusCode).toBe(202);
    expect((await list()).instances).toHaveLength(2);
    expect((await list(`${P}/environments/development/sdk-instances`)).instances).toHaveLength(1);
  });

  it('marks an instance stale after three missed heartbeats', async () => {
    const a = beat({ rulesetVersion: await version() });
    expect((await send([a])).statusCode).toBe(202);
    offset = STALE_MS - 1000;
    let view = await list();
    expect(view.staleAfterSeconds).toBe(STALE_MS / 1000);
    expect(view.instances[0]?.state).toBe('connected');
    expect(view.summary).toMatchObject({ connected: 1, stale: 0 });
    offset = STALE_MS + 1000;
    view = await list();
    expect(view.instances[0]?.state).toBe('stale');
    expect(view.summary).toMatchObject({ connected: 0, stale: 1 });
    // A stopped app's instance never comes back; a restart is a new instance.
    expect((await send([beat({ rulesetVersion: await version() })])).statusCode).toBe(202);
    view = await list();
    expect(view.instances.map((i) => i.state)).toEqual(['connected', 'stale']);
  });

  it('marks instances behind the current ruleset once the grace period has passed', async () => {
    const v0 = await version();
    const created = await admin.request('POST', `${P}/flags`, {
      key: `lag-${seq}`,
      name: 'lag',
      type: 'boolean',
    });
    expect(created.statusCode, created.body).toBe(201);
    const v1 = await version();
    expect(v1).toBeGreaterThan(v0);

    const current = beat({ rulesetVersion: v1 });
    const behind = beat({ rulesetVersion: v0 });
    const none = beat({ rulesetVersion: null });
    expect((await send([current, behind, none])).statusCode).toBe(202);
    let byId = new Map((await list()).instances.map((i) => [i.id, i]));
    expect(byId.get(current.id)).toMatchObject({ rulesetBehind: 0, rulesetLagging: false });
    // Just after the change, an older version may still be on its way out.
    expect(byId.get(behind.id)).toMatchObject({ rulesetBehind: v1 - v0, rulesetLagging: false });
    expect(byId.get(none.id)).toMatchObject({ rulesetBehind: v1, rulesetLagging: false });

    offset = RULESET_LAG_GRACE_MS + 5000;
    expect((await send([current, behind, none])).statusCode).toBe(202);
    const view = await list();
    byId = new Map(view.instances.map((i) => [i.id, i]));
    expect(byId.get(current.id)?.rulesetLagging).toBe(false);
    expect(byId.get(behind.id)?.rulesetLagging).toBe(true);
    // Still without a ruleset a minute after starting.
    expect(byId.get(none.id)?.rulesetLagging).toBe(true);
    expect(view.summary.rulesetLagging).toBe(2);

    // With the change history pruned past its version, a lagging instance is still caught.
    await t.db.deleteFrom('ruleset_changes').execute();
    offset = 0;
    const ancient = beat({ rulesetVersion: v0 });
    expect((await send([ancient])).statusCode).toBe(202);
    expect((await list()).instances.find((i) => i.id === ancient.id)?.rulesetLagging).toBe(true);
  });

  it('marks instances running an older SDK than the newest connected one', async () => {
    const v = await version();
    const beats = [
      beat({ sdk: 'node', version: '0.9.0', rulesetVersion: v }),
      beat({ sdk: 'node', version: '0.10.0', rulesetVersion: v }),
      beat({ sdk: 'node', version: '0.10.0-rc.1', rulesetVersion: v }),
      beat({ sdk: 'go', version: 'v0.2.0', rulesetVersion: v }),
      beat({ sdk: 'go', version: 'devel', rulesetVersion: v }),
    ];
    expect((await send(beats)).statusCode).toBe(202);
    const view = await list();
    expect(view.latestVersions).toEqual({ node: '0.10.0', go: 'v0.2.0' });
    const outdated = view.instances.filter((i) => i.sdkOutdated).map((i) => i.version);
    expect(outdated.sort()).toEqual(['0.10.0-rc.1', '0.9.0']);
    expect(view.summary.sdkOutdated).toBe(2);

    // A stale instance's newer version doesn't make connected ones outdated.
    await t.app.instances.flush();
    offset = STALE_MS + 1000;
    expect((await send([beat({ version: '0.9.0', rulesetVersion: v })])).statusCode).toBe(202);
    const later = await list();
    expect(later.latestVersions).toEqual({ node: '0.9.0' });
  });

  it('leaves out the oldest past the limit, and needs a known project and environment', async () => {
    for (let i = 0; i < 3; i++) {
      offset = i * 1000;
      expect((await send([beat()])).statusCode).toBe(202);
    }
    const view = await list(`${LIST}?limit=2`);
    expect(view.instances).toHaveLength(2);
    expect(view.truncated).toBe(true);
    expect((await list()).truncated).toBe(false);
    expect((await admin.request('GET', `${LIST}?limit=0`)).statusCode).toBe(400);
    expect((await admin.request('GET', `${P}/environments/nowhere/sdk-instances`)).statusCode).toBe(
      404,
    );
  });
});

describe('SdkInstanceQueue', () => {
  const row = (over: Partial<InstanceRow>): Heartbeat => ({
    id: over.instanceId ?? 'instance-1',
    sdk: 'node',
    version: '1.0.0',
    connection: 'stream',
    rulesetVersion: over.rulesetVersion ?? 1,
    startedAt: 0,
  });

  it('puts rows back after a failed write unless a newer heartbeat came meanwhile', async () => {
    const written: InstanceRow[][] = [];
    let fail = true;
    let clock = new Date('2030-01-01T00:00:00Z');
    let release: () => void = () => undefined;
    const q = new SdkInstanceQueue({
      write: async (rows) => {
        if (fail) {
          await new Promise<void>((r) => {
            release = r;
          });
          throw new Error('down');
        }
        written.push(rows);
      },
      limit: 10,
      flushMs: 60_000,
      metrics: createMetrics(),
      logger: createLogger('fatal'),
      now: () => clock,
    });
    expect(q.offer('env', 'server', [row({ instanceId: 'a-instance', rulesetVersion: 1 })])).toBe(
      true,
    );
    expect(q.offer('env', 'server', [row({ instanceId: 'b-instance', rulesetVersion: 1 })])).toBe(
      true,
    );
    const flushing = q.flush();
    await new Promise((r) => setTimeout(r, 0));
    clock = new Date('2030-01-01T00:01:00Z');
    q.offer('env', 'server', [row({ instanceId: 'a-instance', rulesetVersion: 2 })]);
    release();
    await flushing;
    expect(q.size).toBe(2);
    const a = q.pendingFor('env').find((r) => r.instanceId === 'a-instance');
    expect(a?.rulesetVersion).toBe(2);
    expect(q.pendingFor('other')).toEqual([]);
    fail = false;
    await q.stop();
    expect(q.size).toBe(0);
    expect(written.flat().map((r) => [r.instanceId, r.rulesetVersion])).toEqual([
      ['a-instance', 2],
      ['b-instance', 1],
    ]);
  });

  it('keeps showing rows while a flush writes them', async () => {
    const clock = new Date('2030-01-01T00:00:00Z');
    let release: () => void = () => undefined;
    const q = new SdkInstanceQueue({
      write: () =>
        new Promise<void>((r) => {
          release = r;
        }),
      limit: 10,
      flushMs: 60_000,
      metrics: createMetrics(),
      logger: createLogger('fatal'),
      now: () => clock,
    });
    q.offer('env', 'server', [row({ instanceId: 'a-instance', rulesetVersion: 1 })]);
    q.offer('env', 'server', [row({ instanceId: 'b-instance', rulesetVersion: 1 })]);
    const flushing = q.flush();
    await new Promise((r) => setTimeout(r, 0));
    // The write has the batch, and the table doesn't have it yet.
    expect(q.size).toBe(0);
    q.offer('env', 'server', [row({ instanceId: 'a-instance', rulesetVersion: 2 })]);
    const held = () =>
      q
        .pendingFor('env')
        .map((r) => [r.instanceId, r.rulesetVersion])
        .sort();
    expect(held()).toEqual([
      ['a-instance', 2],
      ['b-instance', 1],
    ]);
    expect(q.pendingFor('other')).toEqual([]);
    release();
    await flushing;
    expect(held()).toEqual([['a-instance', 2]]);
  });

  it('clamps a start time from a clock ahead of ours', () => {
    const clock = new Date('2030-01-01T00:00:00Z');
    const q = new SdkInstanceQueue({
      write: async () => undefined,
      limit: 10,
      flushMs: 60_000,
      metrics: createMetrics(),
      logger: createLogger('fatal'),
      now: () => clock,
    });
    q.offer('env', 'client', [{ ...row({}), startedAt: clock.getTime() + 3_600_000 }]);
    expect(q.pendingFor('env')[0]?.startedAt).toEqual(clock);
    expect(q.pendingFor('env')[0]?.runtime).toBeNull();
  });
});

describe('sdkInstanceWriter and pruneSdkInstances', () => {
  it('never lets an older heartbeat overwrite a newer one, and prunes after the retention', async () => {
    const env = await t.db
      .selectFrom('environments')
      .select('id')
      .where('key', '=', 'production')
      .executeTakeFirstOrThrow();
    const write = sdkInstanceWriter(t.db);
    const at = (iso: string, rulesetVersion: number): InstanceRow => ({
      environmentId: env.id,
      instanceId: 'writer-instance',
      keyKind: 'server',
      sdk: 'node',
      sdkVersion: '1.0.0',
      runtime: null,
      connection: 'stream',
      rulesetVersion,
      startedAt: new Date('2030-01-01T00:00:00Z'),
      seenAt: new Date(iso),
    });
    await write([at('2030-01-01T00:02:00Z', 2)]);
    await write([at('2030-01-01T00:01:00Z', 1)]);
    let stored = await t.db.selectFrom('sdk_instances').selectAll().executeTakeFirstOrThrow();
    expect(stored.ruleset_version).toBe(2);
    await write([at('2030-01-01T00:03:00Z', 3)]);
    stored = await t.db.selectFrom('sdk_instances').selectAll().executeTakeFirstOrThrow();
    expect(stored.ruleset_version).toBe(3);
    expect(stored.first_seen_at).toEqual(new Date('2030-01-01T00:02:00Z'));
    expect(stored.last_seen_at).toEqual(new Date('2030-01-01T00:03:00Z'));

    const prune = pruneSdkInstances(t.db);
    expect(await prune(new Date('2030-01-08T00:02:59Z'))).toBe(0);
    expect(await prune(new Date('2030-01-08T00:03:01Z'))).toBe(1);
    expect(await t.db.selectFrom('sdk_instances').selectAll().execute()).toEqual([]);
  });
});

describe('POST /sdk/v1/heartbeat at the documented size', () => {
  let big: TestApp;
  let key: string;

  beforeAll(async () => {
    big = await testApp({
      bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
      eventsFlushMs: 3_600_000,
    });
    const client = await signIn(big.app.server, 'root@example.com');
    key = (
      await client.request('POST', `${P}/environments/production/api-keys`, {
        kind: 'server',
        name: 'svc',
      })
    ).json().secret;
  });
  afterAll(() => big.close());

  const post = (payload: string) =>
    big.app.server.inject({
      method: 'POST',
      url: '/sdk/v1/heartbeat',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload,
    });

  it('takes 500 instances with every field at its longest', async () => {
    const full = Array.from({ length: 500 }, (_, i) =>
      beat({
        id: `${'i'.repeat(60)}${String(i).padStart(4, '0')}`,
        sdk: 's'.repeat(32),
        version: '9'.repeat(64),
        runtime: 'r'.repeat(64),
        rulesetVersion: Number.MAX_SAFE_INTEGER,
        startedAt: Number.MAX_SAFE_INTEGER,
      }),
    );
    const body = JSON.stringify({ instances: full });
    expect(Buffer.byteLength(body)).toBeGreaterThan(128 * 1024);
    const res = await post(body);
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().accepted).toBe(500);
  });

  it('refuses a body over 256 KiB before parsing it', async () => {
    const res = await post(JSON.stringify({ instances: [], padding: 'x'.repeat(256 * 1024) }));
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
  });
});
