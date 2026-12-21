import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { Logger } from 'pino';
import type { Db } from '../db/database.js';
import type { Database } from '../db/schema.js';
import type { Metrics } from '../metrics.js';

/**
 * Retention for the tables that grow with traffic. Each is range partitioned
 * by month (UTC) on its time column, with a default partition for rows that
 * fall outside every month. An hourly housekeeping turn, on whichever
 * instance holds the advisory lock:
 *
 * - creates the partitions for last month, this month and the next few, so
 *   new rows never land in the default partition;
 * - moves rows that did land there (a clock far off, or no instance running
 *   for months) into a partition of their month;
 * - drops each monthly partition that ends at or before now minus the
 *   policy's days, and deletes expired rows from the default partition.
 *
 * Rows are kept at least the policy's days and at most a month longer.
 * Dropping a partition is a catalog change, not a scan, so its cost doesn't
 * grow with the rows it removes.
 */

export type RetentionKind = 'exposures' | 'events' | 'audit';

export interface RetainedTable {
  kind: RetentionKind;
  table: 'exposure_counts' | 'conversion_events' | 'audit_log';
  /** The partition key: a timestamptz column. */
  column: string;
}

export const RETAINED_TABLES: readonly RetainedTable[] = [
  { kind: 'exposures', table: 'exposure_counts', column: 'hour' },
  { kind: 'events', table: 'conversion_events', column: 'occurred_at' },
  { kind: 'audit', table: 'audit_log', column: 'created_at' },
];

export interface RetentionPolicy extends RetainedTable {
  /** Days rows are kept for at least; 0 keeps them forever. */
  days: number;
}

export const DEFAULT_RETENTION_DAYS: Record<RetentionKind, number> = {
  exposures: 400,
  events: 400,
  audit: 730,
};

/**
 * The shortest policy accepted. Conversions are accepted up to 7 days late
 * and attributed up to 7 days after an exposure, and a rollup may reread
 * them, so a month keeps every row that can still change a result.
 */
export const MIN_RETENTION_DAYS = 31;

export function retentionPolicies(days: Partial<Record<RetentionKind, number>> = {}) {
  return RETAINED_TABLES.map((t): RetentionPolicy => ({
    ...t,
    days: days[t.kind] ?? DEFAULT_RETENTION_DAYS[t.kind],
  }));
}

/** Monthly partitions are made this many months past the current one. */
export const PARTITION_MONTHS_AHEAD = 3;

const DAY_MS = 86_400_000;
/** Default partition rows deleted per table per turn. */
const DEFAULT_DELETE_BATCH = 10_000;
/** Months moved out of a default partition per table per turn. */
const MOVES_PER_TURN = 3;

/** First instant of the UTC month `offset` months from the one holding `at`. */
export function monthStart(at: Date, offset = 0): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + offset, 1));
}

export function partitionName(table: string, month: Date): string {
  const m = String(month.getUTCMonth() + 1).padStart(2, '0');
  return `${table}_p${month.getUTCFullYear()}${m}`;
}

/** The instant before which rows are expired, or null for a policy that keeps everything. */
export function retentionCutoff(policy: { days: number }, now: Date): Date | null {
  return policy.days <= 0 ? null : new Date(now.getTime() - policy.days * DAY_MS);
}

export interface MonthPartition {
  name: string;
  from: Date;
  to: Date;
}

/** The monthly partitions of a table, oldest first; the default partition is left out. */
export async function listPartitions(
  db: Kysely<Database>,
  table: string,
): Promise<MonthPartition[]> {
  const rows = await sql<{ name: string }>`
    SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = to_regclass(${table})`.execute(db);
  const pattern = new RegExp(`^${table}_p(\\d{4})(\\d{2})$`);
  const out: MonthPartition[] = [];
  for (const r of rows.rows) {
    const m = pattern.exec(r.name);
    if (m === null) continue;
    const from = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
    out.push({ name: r.name, from, to: monthStart(from, 1) });
  }
  return out.sort((a, b) => a.from.getTime() - b.from.getTime());
}

export interface RetentionReport {
  table: string;
  created: string[];
  /** Partitions made by moving rows out of the default partition. */
  moved: string[];
  dropped: string[];
  /** Expired rows deleted from the default partition. */
  deletedRows: number;
  /** Monthly partitions after the turn. */
  partitions: number;
  /** End of the last monthly partition, or null when there is none. */
  coveredUntil: Date | null;
}

const id = (name: string): RawBuilder<unknown> => sql.id(name);

export interface RetentionOptions {
  /** Months past the current one to make partitions for. */
  monthsAhead?: number;
  /**
   * How long a partition change waits for the table's lock before giving up
   * until the next turn, so a long query never queues writers behind it.
   */
  lockTimeoutMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5000;

/**
 * A transaction that changes `table`'s partitions. Making, attaching or
 * dropping a partition also changes the foreign keys it shares with its
 * parent, which locks the tables they reference (projects, environments,
 * users) after the partition itself. Writers take those locks the other way
 * round: a flag change updates its environment, then inserts its audit
 * entry. So the referenced tables are locked first, in the order writers use,
 * and a writer that holds one is waited for instead of deadlocked with.
 */
async function inTransaction<T>(
  conn: Kysely<Database>,
  lockTimeoutMs: number,
  table: string,
  fn: () => Promise<T>,
): Promise<T> {
  await sql`BEGIN`.execute(conn);
  try {
    await sql
      .raw(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(lockTimeoutMs))}`)
      .execute(conn);
    const referenced = await sql<{ name: string }>`
      SELECT DISTINCT confrelid::regclass::text AS name FROM pg_constraint
      WHERE conrelid = to_regclass(${table}) AND contype = 'f' AND confrelid <> conrelid
      ORDER BY name`.execute(conn);
    if (referenced.rows.length > 0) {
      await sql`LOCK TABLE ${sql.join(referenced.rows.map((r) => sql.table(r.name)))}
        IN SHARE ROW EXCLUSIVE MODE`.execute(conn);
    }
    const result = await fn();
    await sql`COMMIT`.execute(conn);
    return result;
  } catch (err) {
    await sql`ROLLBACK`.execute(conn);
    throw err;
  }
}

/** Insertable columns, so rows can be copied whatever generated columns the table has. */
async function copyColumns(conn: Kysely<Database>, table: string) {
  const rows = await sql<{ name: string; identity: string }>`
    SELECT attname AS name, attidentity AS identity FROM pg_attribute
    WHERE attrelid = to_regclass(${table}) AND attnum > 0 AND NOT attisdropped
      AND attgenerated = ''
    ORDER BY attnum`.execute(conn);
  return {
    list: sql.join(rows.rows.map((r) => id(r.name))),
    identity: rows.rows.some((r) => r.identity !== ''),
  };
}

/**
 * Creates the partition for one month. When the default partition holds rows
 * of that month, it is detached, the rows are moved into the new partition
 * and it is attached again, all in one transaction.
 */
async function createMonth(
  conn: Kysely<Database>,
  t: RetainedTable,
  from: Date,
  lockTimeoutMs: number,
): Promise<'created' | 'moved'> {
  const to = monthStart(from, 1);
  const name = partitionName(t.table, from);
  const fallback = `${t.table}_default`;
  const col = id(t.column);
  const waiting = await sql<{ found: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ${id(fallback)} WHERE ${col} >= ${from} AND ${col} < ${to}
    ) AS found`.execute(conn);
  if (waiting.rows[0]?.found !== true) {
    await inTransaction(conn, lockTimeoutMs, t.table, () =>
      sql`CREATE TABLE ${id(name)} PARTITION OF ${id(t.table)}
        FOR VALUES FROM (${sql.lit(from.toISOString())}) TO (${sql.lit(to.toISOString())})`.execute(
        conn,
      ),
    );
    return 'created';
  }
  const columns = await copyColumns(conn, t.table);
  await inTransaction(conn, lockTimeoutMs, t.table, async () => {
    // Detaching takes the parent's lock for the whole move; the default
    // partition only holds strays, so this is short.
    await sql`ALTER TABLE ${id(t.table)} DETACH PARTITION ${id(fallback)}`.execute(conn);
    await sql`CREATE TABLE ${id(name)} PARTITION OF ${id(t.table)}
      FOR VALUES FROM (${sql.lit(from.toISOString())}) TO (${sql.lit(to.toISOString())})`.execute(
      conn,
    );
    // Straight into the partition: the parent's statement triggers (change
    // notifications, rollup queues) are for new rows, and these only move.
    await sql`INSERT INTO ${id(name)} (${columns.list})
      ${columns.identity ? sql`OVERRIDING SYSTEM VALUE` : sql``}
      SELECT ${columns.list} FROM ${id(fallback)} WHERE ${col} >= ${from} AND ${col} < ${to}`.execute(
      conn,
    );
    await sql`DELETE FROM ${id(fallback)} WHERE ${col} >= ${from} AND ${col} < ${to}`.execute(conn);
    await sql`ALTER TABLE ${id(t.table)} ATTACH PARTITION ${id(fallback)} DEFAULT`.execute(conn);
  });
  return 'moved';
}

/** Applies one policy on a connection that holds the retention lock. */
export async function applyRetention(
  conn: Kysely<Database>,
  policy: RetentionPolicy,
  now: Date,
  options: RetentionOptions = {},
): Promise<RetentionReport> {
  const monthsAhead = options.monthsAhead ?? PARTITION_MONTHS_AHEAD;
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const report: RetentionReport = {
    table: policy.table,
    created: [],
    moved: [],
    dropped: [],
    deletedRows: 0,
    partitions: 0,
    coveredUntil: null,
  };
  const cutoff = retentionCutoff(policy, now);
  const expired = (to: Date) => cutoff !== null && to.getTime() <= cutoff.getTime();
  const last = monthStart(now, monthsAhead);
  const col = id(policy.column);
  const fallback = id(`${policy.table}_default`);

  const existing = new Set((await listPartitions(conn, policy.table)).map((p) => p.from.getTime()));
  const wanted: Date[] = [];
  for (let m = monthStart(now, -1); m.getTime() <= last.getTime(); m = monthStart(m, 1)) {
    wanted.push(m);
  }
  // Months of rows waiting in the default partition, within the policy and
  // no further ahead than partitions are made.
  const strays = await sql<{ month: Date }>`
    SELECT DISTINCT date_trunc('month', ${col}, 'UTC') AS month FROM ${fallback}
    WHERE ${col} < ${monthStart(last, 1)}
      ${cutoff === null ? sql`` : sql`AND ${col} >= ${monthStart(cutoff)}`}
    ORDER BY month LIMIT ${MOVES_PER_TURN}`.execute(conn);
  for (const s of strays.rows) wanted.push(new Date(s.month));

  for (const from of wanted) {
    if (existing.has(from.getTime()) || expired(monthStart(from, 1))) continue;
    const how = await createMonth(conn, policy, from, lockTimeoutMs);
    existing.add(from.getTime());
    (how === 'created' ? report.created : report.moved).push(partitionName(policy.table, from));
  }

  const partitions = await listPartitions(conn, policy.table);
  for (const p of partitions) {
    if (!expired(p.to)) continue;
    await inTransaction(conn, lockTimeoutMs, policy.table, () =>
      sql`DROP TABLE ${id(p.name)}`.execute(conn),
    );
    report.dropped.push(p.name);
  }
  if (cutoff !== null) {
    const deleted = await sql`
      DELETE FROM ${fallback} WHERE ctid IN (
        SELECT ctid FROM ${fallback} WHERE ${col} < ${cutoff} LIMIT ${DEFAULT_DELETE_BATCH}
      )`.execute(conn);
    report.deletedRows = Number(deleted.numAffectedRows ?? 0n);
  }
  const kept = partitions.filter((p) => !report.dropped.includes(p.name));
  report.partitions = kept.length;
  report.coveredUntil = kept.at(-1)?.to ?? null;
  return report;
}

/**
 * Runs every policy under a session advisory lock, so one instance at a time
 * changes partitions. Returns null when another instance holds the lock.
 * A policy that fails (a lock timeout, say) doesn't stop the others; its
 * error is returned with the reports of those that ran.
 */
export async function runRetention(
  db: Db,
  policies: readonly RetentionPolicy[],
  now: Date,
  options: RetentionOptions = {},
): Promise<{ reports: RetentionReport[]; errors: { table: string; err: unknown }[] } | null> {
  return db.connection().execute(async (conn) => {
    const lock = await sql<{ locked: boolean }>`
      SELECT pg_try_advisory_lock(hashtext('flagship.retention')) AS locked`.execute(conn);
    if (lock.rows[0]?.locked !== true) return null;
    try {
      const reports: RetentionReport[] = [];
      const errors: { table: string; err: unknown }[] = [];
      for (const policy of policies) {
        try {
          reports.push(await applyRetention(conn, policy, now, options));
        } catch (err) {
          errors.push({ table: policy.table, err });
        }
      }
      return { reports, errors };
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext('flagship.retention'))`.execute(conn);
    }
  });
}

/** The housekeeping job: returns the partitions dropped plus the stray rows deleted. */
export function retentionMaintenance(o: {
  db: Db;
  metrics: Metrics;
  logger: Logger;
  policies: readonly RetentionPolicy[];
  options?: RetentionOptions;
}) {
  return async (now: Date): Promise<number> => {
    let result;
    try {
      result = await runRetention(o.db, o.policies, now, o.options);
    } catch (err) {
      o.metrics.retentionRuns.inc({ result: 'error' });
      throw err;
    }
    if (result === null) {
      o.metrics.retentionRuns.inc({ result: 'busy' });
      return 0;
    }
    let removed = 0;
    for (const r of result.reports) {
      removed += r.dropped.length + r.deletedRows;
      if (r.dropped.length > 0) {
        o.metrics.retentionDropped.inc({ table: r.table }, r.dropped.length);
      }
      o.metrics.retentionPartitions.set(r.partitions, { table: r.table });
      o.metrics.retentionCoveredUntil.set(
        r.coveredUntil === null ? 0 : r.coveredUntil.getTime() / 1000,
        { table: r.table },
      );
      if (r.created.length + r.moved.length + r.dropped.length + r.deletedRows > 0) {
        o.logger.info(
          {
            table: r.table,
            created: r.created,
            moved: r.moved,
            dropped: r.dropped,
            deletedRows: r.deletedRows,
          },
          'retention applied',
        );
      }
    }
    for (const e of result.errors) {
      o.logger.warn({ err: e.err, table: e.table }, 'retention failed');
    }
    o.metrics.retentionRuns.inc({ result: result.errors.length === 0 ? 'ok' : 'error' });
    return removed;
  };
}
