import { randomBytes } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import type { StoredBodies } from './bodies.js';

/** What a build produces: the version it read, which may be newer than the one asked for. */
export interface BuildResult {
  version: number;
  bodies: StoredBodies;
}

/**
 * Where immutable snapshots and deltas live. A version, once stored, never
 * changes: `put` keeps whatever was stored first and returns that, so every
 * instance serves the same bytes for a version.
 */
export interface SnapshotStore {
  readonly kind: 'postgres' | 'filesystem';
  getSnapshot(environmentId: string, version: number): Promise<StoredBodies | undefined>;
  putSnapshot(environmentId: string, version: number, bodies: StoredBodies): Promise<StoredBodies>;
  getDelta(environmentId: string, from: number, version: number): Promise<StoredBodies | undefined>;
  putDelta(
    environmentId: string,
    from: number,
    version: number,
    bodies: StoredBodies,
  ): Promise<StoredBodies>;
  /**
   * Returns the stored snapshot of `version` or else runs `build` and stores
   * its result. `build` receives the database handle to read the ruleset
   * with. The Postgres store holds an advisory lock on (environment,
   * version) around the check and the build, so instances that miss at the
   * same moment wait for one build instead of each making their own.
   */
  snapshot(
    environmentId: string,
    version: number,
    build: (db: Db) => Promise<BuildResult>,
  ): Promise<BuildResult & { built: boolean }>;
  /** Removes snapshots and deltas of versions below `version`. */
  prune(environmentId: string, version: number): Promise<number>;
}

/** Snapshots in two tables of the main database; the default. */
export class PostgresSnapshotStore implements SnapshotStore {
  readonly kind = 'postgres';

  constructor(private readonly db: Db) {}

  getSnapshot(environmentId: string, version: number): Promise<StoredBodies | undefined> {
    return this.readSnapshot(this.db, environmentId, version);
  }

  private async readSnapshot(
    db: Db,
    environmentId: string,
    version: number,
  ): Promise<StoredBodies | undefined> {
    const row = await db
      .selectFrom('ruleset_snapshots')
      .select(['checksum', 'gzip', 'brotli'])
      .where('environment_id', '=', environmentId)
      .where('version', '=', version)
      .executeTakeFirst();
    return row && { checksum: row.checksum, gzip: row.gzip, br: row.brotli };
  }

  putSnapshot(environmentId: string, version: number, bodies: StoredBodies): Promise<StoredBodies> {
    return this.writeSnapshot(this.db, environmentId, version, bodies);
  }

  private async writeSnapshot(
    db: Db,
    environmentId: string,
    version: number,
    bodies: StoredBodies,
  ): Promise<StoredBodies> {
    const inserted = await db
      .insertInto('ruleset_snapshots')
      .values({
        environment_id: environmentId,
        version,
        checksum: bodies.checksum,
        gzip: bodies.gzip,
        brotli: bodies.br,
      })
      .onConflict((oc) => oc.columns(['environment_id', 'version']).doNothing())
      .returning('version')
      .executeTakeFirst();
    if (inserted !== undefined) return bodies;
    const existing = await this.readSnapshot(db, environmentId, version);
    if (existing === undefined) throw new Error(`snapshot ${version} vanished while storing it`);
    return existing;
  }

  async getDelta(
    environmentId: string,
    from: number,
    version: number,
  ): Promise<StoredBodies | undefined> {
    const row = await this.db
      .selectFrom('ruleset_deltas')
      .select(['checksum', 'gzip', 'brotli'])
      .where('environment_id', '=', environmentId)
      .where('version', '=', version)
      .where('base', '=', from)
      .executeTakeFirst();
    return row && { checksum: row.checksum, gzip: row.gzip, br: row.brotli };
  }

  async putDelta(
    environmentId: string,
    from: number,
    version: number,
    bodies: StoredBodies,
  ): Promise<StoredBodies> {
    const inserted = await this.db
      .insertInto('ruleset_deltas')
      .values({
        environment_id: environmentId,
        version,
        base: from,
        checksum: bodies.checksum,
        gzip: bodies.gzip,
        brotli: bodies.br,
      })
      .onConflict((oc) => oc.columns(['environment_id', 'version', 'base']).doNothing())
      .returning('version')
      .executeTakeFirst();
    if (inserted !== undefined) return bodies;
    const existing = await this.getDelta(environmentId, from, version);
    if (existing === undefined)
      throw new Error(`delta ${from}..${version} vanished while storing it`);
    return existing;
  }

  async snapshot(
    environmentId: string,
    version: number,
    build: (db: Db) => Promise<BuildResult>,
  ): Promise<BuildResult & { built: boolean }> {
    // Everything runs on the one connection that holds the lock. Taking a
    // second one from the pool while holding the first could wait forever
    // once every pooled connection belongs to a builder doing the same.
    return this.db.connection().execute(async (conn) => {
      const key = sql`hashtext(${`flagship_snapshot:${environmentId}`}), ${version % 2_147_483_647}::int4`;
      await sql`SELECT pg_advisory_lock(${key})`.execute(conn);
      try {
        const existing = await this.readSnapshot(conn, environmentId, version);
        if (existing !== undefined) return { version, bodies: existing, built: false };
        const result = await build(conn);
        const bodies = await this.writeSnapshot(conn, environmentId, result.version, result.bodies);
        return { version: result.version, bodies, built: bodies === result.bodies };
      } finally {
        await sql`SELECT pg_advisory_unlock(${key})`.execute(conn);
      }
    });
  }

  async prune(environmentId: string, version: number): Promise<number> {
    const snapshots = await this.db
      .deleteFrom('ruleset_snapshots')
      .where('environment_id', '=', environmentId)
      .where('version', '<', version)
      .executeTakeFirst();
    const deltas = await this.db
      .deleteFrom('ruleset_deltas')
      .where('environment_id', '=', environmentId)
      .where('version', '<', version)
      .executeTakeFirst();
    return Number(snapshots.numDeletedRows) + Number(deltas.numDeletedRows);
  }
}

const MAGIC = Buffer.from('FLAGSHIP-SNAPSHOT 1\n', 'latin1');
const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_NAME = /^(?:s-(\d+)|d-(\d+)-(\d+))\.snap$/;

export class CorruptSnapshotError extends Error {}

/** One file holding a checksum and both bodies, so a reader never sees half of a version. */
export function encodeFile(bodies: StoredBodies): Buffer {
  const header = Buffer.from(
    `${JSON.stringify({ checksum: bodies.checksum, gzip: bodies.gzip.length, br: bodies.br.length })}\n`,
    'utf8',
  );
  return Buffer.concat([MAGIC, header, bodies.gzip, bodies.br]);
}

export function decodeFile(file: Buffer): StoredBodies {
  if (!file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new CorruptSnapshotError('not a snapshot file');
  }
  const end = file.indexOf(0x0a, MAGIC.length);
  if (end < 0) throw new CorruptSnapshotError('snapshot header is incomplete');
  let header: unknown;
  try {
    header = JSON.parse(file.subarray(MAGIC.length, end).toString('utf8'));
  } catch {
    throw new CorruptSnapshotError('snapshot header is not JSON');
  }
  const h = header as { checksum?: unknown; gzip?: unknown; br?: unknown };
  if (
    typeof h.checksum !== 'string' ||
    !/^[0-9a-f]{64}$/.test(h.checksum) ||
    !Number.isSafeInteger(h.gzip) ||
    !Number.isSafeInteger(h.br) ||
    (h.gzip as number) < 0 ||
    (h.br as number) < 0 ||
    end + 1 + (h.gzip as number) + (h.br as number) !== file.length
  ) {
    throw new CorruptSnapshotError('snapshot header does not match the file');
  }
  const start = end + 1;
  const gzipEnd = start + (h.gzip as number);
  return {
    checksum: h.checksum,
    gzip: file.subarray(start, gzipEnd),
    br: file.subarray(gzipEnd),
  };
}

/**
 * Snapshots as files, one directory per environment: `s-<version>.snap` and
 * `d-<from>-<version>.snap`. A file is written under a temporary name and
 * then hard-linked to its final one, which fails if the name exists, so the
 * first writer wins even between processes sharing the directory, and a
 * reader sees a whole file or none. Nothing here locks across processes, so
 * two instances that miss together may both build; only one result is kept.
 */
export class FileSnapshotStore implements SnapshotStore {
  readonly kind = 'filesystem';

  constructor(
    private readonly dir: string,
    private readonly db: Db,
  ) {}

  private path(environmentId: string, name: string): string {
    if (!ENVIRONMENT_ID.test(environmentId)) {
      throw new Error(`"${environmentId}" is not an environment id`);
    }
    return join(this.dir, environmentId, name);
  }

  private async read(path: string): Promise<StoredBodies | undefined> {
    let file: Buffer;
    try {
      file = await readFile(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    return decodeFile(file);
  }

  private async write(path: string, bodies: StoredBodies): Promise<StoredBodies> {
    const dir = join(path, '..');
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
    const handle = await open(tmp, 'wx', 0o644);
    try {
      await handle.writeFile(encodeFile(bodies));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, path);
      return bodies;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const existing = await this.read(path);
      if (existing === undefined) {
        throw new Error(`${path} vanished while storing it`, { cause: err });
      }
      return existing;
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  async getSnapshot(environmentId: string, version: number): Promise<StoredBodies | undefined> {
    return this.read(this.path(environmentId, `s-${version}.snap`));
  }

  async putSnapshot(
    environmentId: string,
    version: number,
    bodies: StoredBodies,
  ): Promise<StoredBodies> {
    return this.write(this.path(environmentId, `s-${version}.snap`), bodies);
  }

  async getDelta(
    environmentId: string,
    from: number,
    version: number,
  ): Promise<StoredBodies | undefined> {
    return this.read(this.path(environmentId, `d-${from}-${version}.snap`));
  }

  async putDelta(
    environmentId: string,
    from: number,
    version: number,
    bodies: StoredBodies,
  ): Promise<StoredBodies> {
    return this.write(this.path(environmentId, `d-${from}-${version}.snap`), bodies);
  }

  async snapshot(
    environmentId: string,
    version: number,
    build: (db: Db) => Promise<BuildResult>,
  ): Promise<BuildResult & { built: boolean }> {
    const existing = await this.getSnapshot(environmentId, version);
    if (existing !== undefined) return { version, bodies: existing, built: false };
    const result = await build(this.db);
    const bodies = await this.putSnapshot(environmentId, result.version, result.bodies);
    return { version: result.version, bodies, built: bodies === result.bodies };
  }

  async prune(environmentId: string, version: number): Promise<number> {
    const dir = join(this.path(environmentId, 'x'), '..');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }
    let removed = 0;
    for (const name of names) {
      const m = FILE_NAME.exec(name);
      if (m === null) continue;
      const v = Number(m[1] ?? m[3]);
      if (v >= version) continue;
      try {
        await unlink(join(dir, name));
        removed++;
      } catch (err) {
        // Another process pruning the same directory got there first.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return removed;
  }
}
