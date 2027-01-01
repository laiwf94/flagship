import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../../test/db.js';
import { Migrator } from 'kysely/migration';
import { createDatabase, migrate, type Db } from './database.js';
import { migrations } from './migrations.js';

let drop: () => Promise<void>;
let url: string;
let db: Db;

beforeAll(async () => {
  ({ url, drop } = await createTestDatabase());
  ({ db } = createDatabase({ url }));
});

afterAll(async () => {
  await db.destroy();
  await drop();
});

describe('migrations', () => {
  it('apply concurrently without racing, then are a no-op', async () => {
    const others = [createDatabase({ url }).db, createDatabase({ url }).db];
    const results = await Promise.all([db, ...others].map((d) => migrate(d)));
    const applied = results.flatMap((r) => r.results ?? []).filter((r) => r.status === 'Success');
    expect(applied.map((r) => r.migrationName)).toEqual([
      '001_initial',
      '002_login_attempts',
      '003_flag_config_versions',
      '004_ruleset_change_checksums',
      '005_change_requests',
      '006_segment_change_requests',
      '007_audit_search',
      '008_audit_snapshots',
      '009_flag_lifecycle',
      '010_rollout_plans',
      '011_experiment_events',
      '012_experiment_rollups',
      '013_experiments',
      '014_event_bus',
      '015_webhooks',
      '016_webhook_replays',
      '017_api_tokens',
      '018_rollout_guards',
      '019_flags_managed_by',
      '020_code_references',
      '021_ruleset_snapshots',
      '022_sdk_instances',
      '023_retention_partitions',
      '024_oidc_sign_in',
      '025_project_roles',
      '026_environment_write_role',
      '027_audit_chain',
      '028_segment_context_kind',
      '029_context_catalog',
      '030_segment_files',
    ]);
    await Promise.all(others.map((d) => d.destroy()));

    const again = await migrate(db);
    expect(again.results).toEqual([]);
  });

  it('create the expected tables and indexes', async () => {
    const tables = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name NOT LIKE 'kysely%'
        AND table_name NOT IN (SELECT relname FROM pg_class WHERE relispartition)
      ORDER BY table_name`.execute(db);
    expect(tables.rows.map((r) => r.table_name)).toEqual([
      'api_keys',
      'api_tokens',
      'audit_chain',
      'audit_checkpoints',
      'audit_log',
      'change_request_reviews',
      'change_requests',
      'code_reference_branches',
      'code_references',
      'context_attributes',
      'conversion_events',
      'environments',
      'event_consumers',
      'experiment_exposures',
      'experiment_rollup_conversions',
      'experiment_rollup_dirty',
      'experiment_rollup_exposures',
      'experiment_rollup_pending',
      'experiments',
      'exposure_counts',
      'flag_configs',
      'flag_evaluations',
      'flags',
      'login_attempts',
      'oidc_logins',
      'project_roles',
      'projects',
      'rollout_plans',
      'ruleset_changes',
      'ruleset_deltas',
      'ruleset_snapshots',
      'scheduled_changes',
      'sdk_instances',
      'segment_files',
      'segments',
      'sessions',
      'users',
      'webhook_attempts',
      'webhook_deliveries',
      'webhooks',
    ]);
    const indexes = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`.execute(db);
    expect(indexes.rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining([
        'audit_log_actor_idx',
        'audit_log_chain_idx',
        'audit_chain_pkey',
        'audit_checkpoints_pkey',
        'project_roles_pkey',
        'project_roles_project_idx',
        'sdk_instances_last_seen_idx',
        'sdk_instances_pkey',
        'context_attributes_last_seen_idx',
        'context_attributes_pkey',
        'audit_log_events_idx',
        'event_consumers_pkey',
        'audit_log_project_idx',
        'audit_log_search_idx',
        'audit_log_target_idx',
        'change_request_reviews_request_idx',
        'change_requests_project_idx',
        'change_requests_segment_idx',
        'change_requests_target_idx',
        'code_reference_branches_project_id_repository_branch_key',
        'code_references_flag_idx',
        'code_references_pkey',
        'conversion_events_context_idx',
        'conversion_events_pkey',
        'experiment_exposures_context_idx',
        'experiment_exposures_hour_idx',
        'experiment_exposures_pkey',
        'experiment_rollup_conversions_pkey',
        'experiment_rollup_dirty_pkey',
        'experiment_rollup_dirty_slice_idx',
        'experiment_rollup_exposures_pkey',
        'experiment_rollup_pending_pkey',
        'experiments_project_idx',
        'experiments_project_id_key_key',
        'experiments_running_idx',
        'flag_configs_lifecycle_due_idx',
        'flag_evaluations_pkey',
        'login_attempts_last_at_idx',
        'oidc_logins_expires_idx',
        'users_oidc_identity_key',
        'rollout_plans_due_idx',
        'rollout_plans_flag_idx',
        'rollout_plans_guarded_idx',
        'rollout_plans_live_idx',
        'scheduled_changes_due_idx',
        'sessions_expires_idx',
        'api_keys_key_hash_key',
        'api_tokens_expires_idx',
        'api_tokens_token_hash_key',
        'api_tokens_user_idx',
        'webhook_attempts_pkey',
        'webhook_deliveries_completed_idx',
        'webhook_deliveries_due_idx',
        'webhook_deliveries_replay_idx',
        'webhook_deliveries_webhook_idx',
        'webhooks_project_idx',
      ]),
    );
  });

  it('enforce constraints the application relies on', async () => {
    await expect(
      db
        .insertInto('users')
        .values({ email: 'Alice@Example.com', name: 'A', password_hash: 'x', role: 'admin' })
        .execute(),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db
        .insertInto('users')
        .values({ email: 'a@example.com', name: 'A', password_hash: 'x', role: 'root' as never })
        .execute(),
    ).rejects.toThrow(/check constraint/);
    const project = await db
      .insertInto('projects')
      .values({ key: 'constraints', name: 'C' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await expect(
      db
        .insertInto('environments')
        .values({ project_id: project.id, key: 'prod', name: 'P', required_approvals: 6 })
        .execute(),
    ).rejects.toThrow(/check constraint/);
  });

  it('give every change request exactly one target, and version 0 only to segments', async () => {
    await sql`INSERT INTO projects (key, name) VALUES ('targets', 'T')`.execute(db);
    await sql`INSERT INTO environments (project_id, key, name)
      SELECT id, 'prod', 'Prod' FROM projects WHERE key = 'targets'`.execute(db);
    await sql`INSERT INTO flags (project_id, key, name, type, variants, salt)
      SELECT id, 'f', 'f', 'boolean', '[]', 'f' FROM projects WHERE key = 'targets'`.execute(db);
    const insert = (flag: boolean, segment: string | null, baseVersion: number) =>
      sql`INSERT INTO change_requests (project_id, environment_id, flag_id, segment_key, title,
          base_version, base, proposed, author_name)
        SELECT projects.id, environments.id, ${flag ? sql`flags.id` : null}, ${segment}, 't',
          ${baseVersion}, 'null', 'null', 'a'
        FROM projects JOIN environments ON environments.project_id = projects.id
          JOIN flags ON flags.project_id = projects.id
        WHERE projects.key = 'targets'`.execute(db);
    await insert(true, null, 1);
    await insert(false, 'beta', 0);
    await expect(insert(true, 'beta', 1)).rejects.toThrow(/change_requests_one_target/);
    await expect(insert(false, null, 1)).rejects.toThrow(/change_requests_one_target/);
    await expect(insert(true, null, 0)).rejects.toThrow(/change_requests_base_version_check/);
    await expect(insert(false, 'beta', -1)).rejects.toThrow(/change_requests_base_version_check/);
  });

  it('index audit text for search and check reasons and links', async () => {
    const insert = (reason: string | null, link: string | null) =>
      sql`INSERT INTO audit_log (actor_name, action, target_type, target_key, reason, link)
        VALUES ('Dana', 'flag.kill_switch', 'flag', 'checkout-v2', ${reason}, ${link})`.execute(db);
    await insert('Rollback after INC-42 latency', 'https://tickets.example.com/INC-42');
    const hit = (query: string) =>
      sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_log
        WHERE search @@ websearch_to_tsquery('simple', ${query})`.execute(db);
    for (const q of ['latency', 'checkout', '"checkout v2"', 'dana', '"inc 42"', 'kill switch']) {
      expect((await hit(q)).rows[0]?.n, q).toBe(1);
    }
    expect((await hit('latency -dana')).rows[0]?.n).toBe(0);
    await expect(insert('', null)).rejects.toThrow(/audit_log_reason_check/);
    await expect(insert(null, 'ftp://x')).rejects.toThrow(/audit_log_link_check/);
    await expect(insert('x'.repeat(1001), null)).rejects.toThrow(/audit_log_reason_check/);
  });

  it('survives idle connections being cut', async () => {
    const errors: Error[] = [];
    const own = createDatabase({ url, onConnectionError: (e) => errors.push(e) });
    await sql`SELECT 1`.execute(own.db);
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND application_name = ''`.execute(db);
    for (let i = 0; i < 50 && errors.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(errors.length).toBeGreaterThan(0);
    const r = await sql<{ n: number }>`SELECT 1 AS n`.execute(own.db);
    expect(r.rows[0]?.n).toBe(1);
    await own.db.destroy();
    await sql`SELECT 1`.execute(db);
  });

  it('survives a checked-out connection being cut between statements of a transaction', async () => {
    const errors: Error[] = [];
    const own = createDatabase({
      url,
      maxConnections: 1,
      onConnectionError: (e) => errors.push(e),
    });
    const outcome = own.db.transaction().execute(async (trx) => {
      const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx);
      await sql`SELECT pg_terminate_backend(${rows[0]!.pid})`.execute(db);
      // The FATAL arrives while no query is running on this client.
      for (let i = 0; i < 50 && errors.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await sql`SELECT 1`.execute(trx);
    });
    await expect(outcome).rejects.toThrow();
    expect(errors.length).toBeGreaterThan(0);
    // The dead client was dropped, so the pool's only slot works again.
    const r = await sql<{ n: number }>`SELECT 1 AS n`.execute(own.db);
    expect(r.rows[0]?.n).toBe(1);
    await own.db.destroy();
  });

  it("backfill each environment's targeting version from the flag version", async () => {
    const fresh = await createTestDatabase();
    const { db: old } = createDatabase({ url: fresh.url });
    try {
      const migrator = new Migrator({
        db: old,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      });
      const upTo = await migrator.migrateTo('002_login_attempts');
      expect(upTo.error).toBeUndefined();
      await sql`INSERT INTO projects (key, name) VALUES ('p', 'P')`.execute(old);
      await sql`INSERT INTO environments (project_id, key, name)
        SELECT id, e, e FROM projects, unnest(ARRAY['dev', 'prod']) AS e`.execute(old);
      await sql`INSERT INTO flags (project_id, key, name, type, variants, salt, version)
        SELECT id, f.key, f.key, 'boolean', '[]', f.key, f.version FROM projects,
          (VALUES ('fresh', 1), ('edited', 7)) AS f (key, version)`.execute(old);
      await sql`INSERT INTO flag_configs (environment_id, flag_id, off_variant, fallthrough)
        SELECT environments.id, flags.id, 'off', '{"variant":"off"}'
        FROM environments CROSS JOIN flags`.execute(old);

      await migrate(old);
      const rows = await sql<{ flag: string; env: string; version: number }>`
        SELECT flags.key AS flag, environments.key AS env, flag_configs.version
        FROM flag_configs
        JOIN flags ON flags.id = flag_configs.flag_id
        JOIN environments ON environments.id = flag_configs.environment_id
        ORDER BY 1, 2`.execute(old);
      expect(rows.rows).toEqual([
        { flag: 'edited', env: 'dev', version: 7 },
        { flag: 'edited', env: 'prod', version: 7 },
        { flag: 'fresh', env: 'dev', version: 1 },
        { flag: 'fresh', env: 'prod', version: 1 },
      ]);
      await expect(sql`UPDATE flag_configs SET version = 0`.execute(old)).rejects.toThrow(
        /check constraint/,
      );
    } finally {
      await old.destroy();
      await fresh.drop();
    }
  });

  it('mark earlier entries that changed live state as restorable snapshots', async () => {
    const fresh = await createTestDatabase();
    const { db: old } = createDatabase({ url: fresh.url });
    try {
      const migrator = new Migrator({
        db: old,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      });
      expect((await migrator.migrateTo('007_audit_search')).error).toBeUndefined();
      const actions = [
        ['flag.create', 'flag'],
        ['flag.update', 'flag'],
        ['flag.archive', 'flag'],
        ['flag.config.update', 'flag'],
        ['flag.kill_switch', 'flag'],
        ['flag.schedule.apply', 'flag'],
        ['flag.change_request.open', 'flag'],
        ['flag.change_request.apply', 'flag'],
        ['segment.create', 'segment'],
        ['segment.delete', 'segment'],
        ['segment.change_request.approve', 'segment'],
        ['segment.change_request.apply', 'segment'],
        ['api_key.create', 'api_key'],
      ];
      for (const [action, type] of actions) {
        await sql`INSERT INTO audit_log (actor_name, action, target_type, target_key)
          VALUES ('x', ${action}, ${type}, 'k')`.execute(old);
      }
      await migrate(old);
      const rows = await sql<{ action: string; snapshot: string | null }>`
        SELECT action, snapshot FROM audit_log ORDER BY id`.execute(old);
      expect(Object.fromEntries(rows.rows.map((r) => [r.action, r.snapshot]))).toEqual({
        'flag.create': 'flag',
        'flag.update': 'flag',
        'flag.archive': null,
        'flag.config.update': 'targeting',
        'flag.kill_switch': 'targeting',
        'flag.schedule.apply': 'targeting',
        'flag.change_request.open': null,
        'flag.change_request.apply': 'targeting',
        'segment.create': 'segment',
        'segment.delete': 'segment',
        'segment.change_request.approve': null,
        'segment.change_request.apply': 'segment',
        'api_key.create': null,
      });
      await expect(sql`UPDATE audit_log SET snapshot = 'project'`.execute(old)).rejects.toThrow(
        /check constraint/,
      );
    } finally {
      await old.destroy();
      await fresh.drop();
    }
  });

  it('stamp new entries with their transaction, and give older ones the lowest id for the audit chain', async () => {
    const fresh = await createTestDatabase();
    const { db: old } = createDatabase({ url: fresh.url });
    try {
      const migrator = new Migrator({
        db: old,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      });
      expect((await migrator.migrateTo('013_experiments')).error).toBeUndefined();
      await sql`INSERT INTO audit_log (actor_name, action, target_type, target_key)
        VALUES ('a', 'flag.create', 'flag', 'old')`.execute(old);
      expect((await migrator.migrateTo('026_environment_write_role')).error).toBeUndefined();
      await old.transaction().execute(async (trx) => {
        await sql`INSERT INTO audit_log (actor_name, action, target_type, target_key)
          VALUES ('a', 'flag.create', 'flag', 'new1'), ('a', 'flag.create', 'flag', 'new2')`.execute(
          trx,
        );
      });
      const read = async () =>
        (
          await sql<{ target_key: string; tx: string | null }>`
            SELECT target_key, tx::text AS tx FROM audit_log ORDER BY id`.execute(old)
        ).rows;
      const before = await read();
      expect(before[0]).toEqual({ target_key: 'old', tx: null });
      // Both entries of one transaction carry its id.
      expect(before[1]?.tx).toMatch(/^\d+$/);
      expect(before[2]?.tx).toBe(before[1]?.tx);
      await expect(
        sql`INSERT INTO event_consumers (name, tx, audit_id) VALUES ('Bad', '1', 0)`.execute(old),
      ).rejects.toThrow(/check constraint/);

      // The chain's consumer starts before every entry, the old one first.
      await migrate(old);
      const after = await read();
      expect(after.map((r) => r.tx)).toEqual(['1', before[1]?.tx, before[1]?.tx]);
      const consumer = await sql<{ tx: string; audit_id: number }>`
        SELECT tx::text AS tx, audit_id FROM event_consumers WHERE name = 'audit.chain'`.execute(
        old,
      );
      expect(consumer.rows).toEqual([{ tx: '0', audit_id: 0 }]);
      const head = await sql<{ seq: number; hash: string }>`
        SELECT seq, hash FROM audit_chain`.execute(old);
      expect(head.rows).toEqual([{ seq: 0, hash: '0'.repeat(64) }]);
    } finally {
      await old.destroy();
      await fresh.drop();
    }
  });

  it('backfill when each flag was last evaluated from the stored exposure counts', async () => {
    const fresh = await createTestDatabase();
    const { db: old } = createDatabase({ url: fresh.url });
    try {
      const migrator = new Migrator({
        db: old,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      });
      expect((await migrator.migrateTo('008_audit_snapshots')).error).toBeUndefined();
      await sql`INSERT INTO projects (key, name) VALUES ('p', 'P')`.execute(old);
      await sql`INSERT INTO environments (project_id, key, name)
        SELECT id, e, e FROM projects, unnest(ARRAY['dev', 'prod']) AS e`.execute(old);
      await sql`INSERT INTO exposure_counts (environment_id, flag_key, hour, variant, count)
        SELECT environments.id, c.flag, c.hour::timestamptz, c.variant, 1
        FROM environments, (VALUES
          ('dev', 'checkout', '2030-01-01T10:00:00Z', 'on'),
          ('dev', 'checkout', '2030-01-03T07:00:00Z', 'off'),
          ('prod', 'checkout', '2030-01-02T00:00:00Z', 'on'),
          ('prod', 'search', '2030-01-01T00:00:00Z', 'a')
        ) AS c (env, flag, hour, variant)
        WHERE environments.key = c.env`.execute(old);
      await migrate(old);
      const rows = await sql<{ env: string; flag_key: string; last_evaluated_at: Date }>`
        SELECT environments.key AS env, flag_key, last_evaluated_at FROM flag_evaluations
        JOIN environments ON environments.id = environment_id ORDER BY 1, 2`.execute(old);
      expect(rows.rows.map((r) => [r.env, r.flag_key, r.last_evaluated_at.toISOString()])).toEqual([
        ['dev', 'checkout', '2030-01-03T07:00:00.000Z'],
        ['prod', 'checkout', '2030-01-02T00:00:00.000Z'],
        ['prod', 'search', '2030-01-01T00:00:00.000Z'],
      ]);
      await sql`INSERT INTO flags (project_id, key, name, type, variants, salt)
        SELECT id, 'checkout', 'c', 'boolean', '[]', 'c' FROM projects`.execute(old);
      await sql`INSERT INTO flag_configs (environment_id, flag_id, off_variant, fallthrough)
        SELECT environments.id, flags.id, 'off', '{"variant":"off"}' FROM environments, flags`.execute(
        old,
      );
      const stages = await sql<{ lifecycle_stage: string | null }>`
        SELECT lifecycle_stage FROM flag_configs`.execute(old);
      expect(stages.rows).toEqual([{ lifecycle_stage: null }, { lifecycle_stage: null }]);
      await sql`UPDATE flag_configs SET lifecycle_stage = 'launched'`.execute(old);
      await expect(
        sql`UPDATE flag_configs SET lifecycle_stage = 'stale'`.execute(old),
      ).rejects.toThrow(/check constraint/);
    } finally {
      await old.destroy();
      await fresh.drop();
    }
  });

  it('partition exposure counts, conversions and the audit log by month, keeping every row', async () => {
    const fresh = await createTestDatabase();
    const { db: old } = createDatabase({ url: fresh.url });
    try {
      const migrator = new Migrator({
        db: old,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      });
      expect((await migrator.migrateTo('022_sdk_instances')).error).toBeUndefined();
      await sql`INSERT INTO projects (key, name) VALUES ('p', 'P')`.execute(old);
      await sql`INSERT INTO environments (project_id, key, name)
        SELECT id, 'prod', 'Prod' FROM projects`.execute(old);
      const env = sql`(SELECT id FROM environments)`;
      const lastYear = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 2, 10, 5));
      const far = new Date('2199-06-01T00:00:00Z');
      await sql`INSERT INTO exposure_counts (environment_id, flag_key, hour, variant, count)
        VALUES (${env}, 'checkout', ${lastYear}, 'on', 3), (${env}, 'checkout', now(), 'on', 4),
          (${env}, 'checkout', ${far}, 'on', 5)`.execute(old);
      await sql`INSERT INTO conversion_events
          (environment_id, id, event_key, context_key, value, occurred_at, received_at)
        VALUES (${env}, 'c1', 'purchase', 'u1', 9.5, ${lastYear}, ${lastYear}),
          (${env}, 'c2', 'purchase', 'u2', NULL, now(), now())`.execute(old);
      await sql`INSERT INTO audit_log (actor_name, action, target_type, target_key, created_at, reason)
        VALUES ('a', 'flag.create', 'flag', 'old-one', ${lastYear}, 'INC-7 rollback'),
          ('a', 'flag.update', 'flag', 'recent', now(), NULL)`.execute(old);
      const before = await sql<{ id: number; tx: string | null }>`
        SELECT id, tx::text AS tx FROM audit_log ORDER BY id`.execute(old);
      await migrate(old);

      const parts = await sql<{ parent: string; name: string }>`
        SELECT p.relname AS parent, c.relname AS name FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
        ORDER BY 1, 2`.execute(old);
      const month = (d: Date) =>
        `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const now = new Date();
      for (const table of ['exposure_counts', 'conversion_events', 'audit_log']) {
        const names = parts.rows.filter((r) => r.parent === table).map((r) => r.name);
        // Every month from the oldest row to three months ahead, plus the default.
        expect(names).toContain(`${table}_p${month(lastYear)}`);
        expect(names).toContain(`${table}_p${month(now)}`);
        expect(names).toContain(
          `${table}_p${month(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)))}`,
        );
        expect(names).toContain(`${table}_default`);
        expect(names).not.toContain(`${table}_p219906`);
        // Each month from the oldest row's to the one three months from now, and the default.
        const months =
          (now.getUTCFullYear() - lastYear.getUTCFullYear()) * 12 +
          now.getUTCMonth() -
          lastYear.getUTCMonth() +
          4;
        expect(names).toHaveLength(months + 1);
      }
      const counts = await sql<{ tableoid: string; count: number }>`
        SELECT tableoid::regclass::text AS tableoid, count FROM exposure_counts ORDER BY hour`.execute(
        old,
      );
      expect(counts.rows).toEqual([
        { tableoid: `exposure_counts_p${month(lastYear)}`, count: 3 },
        { tableoid: `exposure_counts_p${month(now)}`, count: 4 },
        // Outside every month made: it waits in the default partition.
        { tableoid: 'exposure_counts_default', count: 5 },
      ]);
      const conversions = await sql<{ id: string; value: number | null }>`
        SELECT id, value FROM conversion_events ORDER BY id`.execute(old);
      expect(conversions.rows).toEqual([
        { id: 'c1', value: 9.5 },
        { id: 'c2', value: null },
      ]);
      // A retried conversion (same id and time) is still counted once, and a
      // new one still queues its context for the rollup.
      await sql`DELETE FROM experiment_rollup_pending`.execute(old);
      await sql`INSERT INTO conversion_events
          (environment_id, id, event_key, context_key, value, occurred_at, received_at)
        SELECT environment_id, id, event_key, context_key, value, occurred_at, now()
        FROM conversion_events WHERE id = 'c2'
        ON CONFLICT (environment_id, id, occurred_at) DO NOTHING`.execute(old);
      expect((await sql`SELECT 1 FROM conversion_events`.execute(old)).rows).toHaveLength(2);
      await sql`INSERT INTO conversion_events
          (environment_id, id, event_key, context_key, value, occurred_at, received_at)
        VALUES (${env}, 'c3', 'purchase', 'u3', NULL, now(), now())`.execute(old);
      const pending = await sql<{ context_key: string }>`
        SELECT context_key FROM experiment_rollup_pending`.execute(old);
      expect(pending.rows).toEqual([{ context_key: 'u3' }]);

      // Audit ids, transaction ids and search survive; new entries continue the ids.
      const after = await sql<{ id: number; tx: string | null }>`
        SELECT id, tx::text AS tx FROM audit_log ORDER BY id`.execute(old);
      expect(after.rows).toEqual(before.rows);
      const hit = await sql<{ target_key: string }>`
        SELECT target_key FROM audit_log
        WHERE search @@ phraseto_tsquery('simple', 'INC 7')`.execute(old);
      expect(hit.rows).toEqual([{ target_key: 'old-one' }]);
      const added = await sql<{ id: number; tx: string | null }>`
        INSERT INTO audit_log (actor_name, action, target_type, target_key)
        VALUES ('a', 'flag.update', 'flag', 'next') RETURNING id, tx::text AS tx`.execute(old);
      expect(added.rows[0]?.id).toBe(Math.max(...before.rows.map((r) => r.id)) + 1);
      expect(added.rows[0]?.tx).toMatch(/^\d+$/);
      await expect(
        sql`INSERT INTO audit_log (actor_name, action, target_type, target_key, link)
          VALUES ('a', 'x', 'flag', 'k', 'ftp://nope')`.execute(old),
      ).rejects.toThrow(/check constraint/);
      const leftovers = await sql`SELECT relname FROM pg_class
        WHERE relname LIKE '%unpartitioned%'`.execute(old);
      expect(leftovers.rows).toEqual([]);
      const helper = await sql`SELECT proname FROM pg_proc
        WHERE proname = 'flagship_month_partitions'`.execute(old);
      expect(helper.rows).toEqual([]);
    } finally {
      await old.destroy();
      await fresh.drop();
    }
  });

  it('accept only hex SHA-256 checksums on recorded changes, and none on older rows', async () => {
    await sql`INSERT INTO projects (key, name) VALUES ('sums', 'Sums')`.execute(db);
    await sql`INSERT INTO environments (project_id, key, name)
      SELECT id, 'prod', 'Prod' FROM projects WHERE key = 'sums'`.execute(db);
    const env = sql`(SELECT environments.id FROM environments
      JOIN projects ON projects.id = environments.project_id WHERE projects.key = 'sums')`;
    await sql`INSERT INTO ruleset_changes (environment_id, version, kind, key, value)
      VALUES (${env}, 1, 'flag', 'old', NULL)`.execute(db);
    await sql`INSERT INTO ruleset_changes (environment_id, version, kind, key, value, checksum)
      VALUES (${env}, 2, 'flag', 'new', NULL, ${'a'.repeat(64)})`.execute(db);
    await expect(
      sql`INSERT INTO ruleset_changes (environment_id, version, kind, key, value, checksum)
        VALUES (${env}, 3, 'flag', 'bad', NULL, ${'A'.repeat(64)})`.execute(db),
    ).rejects.toThrow(/check constraint/);
  });

  it('read bigint columns as numbers', async () => {
    const r = await sql<{ n: number }>`SELECT 9007199254740991::bigint AS n`.execute(db);
    expect(r.rows[0]?.n).toBe(Number.MAX_SAFE_INTEGER);
  });
});
