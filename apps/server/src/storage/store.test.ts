import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, migrate, type Db } from '../db/database.js';
import { createTestDatabase } from '../../test/db.js';
import type { StoredBodies } from './bodies.js';
import {
  CorruptSnapshotError,
  decodeFile,
  encodeFile,
  FileSnapshotStore,
  PostgresSnapshotStore,
  type SnapshotStore,
} from './store.js';

let db: Db;
let drop: () => Promise<void>;
let dir: string;
let environmentId: string;

const bodies = (n: number): StoredBodies => ({
  checksum: n.toString(16).padStart(64, '0'),
  gzip: Buffer.from(`gzip ${n}`),
  br: Buffer.from(`brotli ${n} ${'x'.repeat(n)}`),
});

beforeAll(async () => {
  const created = await createTestDatabase();
  drop = created.drop;
  db = createDatabase({ url: created.url, maxConnections: 4 }).db;
  await migrate(db);
  const project = await db
    .insertInto('projects')
    .values({ key: 'p', name: 'p' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const env = await db
    .insertInto('environments')
    .values({ project_id: project.id, key: 'production', name: 'Production' })
    .returning('id')
    .executeTakeFirstOrThrow();
  environmentId = env.id;
  dir = await mkdtemp(join(tmpdir(), 'flagship-snapshots-'));
});

afterAll(async () => {
  await db.destroy();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

const stores: [string, () => SnapshotStore][] = [
  ['postgres', () => new PostgresSnapshotStore(db)],
  ['filesystem', () => new FileSnapshotStore(dir, db)],
];

describe.each(stores)('%s store', (_name, make) => {
  it('keeps the first snapshot stored for a version and never replaces it', async () => {
    const store = make();
    expect(await store.getSnapshot(environmentId, 10)).toBeUndefined();
    // Ten writers race with ten different bodies; every one gets the same answer back.
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.putSnapshot(environmentId, 10, bodies(i + 1))),
    );
    const kept = await store.getSnapshot(environmentId, 10);
    expect(kept).toBeDefined();
    for (const r of results) {
      expect(r.checksum).toBe(kept!.checksum);
      expect(Buffer.compare(r.gzip, kept!.gzip)).toBe(0);
      expect(Buffer.compare(r.br, kept!.br)).toBe(0);
    }
    await store.putSnapshot(environmentId, 10, bodies(99));
    expect((await store.getSnapshot(environmentId, 10))?.checksum).toBe(kept!.checksum);
  });

  it('keeps deltas by their two versions, first writer wins', async () => {
    const store = make();
    expect(await store.getDelta(environmentId, 3, 10)).toBeUndefined();
    await store.putDelta(environmentId, 3, 10, bodies(3));
    await store.putDelta(environmentId, 4, 10, bodies(4));
    const again = await store.putDelta(environmentId, 3, 10, bodies(5));
    expect(again.checksum).toBe(bodies(3).checksum);
    expect((await store.getDelta(environmentId, 4, 10))?.checksum).toBe(bodies(4).checksum);
    expect(await store.getDelta(environmentId, 3, 11)).toBeUndefined();
  });

  it('builds a missing version once when many ask for it at once', async () => {
    const store = make();
    let builds = 0;
    const build = async () => {
      builds++;
      await new Promise((r) => setTimeout(r, 30));
      return { version: 20, bodies: bodies(20) };
    };
    const results = await Promise.all(
      Array.from({ length: 4 }, () => store.snapshot(environmentId, 20, build)),
    );
    // The Postgres lock serialises the four; later ones find the stored row.
    // The filesystem store doesn't lock, so callers must deduplicate first
    // (the builder does): here the races keep only the first result.
    if (store.kind === 'postgres') {
      expect(builds).toBe(1);
      expect(results.filter((r) => r.built)).toHaveLength(1);
    } else {
      expect(results.filter((r) => r.built).length).toBeGreaterThanOrEqual(1);
    }
    for (const r of results) expect(r.bodies.checksum).toBe(bodies(20).checksum);
    const after = builds;
    const cached = await store.snapshot(environmentId, 20, build);
    expect(cached.built).toBe(false);
    expect(builds).toBe(after);
  });

  it('stores a build under the version it read, which may be newer', async () => {
    const store = make();
    const r = await store.snapshot(environmentId, 30, () =>
      Promise.resolve({ version: 31, bodies: bodies(31) }),
    );
    expect(r).toMatchObject({ version: 31, built: true });
    expect(await store.getSnapshot(environmentId, 30)).toBeUndefined();
    expect((await store.getSnapshot(environmentId, 31))?.checksum).toBe(bodies(31).checksum);
  });

  it('prunes snapshots and deltas below a version', async () => {
    const store = make();
    await store.putSnapshot(environmentId, 40, bodies(40));
    await store.putSnapshot(environmentId, 41, bodies(41));
    await store.putDelta(environmentId, 39, 40, bodies(39));
    await store.putDelta(environmentId, 40, 41, bodies(40));
    const removed = await store.prune(environmentId, 41);
    // Everything from the earlier tests is below 41 as well.
    expect(removed).toBeGreaterThanOrEqual(3);
    expect(await store.getSnapshot(environmentId, 40)).toBeUndefined();
    expect(await store.getDelta(environmentId, 39, 40)).toBeUndefined();
    expect(await store.getSnapshot(environmentId, 41)).toBeDefined();
    expect(await store.getDelta(environmentId, 40, 41)).toBeDefined();
    expect(await store.prune(environmentId, 41)).toBe(0);
  });
});

describe('filesystem store', () => {
  it('writes one file per version and leaves no temporary files', async () => {
    const store = new FileSnapshotStore(dir, db);
    await store.putSnapshot(environmentId, 50, bodies(50));
    await store.putDelta(environmentId, 49, 50, bodies(49));
    const names = await readdir(join(dir, environmentId));
    expect(names).toEqual(expect.arrayContaining(['s-50.snap', 'd-49-50.snap']));
    expect(names.filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    const file = await readFile(join(dir, environmentId, 's-50.snap'));
    expect(decodeFile(file)).toEqual(bodies(50));
  });

  it('refuses anything but an environment id as a directory name', async () => {
    const store = new FileSnapshotStore(dir, db);
    await expect(store.getSnapshot('../etc', 1)).rejects.toThrow(/not an environment id/);
    await expect(store.putSnapshot('a/b', 1, bodies(1))).rejects.toThrow(/not an environment id/);
  });

  it('reports a damaged file rather than serving it', async () => {
    const store = new FileSnapshotStore(dir, db);
    await store.putSnapshot(environmentId, 60, bodies(60));
    const path = join(dir, environmentId, 's-60.snap');
    const file = await readFile(path);
    await writeFile(path, file.subarray(0, file.length - 1));
    await expect(store.getSnapshot(environmentId, 60)).rejects.toThrow(CorruptSnapshotError);
  });

  it('prunes nothing in a directory that does not exist yet', async () => {
    const store = new FileSnapshotStore(join(dir, 'nowhere'), db);
    expect(await store.prune(environmentId, 100)).toBe(0);
  });

  it('decodes only what it encoded', () => {
    const good = encodeFile(bodies(7));
    expect(decodeFile(good)).toEqual(bodies(7));
    const bad = (b: Buffer) => () => decodeFile(b);
    expect(bad(Buffer.from('nope'))).toThrow(/not a snapshot file/);
    const magic = good.subarray(0, good.indexOf(0x0a) + 1);
    expect(bad(magic)).toThrow(/incomplete/);
    expect(bad(Buffer.concat([magic, Buffer.from('{oops\n')]))).toThrow(/not JSON/);
    const header = (h: object) => Buffer.concat([magic, Buffer.from(`${JSON.stringify(h)}\n`)]);
    expect(bad(header({ checksum: 'x', gzip: 0, br: 0 }))).toThrow(/does not match/);
    expect(bad(header({ checksum: '0'.repeat(64), gzip: -1, br: 1 }))).toThrow(/does not match/);
    expect(bad(header({ checksum: '0'.repeat(64), gzip: 0, br: 5 }))).toThrow(/does not match/);
    expect(decodeFile(header({ checksum: '0'.repeat(64), gzip: 0, br: 0 })).gzip.length).toBe(0);
  });
});
