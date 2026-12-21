import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../../test/db.js';
import { createDatabase, migrate, type Db } from '../db/database.js';
import { createLogger } from '../log.js';
import { createMetrics } from '../metrics.js';
import {
  applyRetention,
  DEFAULT_RETENTION_DAYS,
  listPartitions,
  monthStart,
  partitionName,
  retentionCutoff,
  retentionMaintenance,
  retentionPolicies,
  runRetention,
  type RetentionPolicy,
} from './retention.js';

const DAY = 86_400_000;

describe('retention helpers', () => {
  it('works in UTC months', () => {
    const at = new Date('2027-01-31T23:59:59.999Z');
    expect(monthStart(at).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(monthStart(at, 1).toISOString()).toBe('2027-02-01T00:00:00.000Z');
    expect(monthStart(at, -1).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(monthStart(at, 12).toISOString()).toBe('2028-01-01T00:00:00.000Z');
    expect(partitionName('audit_log', monthStart(at, -1))).toBe('audit_log_p202612');
    expect(partitionName('audit_log', monthStart(at, 8))).toBe('audit_log_p202709');
  });

  it('keeps everything under a 0 policy and cuts at now minus the days otherwise', () => {
    const now = new Date('2027-03-01T12:00:00Z');
    expect(retentionCutoff({ days: 0 }, now)).toBe(null);
    expect(retentionCutoff({ days: 31 }, now)?.toISOString()).toBe('2027-01-29T12:00:00.000Z');
  });

  it('maps each kind to its table, with defaults for what is not set', () => {
    expect(retentionPolicies({ audit: 0 })).toEqual([
      { kind: 'exposures', table: 'exposure_counts', column: 'hour', days: 400 },
      { kind: 'events', table: 'conversion_events', column: 'occurred_at', days: 400 },
      { kind: 'audit', table: 'audit_log', column: 'created_at', days: 0 },
    ]);
    expect(DEFAULT_RETENTION_DAYS).toEqual({ exposures: 400, events: 400, audit: 730 });
  });
});

let db: Db;
let drop: () => Promise<void>;
let env: string;

beforeAll(async () => {
  const t = await createTestDatabase();
  drop = t.drop;
  ({ db } = createDatabase({ url: t.url, maxConnections: 6 }));
  await migrate(db);
  const project = await db
    .insertInto('projects')
    .values({ key: 'p', name: 'P' })
    .returning('id')
    .executeTakeFirstOrThrow();
  env = (
    await db
      .insertInto('environments')
      .values({ project_id: project.id, key: 'prod', name: 'Prod' })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
});

afterAll(async () => {
  await db.destroy();
  await drop();
});

/** Months from the real clock: the migration made partitions around it. */
const real = monthStart(new Date());

async function partitionMonths(table: string): Promise<string[]> {
  return (await listPartitions(db, table)).map((p) => p.name.slice(table.length + 2));
}

const ym = (d: Date) => partitionName('', d).slice(2);

async function where(table: string, column: string, at: Date): Promise<string | undefined> {
  const r = await sql<{ part: string }>`
    SELECT tableoid::regclass::text AS part FROM ${sql.id(table)}
    WHERE ${sql.id(column)} = ${at}`.execute(db);
  return r.rows[0]?.part;
}

async function exposure(hour: Date, count = 1): Promise<void> {
  await db
    .insertInto('exposure_counts')
    .values({ environment_id: env, flag_key: 'f', hour, variant: 'on', count })
    .execute();
}

async function conversion(id: string, at: Date): Promise<void> {
  await db
    .insertInto('conversion_events')
    .values({
      environment_id: env,
      id,
      event_key: 'buy',
      context_key: 'u1',
      value: null,
      occurred_at: at,
      received_at: at,
    })
    .execute();
}

async function audit(key: string, at: Date): Promise<number> {
  const r = await sql<{ id: number }>`
    INSERT INTO audit_log (actor_name, action, target_type, target_key, created_at, reason)
    VALUES ('Dana', 'flag.update', 'flag', ${key}, ${at}, 'INC-42') RETURNING id`.execute(db);
  return r.rows[0]?.id ?? 0;
}

describe('applying retention', () => {
  const policy = (table: RetentionPolicy['table'], days: number): RetentionPolicy => {
    const p = retentionPolicies().find((x) => x.table === table);
    if (p === undefined) throw new Error(table);
    return { ...p, days };
  };

  beforeEach(async () => {
    await db.deleteFrom('exposure_counts').execute();
    await db.deleteFrom('conversion_events').execute();
    await db.deleteFrom('audit_log').execute();
  });

  it('makes partitions from last month to three ahead, and nothing when they exist', async () => {
    const now = new Date(monthStart(real, 2).getTime() + 10 * DAY);
    const report = await applyRetention(db, policy('exposure_counts', 400), now);
    // The migration made up to three months past the real clock.
    expect(report.created).toEqual([
      `exposure_counts_p${ym(monthStart(real, 4))}`,
      `exposure_counts_p${ym(monthStart(real, 5))}`,
    ]);
    expect(report).toMatchObject({ moved: [], dropped: [], deletedRows: 0 });
    expect(report.coveredUntil).toEqual(monthStart(real, 6));
    const months = await partitionMonths('exposure_counts');
    expect(months).toContain(ym(monthStart(real, 1)));
    expect(months.at(-1)).toBe(ym(monthStart(real, 5)));
    expect(report.partitions).toBe(months.length);

    const again = await applyRetention(db, policy('exposure_counts', 400), now);
    expect(again).toMatchObject({ created: [], moved: [], dropped: [] });

    // A new row lands in its month, not the default partition.
    const hour = new Date(monthStart(real, 5).getTime() + 3_600_000);
    await exposure(hour);
    expect(await where('exposure_counts', 'hour', hour)).toBe(
      `exposure_counts_p${ym(monthStart(real, 5))}`,
    );
  });

  it('drops each month that ends by the cutoff, and keeps the month holding it', async () => {
    // Last month's partition, made by a turn last month.
    await applyRetention(db, policy('conversion_events', 0), real);
    const old = new Date(monthStart(real, -1).getTime() + 5 * DAY);
    const recent = new Date(real.getTime() + DAY);
    await conversion('old', old);
    expect(await where('conversion_events', 'occurred_at', old)).toBe(
      `conversion_events_p${ym(monthStart(real, -1))}`,
    );
    await conversion('recent', recent);
    // A cutoff exactly at the start of this month: last month ends there.
    const now = new Date(real.getTime() + 31 * DAY);
    const report = await applyRetention(db, policy('conversion_events', 31), now);
    expect(report.dropped).toContain(`conversion_events_p${ym(monthStart(real, -1))}`);
    expect(report.dropped).not.toContain(`conversion_events_p${ym(real)}`);
    const months = await partitionMonths('conversion_events');
    expect(months[0]).toBe(ym(real));
    const ids = await db.selectFrom('conversion_events').select('id').execute();
    expect(ids).toEqual([{ id: 'recent' }]);
    expect(report.deletedRows).toBe(0);
    expect(report.partitions).toBe(months.length);
  });

  it('never drops under a 0 policy', async () => {
    const first = (await partitionMonths('audit_log'))[0];
    const far = new Date(monthStart(real, 120).getTime());
    const report = await applyRetention(db, policy('audit_log', 0), far, { monthsAhead: 0 });
    expect(report.dropped).toEqual([]);
    expect(report.deletedRows).toBe(0);
    expect((await partitionMonths('audit_log'))[0]).toBe(first);
    // Only last month and this one are made so far ahead, not every month between.
    expect(report.created).toEqual([
      `audit_log_p${ym(monthStart(real, 119))}`,
      `audit_log_p${ym(monthStart(real, 120))}`,
    ]);
    await sql`DROP TABLE ${sql.id(`audit_log_p${ym(monthStart(real, 119))}`)}`.execute(db);
    await sql`DROP TABLE ${sql.id(`audit_log_p${ym(monthStart(real, 120))}`)}`.execute(db);
  });

  it('moves rows from the default partition into their month, keeping audit ids and search', async () => {
    // Twenty months ahead has no partition yet, so these land in the default.
    const month = monthStart(real, 20);
    const at = new Date(month.getTime() + 2 * DAY);
    const first = await audit('stray-1', at);
    const second = await audit('stray-2', new Date(at.getTime() + 1000));
    expect(await where('audit_log', 'created_at', at)).toBe('audit_log_default');

    // A turn run now (by the real clock) moves them, as they are within the policy.
    const report = await applyRetention(db, policy('audit_log', 730), new Date());
    expect(report.moved).toEqual([]);
    const later = await applyRetention(db, policy('audit_log', 730), new Date(), {
      monthsAhead: 24,
    });
    expect(later.moved).toEqual([`audit_log_p${ym(month)}`]);
    expect(later.created).not.toContain(`audit_log_p${ym(month)}`);
    expect(await where('audit_log', 'created_at', at)).toBe(`audit_log_p${ym(month)}`);
    const rows = await sql<{ id: number; target_key: string }>`
      SELECT id, target_key FROM audit_log
      WHERE search @@ phraseto_tsquery('simple', 'INC 42') ORDER BY id`.execute(db);
    expect(rows.rows).toEqual([
      { id: first, target_key: 'stray-1' },
      { id: second, target_key: 'stray-2' },
    ]);
    const defaults = await sql`SELECT 1 FROM audit_log_default`.execute(db);
    expect(defaults.rows).toEqual([]);
    // The default partition is attached again and still catches strays.
    const far = new Date('2199-01-01T00:00:00Z');
    await audit('far', far);
    expect(await where('audit_log', 'created_at', far)).toBe('audit_log_default');
    // New entries continue the ids.
    expect(await audit('next', new Date())).toBe(Math.max(first, second) + 2);
    for (const m of later.created.concat(later.moved)) {
      if (m > `audit_log_p${ym(monthStart(real, 3))}`) {
        await sql`DROP TABLE ${sql.id(m)}`.execute(db);
      }
    }
  });

  it('moves conversions without queuing them for the rollup again', async () => {
    const month = monthStart(real, 30);
    const at = new Date(month.getTime() + DAY);
    await conversion('late', at);
    expect(await where('conversion_events', 'occurred_at', at)).toBe('conversion_events_default');
    await db.deleteFrom('experiment_rollup_pending').execute();
    const report = await applyRetention(db, policy('conversion_events', 400), new Date(), {
      monthsAhead: 31,
    });
    expect(report.moved).toEqual([`conversion_events_p${ym(month)}`]);
    expect(await where('conversion_events', 'occurred_at', at)).toBe(
      `conversion_events_p${ym(month)}`,
    );
    expect(await db.selectFrom('experiment_rollup_pending').selectAll().execute()).toEqual([]);
    for (const m of report.created.concat(report.moved)) {
      await sql`DROP TABLE ${sql.id(m)}`.execute(db);
    }
  });

  it('deletes expired rows from the default partition, a bounded batch per turn', async () => {
    const now = new Date();
    // Past the migration's oldest partition and the policy: only the default holds these.
    const stale = new Date(monthStart(real, -40).getTime() + DAY);
    await exposure(stale, 7);
    const keep = new Date(monthStart(real, -2).getTime());
    await exposure(keep, 8);
    expect(await where('exposure_counts', 'hour', stale)).toBe('exposure_counts_default');
    const report = await applyRetention(db, policy('exposure_counts', 400), now);
    expect(report.deletedRows).toBe(1);
    // Not past the policy: its month is made and the row moved there.
    expect(report.moved).toEqual([`exposure_counts_p${ym(monthStart(real, -2))}`]);
    const rows = await db.selectFrom('exposure_counts').select('count').execute();
    expect(rows).toEqual([{ count: 8 }]);
  });

  it.each(['created', 'moved', 'dropped'] as const)(
    'never deadlocks with a flag change that writes the audit log (%s partition)',
    async (how) => {
      // A flag change updates its environment, then inserts its audit entry,
      // in one transaction. The partition change starts in between.
      let now: Date;
      let days = 0;
      if (how === 'created') {
        now = new Date(monthStart(real, 2).getTime() + 10 * DAY);
      } else if (how === 'moved') {
        now = real;
        await sql`DROP TABLE ${sql.id(partitionName('audit_log', monthStart(real, 3)))}`.execute(
          db,
        );
        await audit('stray', new Date(monthStart(real, 3).getTime() + DAY));
      } else {
        const oldest = (await listPartitions(db, 'audit_log'))[0];
        if (oldest === undefined) throw new Error('no partitions');
        now = new Date(oldest.to.getTime() + 31 * DAY);
        days = 31;
      }
      const result = await db.connection().execute(async (conn) => {
        await sql`BEGIN`.execute(conn);
        await sql`UPDATE environments SET name = name WHERE id = ${env}`.execute(conn);
        const retention = runRetention(db, [{ ...policy('audit_log', days) }], now, {
          lockTimeoutMs: 10_000,
        });
        // Let it reach the lock it needs and wait there.
        await new Promise((r) => setTimeout(r, 400));
        await sql`INSERT INTO audit_log (actor_name, action, target_type, target_key, environment_id)
          VALUES ('Dana', 'flag.update', 'flag', 'f', ${env})`.execute(conn);
        await sql`COMMIT`.execute(conn);
        return retention;
      });
      expect(result?.errors).toEqual([]);
      // Two months past the ones the migration made; one moved; one expired.
      expect(result?.reports[0]?.[how]).toHaveLength(how === 'created' ? 2 : 1);
      expect(
        await db
          .selectFrom('audit_log')
          .select('target_key')
          .where('target_key', '=', 'f')
          .execute(),
      ).toHaveLength(1);
    },
  );

  it('gives up on a partition it cannot lock, leaving the others to run', async () => {
    const victim = (await listPartitions(db, 'exposure_counts'))[0];
    if (victim === undefined) throw new Error('no partitions');
    const now = new Date(victim.to.getTime() + 31 * DAY);
    const blocker = await db.connection().execute(async (conn) => {
      await sql`BEGIN`.execute(conn);
      await sql`LOCK TABLE ${sql.id(victim.name)} IN ACCESS SHARE MODE`.execute(conn);
      try {
        return await runRetention(
          db,
          [policy('exposure_counts', 31), policy('conversion_events', 0)],
          now,
          { lockTimeoutMs: 50 },
        );
      } finally {
        await sql`ROLLBACK`.execute(conn);
      }
    });
    expect(blocker?.errors.map((e) => e.table)).toEqual(['exposure_counts']);
    expect(String(blocker?.errors[0]?.err)).toMatch(/lock timeout/);
    expect(blocker?.reports.map((r) => r.table)).toEqual(['conversion_events']);
    expect((await listPartitions(db, 'exposure_counts'))[0]?.name).toBe(victim.name);
  });
});

describe('the housekeeping job', () => {
  it('records partitions, coverage and drops, and skips while another instance holds the lock', async () => {
    const metrics = createMetrics();
    const lines: string[] = [];
    const logger = createLogger('info', { write: (l: string) => void lines.push(l) });
    const policies = retentionPolicies({ exposures: 31, events: 0, audit: 0 });
    const job = retentionMaintenance({ db, metrics, logger, policies });

    const oldest = (await listPartitions(db, 'exposure_counts'))[0];
    if (oldest === undefined) throw new Error('no partitions');
    const now = new Date(oldest.to.getTime() + 31 * DAY);
    const removed = await job(now);
    expect(removed).toBeGreaterThanOrEqual(1);
    const text = metrics.registry.render();
    expect(text).toContain('flagship_retention_runs_total{result="ok"} 1');
    expect(text).toMatch(
      /flagship_retention_partitions_dropped_total\{table="exposure_counts"\} [1-9]/,
    );
    expect(text).toMatch(/flagship_retention_partitions\{table="audit_log"\} \d+/);
    const covered =
      /flagship_retention_covered_until_timestamp_seconds\{table="conversion_events"\} (\S+)/.exec(
        text,
      );
    expect(Number(covered?.[1])).toBe(
      (await listPartitions(db, 'conversion_events')).at(-1)!.to.getTime() / 1000,
    );
    expect(lines.some((l) => l.includes('retention applied'))).toBe(true);

    // Another instance holds the lock: this one skips the turn.
    const busy = await db.connection().execute(async (conn) => {
      await sql`SELECT pg_advisory_lock(hashtext('flagship.retention'))`.execute(conn);
      try {
        return await job(now);
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtext('flagship.retention'))`.execute(conn);
      }
    });
    expect(busy).toBe(0);
    expect(metrics.registry.render()).toContain('flagship_retention_runs_total{result="busy"} 1');
  });

  it('counts a turn that failed, and logs each policy that did', async () => {
    const metrics = createMetrics();
    const lines: string[] = [];
    const logger = createLogger('info', { write: (l: string) => void lines.push(l) });
    const missing = { kind: 'audit', table: 'audit_log', column: 'nope', days: 31 } as const;
    await expect(
      retentionMaintenance({ db, metrics, logger, policies: [missing] })(new Date()),
    ).resolves.toBe(0);
    expect(metrics.registry.render()).toContain('flagship_retention_runs_total{result="error"} 1');
    expect(lines.some((l) => l.includes('retention failed'))).toBe(true);

    const broken = createDatabase({ url: 'postgres://nobody@127.0.0.1:1/none' }).db;
    try {
      await expect(
        retentionMaintenance({ db: broken, metrics, logger, policies: [] })(new Date()),
      ).rejects.toThrow();
    } finally {
      await broken.destroy();
    }
    expect(metrics.registry.render()).toContain('flagship_retention_runs_total{result="error"} 2');
  });
});
