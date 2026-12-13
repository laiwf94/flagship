import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { Ruleset } from '@flagship/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../app.js';
import { createDatabase, type Db } from '../db/database.js';
import { createLogger } from '../log.js';
import { createMetrics } from '../metrics.js';
import { checksumOf } from '../services/rulesets.js';
import type { Sink } from '../streaming/hub.js';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, type Client } from '../../test/session.js';
import { compress } from './bodies.js';
import { SnapshotBuilder } from './builder.js';
import { applyDelta, type RulesetDelta } from './delta.js';
import { PostgresSnapshotStore } from './store.js';

let t: TestApp;
let admin: Client;
let serverKey: string;
let envId: string;
const others: { app: App; db: Db }[] = [];

const P = '/api/projects/default';

class MemorySink implements Sink {
  chunks: string[] = [];
  writableLength = 0;
  write(chunk: Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk).toString('utf8'));
    return true;
  }
  end(): void {}
}

async function createFlag(key: string): Promise<void> {
  const res = await admin.request('POST', `${P}/flags`, { key, name: key, type: 'boolean' });
  expect(res.statusCode, res.body).toBe(201);
}

async function kill(key: string, enabled: boolean): Promise<void> {
  const res = await admin.request('POST', `${P}/flags/${key}/environments/production/kill-switch`, {
    enabled,
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function headVersion(): Promise<number> {
  const env = await t.db
    .selectFrom('environments')
    .select('ruleset_version')
    .where('id', '=', envId)
    .executeTakeFirstOrThrow();
  return env.ruleset_version;
}

function ruleset(app: App, headers: Record<string, string> = {}, query = '') {
  return app.server.inject({
    method: 'GET',
    url: `/sdk/v1/ruleset${query}`,
    headers: { authorization: `Bearer ${serverKey}`, ...headers },
  });
}

async function otherInstance(): Promise<App> {
  const { db } = createDatabase({ url: t.url, maxConnections: 10 });
  const app = await buildApp({ config: t.config, db, logger: createLogger('silent') });
  others.push({ app, db });
  return app;
}

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    heartbeatSeconds: 60,
    changeRetention: 10,
    maxStreams: 50_000,
    maxStreamsPerKey: 50_000,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  const keys = `${P}/environments/production/api-keys`;
  serverKey = (await admin.request('POST', keys, { kind: 'server', name: 'svc' })).json().secret;
  envId = (
    await t.db
      .selectFrom('environments')
      .select('id')
      .where('key', '=', 'production')
      .executeTakeFirstOrThrow()
  ).id;
  for (const key of ['alpha', 'beta', 'gamma']) await createFlag(key);
});

afterAll(async () => {
  for (const o of others) {
    await o.app.close();
    await o.db.destroy();
  }
  await t.close();
});

describe('evaluation bases', () => {
  const builderWith = (maxEvaluationBases?: number) =>
    new SnapshotBuilder({
      db: t.db,
      store: new PostgresSnapshotStore(t.db),
      metrics: createMetrics(),
      logger: t.logger,
      ...(maxEvaluationBases === undefined ? {} : { maxEvaluationBases }),
    });

  // Development, so production's head stays unbuilt for the tests below.
  let devId: string;
  beforeAll(async () => {
    devId = (
      await t.db
        .selectFrom('environments')
        .select('id')
        .where('key', '=', 'development')
        .executeTakeFirstOrThrow()
    ).id;
  });

  async function killInDevelopment(key: string, enabled: boolean): Promise<void> {
    const res = await admin.request(
      'POST',
      `${P}/flags/${key}/environments/development/kill-switch`,
      { enabled },
    );
    expect(res.statusCode, res.body).toBe(200);
  }

  /** Two stored versions of development, the second with alpha switched. */
  async function twoVersions(builder: SnapshotBuilder) {
    const old = await builder.get(devId);
    await killInDevelopment('alpha', old.ruleset.flags['alpha']?.enabled !== true);
    builder.invalidate(devId);
    const head = await builder.get(devId);
    expect(head.version).toBe(old.version + 1);
    return { old, head };
  }

  it('loads the old ruleset from the store once, with the flags that may differ', async () => {
    const builder = builderWith();
    const { old, head } = await twoVersions(builder);
    const all = await Promise.all(
      Array.from({ length: 20 }, () => builder.evaluationBase(head, old.version)),
    );
    const base = all[0];
    for (const b of all) expect(b).toBe(base);
    expect(base?.from).toBe(old.version);
    expect(base?.version).toBe(head.version);
    expect(base?.affected).toEqual(['alpha']);
    expect(base?.ruleset).toEqual(old.ruleset);
    expect(await builder.evaluationBase(head, old.version)).toBe(base);
  });

  it('has none for the head, a later version, or a bad one', async () => {
    const builder = builderWith();
    const head = await builder.get(devId);
    for (const from of [head.version, head.version + 1, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(await builder.evaluationBase(head, from)).toBeUndefined();
    }
  });

  it('keeps the most recently used bases and forgets the rest', async () => {
    const builder = builderWith(1);
    const { old, head } = await twoVersions(builder);
    const a = await builder.evaluationBase(head, old.version);
    expect(await builder.evaluationBase(head, old.version)).toBe(a);
    expect(await builder.evaluationBase(head, old.version - 1)).not.toBe(a);
    const again = await builder.evaluationBase(head, old.version);
    expect(again).not.toBe(a);
    expect(again).toEqual(a);
  });

  it('has none once the old snapshot is gone or damaged, and remembers that', async () => {
    const builder = builderWith();
    const { old, head } = await twoVersions(builder);
    await t.db
      .deleteFrom('ruleset_snapshots')
      .where('environment_id', '=', devId)
      .where('version', '=', old.version)
      .execute();
    expect(await builder.evaluationBase(head, old.version)).toBeUndefined();
    // Stored again, but this builder already knows the answer for this pair.
    await new PostgresSnapshotStore(t.db).putSnapshot(devId, old.version, old);
    expect(await builder.evaluationBase(head, old.version)).toBeUndefined();
    expect(await builderWith().evaluationBase(head, old.version)).toBeDefined();

    // A body filed under the wrong version is refused, not served.
    const next = await twoVersions(builder);
    await t.db
      .deleteFrom('ruleset_snapshots')
      .where('environment_id', '=', devId)
      .where('version', '=', next.old.version)
      .execute();
    await new PostgresSnapshotStore(t.db).putSnapshot(devId, next.old.version, old);
    const fresh = builderWith();
    expect(await fresh.evaluationBase(next.head, next.old.version)).toBeUndefined();
    expect(t.logs.join('')).toContain('unusable old snapshot');
  });
});

describe('snapshot builder', () => {
  it('builds once per version when 10,000 SDKs reconnect at once', async () => {
    const { hub, metrics, cache } = t.app;
    const identity = { kind: 'server' as const, keyId: 'wave', environmentId: envId };

    const wave = async (lastEventId: (i: number) => number | undefined) => {
      cache.invalidate();
      const before = metrics.rulesetBuilds.get();
      const sinks = Array.from({ length: 10_000 }, () => new MemorySink());
      const stops = await Promise.all(
        sinks.map((s, i) => hub.subscribe(identity, s, lastEventId(i))),
      );
      const builds = metrics.rulesetBuilds.get() - before;
      for (const stop of stops) stop();
      return { builds, sinks };
    };

    const first = await wave(() => undefined);
    expect(first.builds).toBe(1);
    const version = await headVersion();
    const puts = new Set(first.sinks.map((s) => s.chunks.find((c) => c.includes('event: put\n'))));
    // Every stream got the very same bytes.
    expect(puts.size).toBe(1);
    expect([...puts][0]).toContain(`id: ${version}\n`);

    await kill('alpha', true);
    // The second wave mixes fresh starts with resumes from the old version;
    // the resumes get a patch, everyone shares one build of the new version.
    const second = await wave((i) => (i % 2 === 0 ? undefined : version));
    expect(second.builds).toBe(1);
    expect(
      second.sinks[0]!.chunks.some((c) => c.includes(`id: ${version + 1}\nevent: put\n`)),
    ).toBe(true);
    expect(
      second.sinks[1]!.chunks.some((c) => c.includes(`id: ${version + 1}\nevent: patch\n`)),
    ).toBe(true);

    // Unchanged since: the head is looked up again but not rebuilt.
    const third = await wave(() => undefined);
    expect(third.builds).toBe(0);
  }, 120_000);

  it('serves every instance the bytes the first one stored, building each version once', async () => {
    const other = await otherInstance();
    // A fresh instance finds the current version already stored.
    const storedBefore = other.metrics.rulesetSnapshots.get({ source: 'store' });
    await other.cache.get(envId);
    expect(other.metrics.rulesetBuilds.get()).toBe(0);
    expect(other.metrics.rulesetSnapshots.get({ source: 'store' })).toBe(storedBefore + 1);

    // A new version wanted by both instances at once is built by only one.
    await kill('beta', true);
    t.app.cache.invalidate(envId);
    other.cache.invalidate(envId);
    const builds = () => t.app.metrics.rulesetBuilds.get() + other.metrics.rulesetBuilds.get();
    const before = builds();
    const results = await Promise.all(
      Array.from({ length: 2000 }, (_, i) => (i % 2 === 0 ? t.app : other).cache.get(envId)),
    );
    expect(builds() - before).toBe(1);
    const checksums = new Set(results.map((r) => r.checksum));
    expect(checksums.size).toBe(1);
    const a = await ruleset(t.app, { 'accept-encoding': 'br' });
    const b = await ruleset(other, { 'accept-encoding': 'br' });
    expect(a.rawPayload.equals(b.rawPayload)).toBe(true);
    expect(a.headers.etag).toBe(b.headers.etag);
  });

  it('negotiates brotli, gzip or none, with a tag per encoding that all match', async () => {
    const plain = await ruleset(t.app);
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('accept-encoding');
    expect(plain.headers['x-flagship-ruleset']).toBe('full');
    const tag = plain.headers.etag as string;
    expect(tag).toMatch(/^"[0-9a-f]{8}-\d+"$/);
    const json = plain.body;
    expect(JSON.parse(json).checksum).toBe(checksumOf(JSON.parse(json) as Ruleset));

    const br = await ruleset(t.app, { 'accept-encoding': 'gzip, deflate, br' });
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.etag).toBe(tag.replace(/"$/, '.br"'));
    expect(brotliDecompressSync(br.rawPayload).toString('utf8')).toBe(json);
    expect(br.rawPayload.length).toBeLessThan(json.length);

    const gz = await ruleset(t.app, { 'accept-encoding': 'gzip' });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers.etag).toBe(tag.replace(/"$/, '.gz"'));
    expect(gunzipSync(gz.rawPayload).toString('utf8')).toBe(json);

    for (const match of [
      tag,
      br.headers.etag as string,
      `W/${gz.headers.etag as string}`,
      '"x", *',
    ]) {
      expect((await ruleset(t.app, { 'if-none-match': match })).statusCode).toBe(304);
    }
    expect((await ruleset(t.app, { 'if-none-match': '"00000000-1"' })).statusCode).toBe(200);
  });

  it('answers ?since= with only what changed, building each delta once', async () => {
    const old = JSON.parse((await ruleset(t.app)).body) as Ruleset & { checksum: string };
    await kill('gamma', true);
    await createFlag('delta');
    await kill('alpha', false);
    const head = await headVersion();

    const res = await ruleset(t.app, { 'accept-encoding': 'br' }, `?since=${old.version}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-flagship-ruleset']).toBe('delta');
    const delta = JSON.parse(brotliDecompressSync(res.rawPayload).toString('utf8')) as RulesetDelta;
    expect(delta).toMatchObject({ environment: 'production', from: old.version, version: head });
    expect(Object.keys(delta.flags).sort()).toEqual(['alpha', 'delta', 'gamma']);
    const applied = applyDelta(old, delta);
    expect(checksumOf(applied)).toBe(delta.checksum);
    const full = JSON.parse((await ruleset(t.app)).body) as Ruleset & { checksum: string };
    expect(delta.checksum).toBe(full.checksum);
    const { checksum: _, ...fullRuleset } = full;
    expect(applied).toEqual(fullRuleset);

    // Asked again, here and on another instance: no more builds.
    const built = t.app.metrics.rulesetDeltas.get({ source: 'built' });
    await Promise.all(
      Array.from({ length: 50 }, () => ruleset(t.app, {}, `?since=${old.version}`)),
    );
    expect(t.app.metrics.rulesetDeltas.get({ source: 'built' })).toBe(built);
    const other = others[0]!.app;
    const fromOther = await ruleset(other, { 'accept-encoding': 'br' }, `?since=${old.version}`);
    expect(fromOther.rawPayload.equals(res.rawPayload)).toBe(true);
    expect(other.metrics.rulesetDeltas.get({ source: 'store' })).toBeGreaterThanOrEqual(1);

    // Up to date: an empty delta.
    const same = await ruleset(t.app, {}, `?since=${head}`);
    expect(same.headers['x-flagship-ruleset']).toBe('delta');
    expect(same.json()).toMatchObject({ from: head, version: head, flags: {}, segments: {} });
    // From the future (a restored database, say): the whole ruleset.
    const future = await ruleset(t.app, {}, `?since=${head + 100}`);
    expect(future.headers['x-flagship-ruleset']).toBe('full');
    expect(future.json().flags.delta).toBeDefined();
    // A current tag still wins over since.
    const tag = (await ruleset(t.app)).headers.etag as string;
    expect((await ruleset(t.app, { 'if-none-match': tag }, `?since=0`)).statusCode).toBe(304);

    for (const bad of ['?since=abc', '?since=-1', '?since=1&x=2']) {
      expect((await ruleset(t.app, {}, bad)).statusCode).toBe(400);
    }
  });

  it('falls back to the whole ruleset once the history in between is pruned', async () => {
    const old = await headVersion();
    // Retention is 10 changes.
    for (let i = 0; i < 6; i++) {
      await kill('beta', i % 2 === 0);
    }
    for (let i = 0; i < 6; i++) await kill('gamma', i % 2 === 1);
    const res = await ruleset(t.app, {}, `?since=${old}`);
    expect(res.headers['x-flagship-ruleset']).toBe('full');
    expect(res.json().version).toBe(await headVersion());
  });

  it('keeps only the newest versions in the store', async () => {
    const builder = new SnapshotBuilder({
      db: t.db,
      store: new PostgresSnapshotStore(t.db),
      metrics: createMetrics(),
      logger: t.logger,
      keepVersions: 2,
    });
    for (let i = 0; i < 4; i++) {
      await kill('alpha', i % 2 === 0);
      await builder.get(envId);
      builder.invalidate(envId);
    }
    const head = await headVersion();
    const deadline = Date.now() + 5000;
    let versions: number[] = [];
    while (Date.now() < deadline) {
      versions = (
        await t.db
          .selectFrom('ruleset_snapshots')
          .select('version')
          .where('environment_id', '=', envId)
          .orderBy('version')
          .execute()
      ).map((r) => r.version);
      if (versions[0] === head - 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(versions).toEqual([head - 1, head]);
  });

  it('checks the version again after the TTL instead of rebuilding', async () => {
    const metrics = createMetrics();
    const builder = new SnapshotBuilder({
      db: t.db,
      store: new PostgresSnapshotStore(t.db),
      metrics,
      logger: t.logger,
      ttlMs: 0,
    });
    const a = await builder.get(envId);
    const b = await builder.get(envId);
    expect(b).toBe(a);
    expect(metrics.rulesetSnapshots.get({ source: 'store' }) + metrics.rulesetBuilds.get()).toBe(1);
  });

  it('refuses a stored snapshot that is not the version it is filed under', async () => {
    const version = (await headVersion()) + 1000;
    const wrong = await compress(
      JSON.stringify({
        environment: 'production',
        version: 1,
        flags: {},
        segments: {},
        checksum: '0'.repeat(64),
      }),
      '0'.repeat(64),
    );
    await t.db
      .updateTable('environments')
      .set({ ruleset_version: version })
      .where('id', '=', envId)
      .execute();
    await new PostgresSnapshotStore(t.db).putSnapshot(envId, version, wrong);
    const builder = new SnapshotBuilder({
      db: t.db,
      store: new PostgresSnapshotStore(t.db),
      metrics: createMetrics(),
      logger: t.logger,
    });
    await expect(builder.get(envId)).rejects.toThrow(/does not match its key/);
  });
});

describe('snapshot builder with a filesystem store', () => {
  let fs: TestApp;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'flagship-snapshots-'));
    fs = await testApp({
      bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
      snapshotDir: dir,
    });
  });

  afterAll(async () => {
    await fs.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('writes each version as a file and serves it', async () => {
    const a = await signIn(fs.app.server, 'root@example.com');
    const key = (
      await a.request('POST', `${P}/environments/production/api-keys`, {
        kind: 'server',
        name: 'svc',
      })
    ).json().secret as string;
    await a.request('POST', `${P}/flags`, { key: 'f', name: 'f', type: 'boolean' });
    const res = await fs.app.server.inject({
      method: 'GET',
      url: '/sdk/v1/ruleset',
      headers: { authorization: `Bearer ${key}`, 'accept-encoding': 'br' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(brotliDecompressSync(res.rawPayload).toString('utf8'));
    expect(body.flags.f).toBeDefined();
    const envs = await readdir(dir);
    expect(envs).toHaveLength(1);
    expect(await readdir(join(dir, envs[0]!))).toContain(`s-${body.version}.snap`);
    const rows = await fs.db.selectFrom('ruleset_snapshots').select('version').execute();
    expect(rows).toEqual([]);
  });
});
