import { sql, type Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

// node-postgres sends parameterised queries through the extended protocol,
// which allows one statement per query, so each migration is a list.
function statements(list: readonly string[]): Migration {
  return {
    async up(db: Kysely<unknown>) {
      for (const statement of list) await sql.raw(statement).execute(db);
    },
  };
}

export const migrations: Record<string, Migration> = {
  '001_initial': statements([
    `CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) <= 254),
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      password_hash text NOT NULL,
      role text NOT NULL CHECK (role IN ('viewer', 'editor', 'admin')),
      disabled_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE sessions (
      token_hash bytea PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      csrf_token text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    )`,
    `CREATE INDEX sessions_user_idx ON sessions (user_id)`,
    `CREATE INDEX sessions_expires_idx ON sessions (expires_at)`,
    `CREATE TABLE projects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      key text NOT NULL UNIQUE,
      name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE environments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      key text NOT NULL,
      name text NOT NULL,
      ruleset_version bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (project_id, key)
    )`,
    `CREATE TABLE api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      kind text NOT NULL CHECK (kind IN ('server', 'client')),
      name text NOT NULL,
      display_prefix text NOT NULL,
      key_hash bytea NOT NULL UNIQUE,
      created_by uuid REFERENCES users (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz,
      revoked_at timestamptz
    )`,
    `CREATE INDEX api_keys_environment_idx ON api_keys (environment_id)`,
    `CREATE TABLE flags (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      key text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      type text NOT NULL CHECK (type IN ('boolean', 'string', 'number', 'json')),
      variants jsonb NOT NULL,
      salt text NOT NULL,
      client_side boolean NOT NULL DEFAULT false,
      version integer NOT NULL DEFAULT 1,
      archived_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (project_id, key)
    )`,
    `CREATE TABLE flag_configs (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_id uuid NOT NULL REFERENCES flags (id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT false,
      off_variant text NOT NULL,
      prerequisites jsonb NOT NULL DEFAULT '[]',
      rules jsonb NOT NULL DEFAULT '[]',
      fallthrough jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (environment_id, flag_id)
    )`,
    `CREATE INDEX flag_configs_flag_idx ON flag_configs (flag_id)`,
    `CREATE TABLE segments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      key text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      included jsonb NOT NULL DEFAULT '[]',
      excluded jsonb NOT NULL DEFAULT '[]',
      rules jsonb NOT NULL DEFAULT '[]',
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (environment_id, key)
    )`,
    `CREATE TABLE audit_log (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id uuid REFERENCES projects (id) ON DELETE CASCADE,
      environment_id uuid REFERENCES environments (id) ON DELETE SET NULL,
      actor_id uuid REFERENCES users (id) ON DELETE SET NULL,
      actor_name text NOT NULL,
      action text NOT NULL,
      target_type text NOT NULL,
      target_key text NOT NULL,
      before jsonb,
      after jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX audit_log_project_idx ON audit_log (project_id, id DESC)`,
    `CREATE INDEX audit_log_target_idx ON audit_log (project_id, target_type, target_key, id DESC)`,
    `CREATE TABLE ruleset_changes (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      version bigint NOT NULL,
      kind text NOT NULL CHECK (kind IN ('flag', 'segment')),
      key text NOT NULL,
      value jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (environment_id, version)
    )`,
    `CREATE TABLE scheduled_changes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      flag_id uuid NOT NULL REFERENCES flags (id) ON DELETE CASCADE,
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      run_at timestamptz NOT NULL,
      change jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'applied', 'failed', 'cancelled')),
      error text,
      created_by uuid REFERENCES users (id) ON DELETE SET NULL,
      created_by_name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz
    )`,
    `CREATE INDEX scheduled_changes_due_idx ON scheduled_changes (run_at) WHERE status = 'pending'`,
    `CREATE INDEX scheduled_changes_flag_idx ON scheduled_changes (flag_id, environment_id)`,
    `CREATE TABLE exposure_counts (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      hour timestamptz NOT NULL,
      variant text NOT NULL,
      count bigint NOT NULL CHECK (count >= 0),
      PRIMARY KEY (environment_id, flag_key, hour, variant)
    )`,
  ]),
  '002_login_attempts': statements([
    `CREATE TABLE login_attempts (
      scope text NOT NULL CHECK (scope IN ('email', 'ip')),
      key text NOT NULL CHECK (length(key) <= 320),
      attempts timestamptz[] NOT NULL,
      last_at timestamptz NOT NULL,
      allowed boolean NOT NULL DEFAULT true,
      PRIMARY KEY (scope, key)
    )`,
    `CREATE INDEX login_attempts_last_at_idx ON login_attempts (last_at)`,
  ]),
  // Targeting gets its own version per environment, so edits to development
  // and production of one flag no longer conflict. flags.version stays as the
  // metadata version. The backfill copies the flag's version so an editor who
  // loaded the flag before the upgrade can still save.
  '003_flag_config_versions': statements([
    `ALTER TABLE flag_configs ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`,
    `UPDATE flag_configs SET version = flags.version
      FROM flags WHERE flags.id = flag_configs.flag_id AND flags.version <> 1`,
  ]),
  // Each recorded change carries the checksum of the ruleset as of that
  // version, so SDKs can verify every patch. Older rows have none and are
  // sent without one; SDKs skip the check for those.
  '004_ruleset_change_checksums': statements([
    `ALTER TABLE ruleset_changes ADD COLUMN checksum text CHECK (checksum ~ '^[0-9a-f]{64}$')`,
  ]),
  // Change requests: a proposed targeting change to one flag in one
  // environment, its reviews, and how many approvals an environment needs.
  // An environment that needs one or more takes targeting changes only
  // through approved requests. `revision` goes up whenever the proposal
  // changes (a rebase), and a review counts only for the revision it saw.
  '005_change_requests': statements([
    `ALTER TABLE environments ADD COLUMN required_approvals smallint NOT NULL DEFAULT 0
      CHECK (required_approvals BETWEEN 0 AND 5)`,
    `CREATE TABLE change_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_id uuid NOT NULL REFERENCES flags (id) ON DELETE CASCADE,
      title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
      description text NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
      base_version integer NOT NULL CHECK (base_version >= 1),
      base jsonb NOT NULL,
      proposed jsonb NOT NULL,
      revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'closed')),
      author_id uuid REFERENCES users (id) ON DELETE SET NULL,
      author_name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      finished_by_name text
    )`,
    `CREATE INDEX change_requests_project_idx ON change_requests (project_id, created_at DESC, id DESC)`,
    `CREATE INDEX change_requests_target_idx ON change_requests (flag_id, environment_id)
      WHERE status = 'open'`,
    `CREATE TABLE change_request_reviews (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      change_request_id uuid NOT NULL REFERENCES change_requests (id) ON DELETE CASCADE,
      revision integer NOT NULL,
      reviewer_id uuid REFERENCES users (id) ON DELETE SET NULL,
      reviewer_name text NOT NULL,
      decision text NOT NULL CHECK (decision IN ('comment', 'approve', 'request_changes')),
      body text NOT NULL DEFAULT '' CHECK (length(body) <= 4000),
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX change_request_reviews_request_idx ON change_request_reviews (change_request_id, id)`,
  ]),
  // A change request targets a flag's targeting or a segment. Segments are
  // per environment and can be created or deleted through a request, so the
  // target is the segment key, the base or proposal is JSON null when the
  // segment is absent on that side, and base version 0 means it didn't exist.
  '006_segment_change_requests': statements([
    `ALTER TABLE change_requests ALTER COLUMN flag_id DROP NOT NULL`,
    `ALTER TABLE change_requests ADD COLUMN segment_key text`,
    `ALTER TABLE change_requests ADD CONSTRAINT change_requests_one_target
      CHECK ((flag_id IS NULL) <> (segment_key IS NULL))`,
    `ALTER TABLE change_requests DROP CONSTRAINT change_requests_base_version_check`,
    `ALTER TABLE change_requests ADD CONSTRAINT change_requests_base_version_check
      CHECK (base_version >= 0 AND (base_version >= 1 OR segment_key IS NOT NULL))`,
    `CREATE INDEX change_requests_segment_idx ON change_requests (environment_id, segment_key)
      WHERE status = 'open' AND segment_key IS NOT NULL`,
  ]),
  // Audit entries carry the reason and ticket link the author gave, and are
  // searchable by text, actor and date. `search` is a generated tsvector over
  // the words people search for (action, target, actor, reason, link) with
  // the 'simple' configuration, so keys and names match as typed rather than
  // stemmed. Separators inside keys, actions, tickets and URLs become spaces
  // first, so "checkout-v2", "kill_switch" and "INC-42" index as words the
  // search query (normalized the same way) can find as phrases. The listing pages by (created_at, id), newest first, so each
  // filter has an index in that order and a date range is an index range.
  // An environment can require a reason, a link or both on every change, and
  // a change request keeps the ones it was proposed with for its apply.
  '007_audit_search': statements([
    `ALTER TABLE audit_log
      ADD COLUMN reason text CHECK (length(reason) BETWEEN 1 AND 1000),
      ADD COLUMN link text CHECK (length(link) <= 2000 AND link ~ '^https?://')`,
    `ALTER TABLE audit_log ADD COLUMN search tsvector GENERATED ALWAYS AS (
      to_tsvector('simple', translate(
        action || ' ' || target_key || ' ' || actor_name || ' ' ||
          coalesce(reason, '') || ' ' || coalesce(link, ''),
        '.-_/:@#?&=+~%', '             '))
    ) STORED`,
    `CREATE INDEX audit_log_search_idx ON audit_log USING gin (search)`,
    `DROP INDEX audit_log_project_idx`,
    `DROP INDEX audit_log_target_idx`,
    `CREATE INDEX audit_log_project_idx ON audit_log (project_id, created_at DESC, id DESC)`,
    `CREATE INDEX audit_log_target_idx
      ON audit_log (project_id, target_type, target_key, created_at DESC, id DESC)`,
    `CREATE INDEX audit_log_actor_idx ON audit_log (project_id, actor_name, created_at DESC, id DESC)`,
    `ALTER TABLE environments
      ADD COLUMN require_reason boolean NOT NULL DEFAULT false,
      ADD COLUMN require_link boolean NOT NULL DEFAULT false`,
    `ALTER TABLE change_requests
      ADD COLUMN reason text CHECK (length(reason) BETWEEN 1 AND 1000),
      ADD COLUMN link text CHECK (length(link) <= 2000 AND link ~ '^https?://')`,
  ]),
  // Entries that changed something live say what their before and after
  // hold in full, so History can put it back: a flag's settings ('flag'), its
  // targeting in one environment ('targeting') or a segment ('segment'). A
  // null side means the target did not exist. Change request openings and
  // reviews carry a proposal rather than live state and stay null. Earlier
  // entries of these actions already stored full state, so they are marked too.
  '008_audit_snapshots': statements([
    `ALTER TABLE audit_log
      ADD COLUMN snapshot text CHECK (snapshot IN ('flag', 'targeting', 'segment'))`,
    `UPDATE audit_log SET snapshot = CASE
        WHEN action IN ('flag.create', 'flag.update') THEN 'flag'
        WHEN action IN ('segment.create', 'segment.update', 'segment.delete',
          'segment.change_request.apply') THEN 'segment'
        ELSE 'targeting'
      END
      WHERE action IN ('flag.create', 'flag.update', 'flag.config.update', 'flag.kill_switch',
        'flag.schedule.apply', 'flag.change_request.apply', 'segment.create', 'segment.update',
        'segment.delete', 'segment.change_request.apply')`,
  ]),
  // Lifecycle: when each flag was last evaluated in each environment, kept
  // from exposure flushes so stale detection doesn't scan hourly counts, and
  // backfilled from the counts already stored (hour precision). The nightly
  // lifecycle check stores the stage it last saw per flag and environment, so
  // a flag becoming stale, or no longer stale, is recorded once in History.
  '009_flag_lifecycle': statements([
    `CREATE TABLE flag_evaluations (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      last_evaluated_at timestamptz NOT NULL,
      PRIMARY KEY (environment_id, flag_key)
    )`,
    `INSERT INTO flag_evaluations (environment_id, flag_key, last_evaluated_at)
      SELECT environment_id, flag_key, max(hour) FROM exposure_counts GROUP BY 1, 2`,
    `ALTER TABLE flag_configs
      ADD COLUMN lifecycle_stage text
        CHECK (lifecycle_stage IN ('new', 'active', 'launched', 'inactive', 'archived')),
      ADD COLUMN lifecycle_checked_at timestamptz`,
    `CREATE INDEX flag_configs_lifecycle_due_idx ON flag_configs (lifecycle_checked_at NULLS FIRST)`,
  ]),
  // Progressive rollouts: a plan steps one serve of a flag in one environment
  // from a small share to everyone. `step` is the index of the step applied
  // last (the first is applied when the plan starts) and `next_at` is when the
  // scheduler loop applies the next one; only an active plan has one, so the
  // due index stays small. One live (active or paused) plan per flag and
  // environment, enforced here as well as under the environment lock.
  '010_rollout_plans': statements([
    `CREATE TABLE rollout_plans (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      flag_id uuid NOT NULL REFERENCES flags (id) ON DELETE CASCADE,
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      plan jsonb NOT NULL,
      status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'paused', 'completed', 'cancelled', 'failed')),
      step integer NOT NULL DEFAULT 0 CHECK (step >= 0),
      next_at timestamptz,
      paused_reason text CHECK (paused_reason IN ('manual', 'kill_switch', 'edited')),
      error text CHECK (length(error) <= 1000),
      created_by uuid REFERENCES users (id) ON DELETE SET NULL,
      created_by_name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      CHECK ((status = 'active') = (next_at IS NOT NULL)),
      CHECK ((status = 'paused') = (paused_reason IS NOT NULL))
    )`,
    `CREATE UNIQUE INDEX rollout_plans_live_idx ON rollout_plans (flag_id, environment_id)
      WHERE status IN ('active', 'paused')`,
    `CREATE INDEX rollout_plans_due_idx ON rollout_plans (next_at) WHERE status = 'active'`,
    `CREATE INDEX rollout_plans_flag_idx ON rollout_plans (flag_id, environment_id, created_at DESC)`,
  ]),
  // Experiment events. `experiment_exposures` keeps the first exposure of each
  // context to each flag (only contexts bucketed by a percentage split are
  // reported), so a conversion is attributed to the variant the context saw
  // first. The earliest report wins whatever order they arrive in, with the
  // variant key breaking a tie. `conversion_events` holds raw conversions; the
  // SDK gives each an id, so a retried batch doesn't count one twice.
  '011_experiment_events': statements([
    `CREATE TABLE experiment_exposures (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      context_key text NOT NULL CHECK (length(context_key) <= 1024),
      variant text NOT NULL,
      first_at timestamptz NOT NULL,
      PRIMARY KEY (environment_id, flag_key, context_key)
    )`,
    `CREATE TABLE conversion_events (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      id text NOT NULL CHECK (length(id) <= 64),
      event_key text NOT NULL,
      context_key text NOT NULL CHECK (length(context_key) <= 1024),
      value double precision,
      occurred_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL,
      PRIMARY KEY (environment_id, id)
    )`,
    `CREATE INDEX conversion_events_context_idx
      ON conversion_events (environment_id, event_key, context_key, occurred_at)`,
  ]),
  // Hourly experiment rollups. Results are rolled up per cohort hour (the UTC
  // hour of a context's first exposure) and variant, so every context sits in
  // exactly one row and per-context sums of squares add up across hours.
  //
  // Writes mark what they touch from statement-level triggers, in the same
  // transaction as the data: an exposure insert or move marks the hours it
  // enters and leaves, and a conversion queues its context, which the worker
  // turns into hours against the exposures it can see. Marks are insert-only
  // (no unique key) so a writer never waits on a worker holding one, and the
  // worker deletes only the marks its snapshot sees.
  '012_experiment_rollups': statements([
    `CREATE INDEX experiment_exposures_context_idx
      ON experiment_exposures (environment_id, context_key, first_at)`,
    `CREATE INDEX experiment_exposures_hour_idx
      ON experiment_exposures (environment_id, flag_key, first_at)`,
    // The rollup joins conversions by context whatever the event, which this
    // serves as well as the per-event attribution query did with the old one.
    `DROP INDEX conversion_events_context_idx`,
    `CREATE INDEX conversion_events_context_idx
      ON conversion_events (environment_id, context_key, occurred_at)`,
    `CREATE TABLE experiment_rollup_dirty (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      hour timestamptz NOT NULL
    )`,
    `CREATE INDEX experiment_rollup_dirty_slice_idx
      ON experiment_rollup_dirty (environment_id, flag_key, hour)`,
    `CREATE TABLE experiment_rollup_pending (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      context_key text NOT NULL,
      first_occurred_at timestamptz NOT NULL,
      last_occurred_at timestamptz NOT NULL
    )`,
    `CREATE TABLE experiment_rollup_exposures (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      hour timestamptz NOT NULL,
      variant text NOT NULL,
      contexts integer NOT NULL CHECK (contexts > 0),
      PRIMARY KEY (environment_id, flag_key, hour, variant)
    )`,
    `CREATE TABLE experiment_rollup_conversions (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      event_key text NOT NULL,
      hour timestamptz NOT NULL,
      variant text NOT NULL,
      converted integer NOT NULL CHECK (converted > 0),
      conversions bigint NOT NULL,
      value_sum double precision NOT NULL,
      value_squares double precision NOT NULL,
      conversion_squares bigint NOT NULL,
      PRIMARY KEY (environment_id, flag_key, event_key, hour, variant)
    )`,
    `CREATE FUNCTION experiment_rollup_mark_inserted() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO experiment_rollup_dirty (environment_id, flag_key, hour)
        SELECT DISTINCT environment_id, flag_key, date_trunc('hour', first_at, 'UTC')
        FROM new_rows;
      RETURN NULL;
    END $$`,
    `CREATE FUNCTION experiment_rollup_mark_updated() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO experiment_rollup_dirty (environment_id, flag_key, hour)
        SELECT environment_id, flag_key, date_trunc('hour', first_at, 'UTC') FROM new_rows
        UNION
        SELECT environment_id, flag_key, date_trunc('hour', first_at, 'UTC') FROM old_rows;
      RETURN NULL;
    END $$`,
    `CREATE FUNCTION experiment_rollup_queue_conversions() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO experiment_rollup_pending
          (environment_id, context_key, first_occurred_at, last_occurred_at)
        SELECT environment_id, context_key, min(occurred_at), max(occurred_at)
        FROM new_rows GROUP BY environment_id, context_key;
      RETURN NULL;
    END $$`,
    `CREATE TRIGGER experiment_exposures_rollup_insert AFTER INSERT ON experiment_exposures
      REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION experiment_rollup_mark_inserted()`,
    `CREATE TRIGGER experiment_exposures_rollup_update AFTER UPDATE ON experiment_exposures
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION experiment_rollup_mark_updated()`,
    `CREATE TRIGGER conversion_events_rollup_insert AFTER INSERT ON conversion_events
      REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION experiment_rollup_queue_conversions()`,
  ]),
  // Experiments. An experiment reads one flag's split in one environment
  // against a control variant and a list of conversion metrics; results come
  // from the hourly rollup for contexts first exposed while it ran. The split
  // it was started on is kept, so the sample ratio check has the weights the
  // traffic should follow. One running experiment per flag and environment.
  '013_experiments': statements([
    `CREATE TABLE experiments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_id uuid NOT NULL REFERENCES flags (id) ON DELETE CASCADE,
      key text NOT NULL,
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      hypothesis text NOT NULL DEFAULT '' CHECK (length(hypothesis) <= 2000),
      target jsonb NOT NULL,
      allocation jsonb NOT NULL,
      control text NOT NULL,
      metrics jsonb NOT NULL,
      status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'stopped')),
      started_at timestamptz NOT NULL,
      stopped_at timestamptz,
      stopped_reason text CHECK (length(stopped_reason) <= 200),
      created_by uuid REFERENCES users (id) ON DELETE SET NULL,
      created_by_name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (project_id, key),
      CHECK ((status = 'stopped') = (stopped_at IS NOT NULL)),
      CHECK (stopped_at IS NULL OR stopped_at >= started_at)
    )`,
    `CREATE UNIQUE INDEX experiments_running_idx ON experiments (flag_id, environment_id)
      WHERE status = 'running'`,
    `CREATE INDEX experiments_project_idx ON experiments (project_id, created_at DESC, id DESC)`,
  ]),
  // The internal event bus. Every change already writes an audit entry in its
  // own transaction, so the audit log doubles as the event log: each new entry
  // records the id of the transaction that wrote it, and readers take entries
  // in (tx, id) order only below the oldest transaction still running, which
  // never skips an entry that commits late. Rows written before this
  // migration keep a null tx and are not events. A statement trigger wakes
  // listeners on commit. `event_consumers` holds the position of each durable
  // consumer, advanced in the transaction that handles the events.
  '014_event_bus': statements([
    `ALTER TABLE audit_log ADD COLUMN tx xid8`,
    `ALTER TABLE audit_log ALTER COLUMN tx SET DEFAULT pg_current_xact_id()`,
    `CREATE INDEX audit_log_events_idx ON audit_log (tx, id) WHERE tx IS NOT NULL`,
    `CREATE FUNCTION audit_log_notify_events() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('flagship_events', '');
        RETURN NULL;
      END
    $$`,
    `CREATE TRIGGER audit_log_events AFTER INSERT ON audit_log
      FOR EACH STATEMENT EXECUTE FUNCTION audit_log_notify_events()`,
    `CREATE TABLE event_consumers (
      name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_.-]{0,62}$'),
      tx xid8 NOT NULL,
      audit_id bigint NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
  ]),
  // Webhooks. Each subscribes to a project's change events, optionally in one
  // environment, filtered by action patterns. The signing secret is sealed
  // with AES-256-GCM under FLAGSHIP_SECRET_KEY (`secret_key_id` names that
  // key); after a rotation the previous secret keeps signing alongside the new
  // one until `previous_secret_expires_at`. The `webhooks` bus consumer writes
  // one delivery per matching webhook and event in the same transaction that
  // advances its position (a transactional outbox); a worker on each instance
  // claims due deliveries with SKIP LOCKED, moving `next_attempt_at` forward
  // as a lease, and records every attempt.
  '015_webhooks': statements([
    `CREATE TABLE webhooks (
      id uuid PRIMARY KEY,
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      environment_id uuid REFERENCES environments (id) ON DELETE CASCADE,
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      url text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 2000),
      events text[] NOT NULL CHECK (cardinality(events) BETWEEN 1 AND 50),
      enabled boolean NOT NULL DEFAULT true,
      secret_key_id text NOT NULL,
      secret bytea NOT NULL,
      previous_secret bytea,
      previous_secret_expires_at timestamptz,
      created_by uuid REFERENCES users (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((previous_secret IS NULL) = (previous_secret_expires_at IS NULL))
    )`,
    `CREATE INDEX webhooks_project_idx ON webhooks (project_id, created_at, id)`,
    `CREATE TABLE webhook_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      webhook_id uuid NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
      event_id bigint NOT NULL,
      event_type text NOT NULL,
      payload jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_attempt_at timestamptz NOT NULL,
      give_up_at timestamptz NOT NULL,
      last_attempt_at timestamptz,
      last_status integer,
      last_error text CHECK (length(last_error) <= 500),
      created_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      CHECK ((status = 'pending') = (completed_at IS NULL))
    )`,
    `CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at)
      WHERE status = 'pending'`,
    `CREATE INDEX webhook_deliveries_webhook_idx
      ON webhook_deliveries (webhook_id, created_at DESC, id DESC)`,
    `CREATE INDEX webhook_deliveries_completed_idx ON webhook_deliveries (completed_at)
      WHERE status <> 'pending'`,
    `CREATE TABLE webhook_attempts (
      delivery_id uuid NOT NULL REFERENCES webhook_deliveries (id) ON DELETE CASCADE,
      attempt integer NOT NULL CHECK (attempt >= 1),
      started_at timestamptz NOT NULL,
      duration_ms integer NOT NULL CHECK (duration_ms >= 0),
      status integer,
      error text CHECK (length(error) <= 500),
      response text CHECK (length(response) <= 1024),
      response_truncated boolean NOT NULL DEFAULT false,
      PRIMARY KEY (delivery_id, attempt)
    )`,
  ]),
  '016_webhook_replays': statements([
    `ALTER TABLE webhook_deliveries
      ADD COLUMN replay_of uuid REFERENCES webhook_deliveries (id) ON DELETE SET NULL`,
    `CREATE INDEX webhook_deliveries_replay_idx ON webhook_deliveries (replay_of)
      WHERE replay_of IS NOT NULL`,
  ]),
  // Scoped API tokens for automation. A token belongs to a user and acts as
  // them, narrowed to its scopes and optionally to one project and some of its
  // environments (`environment_ids` NULL means all of them; ids rather than a
  // join table so a deleted environment can never widen a token). Only the
  // SHA-256 is stored. Every token expires; `created_at` comes from the app
  // clock like sessions, so expiry is computed against one time source.
  '017_api_tokens': statements([
    `CREATE TABLE api_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      display_prefix text NOT NULL,
      token_hash bytea NOT NULL UNIQUE,
      scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 50),
      project_id uuid REFERENCES projects (id) ON DELETE CASCADE,
      environment_ids uuid[] CHECK (cardinality(environment_ids) BETWEEN 1 AND 20),
      created_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      last_used_at timestamptz,
      revoked_at timestamptz,
      CHECK (expires_at > created_at),
      CHECK (environment_ids IS NULL OR project_id IS NOT NULL)
    )`,
    `CREATE INDEX api_tokens_user_idx ON api_tokens (user_id, created_at DESC)`,
    `CREATE INDEX api_tokens_expires_idx ON api_tokens (expires_at)`,
  ]),
  // Guarded rollouts: a plan's guards (in its plan document) are checked
  // against contexts first exposed from `guard_from` on, which starts as the
  // plan's creation and moves to the next whole hour when a person resumes a
  // plan a guard paused, so the old evidence does not pause it again.
  // `guard_breach` keeps the values that paused or rolled back the plan.
  '018_rollout_guards': statements([
    `ALTER TABLE rollout_plans
      DROP CONSTRAINT rollout_plans_status_check,
      ADD CONSTRAINT rollout_plans_status_check CHECK (status IN
        ('active', 'paused', 'completed', 'cancelled', 'failed', 'rolled_back')),
      DROP CONSTRAINT rollout_plans_paused_reason_check,
      ADD CONSTRAINT rollout_plans_paused_reason_check CHECK (paused_reason IN
        ('manual', 'kill_switch', 'edited', 'guard')),
      ADD COLUMN guard_from timestamptz,
      ADD COLUMN guard_checked_at timestamptz,
      ADD COLUMN guard_breach jsonb`,
    `UPDATE rollout_plans SET guard_from = created_at`,
    `ALTER TABLE rollout_plans ALTER COLUMN guard_from SET NOT NULL`,
    `CREATE INDEX rollout_plans_guarded_idx ON rollout_plans (guard_checked_at NULLS FIRST)
      WHERE status = 'active' AND plan ? 'guards'`,
  ]),
  // Flags as code: a flag `flagship apply` manages carries the file it came
  // from and the versions that apply left, so a later plan can tell a change
  // made outside the file (drift) from one made in it. NULL means the console
  // owns the flag. It is not part of what SDKs evaluate, so setting it does
  // not bump the flag's version.
  '019_flags_managed_by': statements([
    `ALTER TABLE flags ADD COLUMN managed_by jsonb
      CHECK (managed_by IS NULL OR jsonb_typeof(managed_by) = 'object')`,
  ]),
  // Code references: \`flagship scan\` uploads where each flag key appears in
  // one branch of one repository, replacing that branch's previous upload.
  // References are kept by flag key rather than flag id so a branch can be
  // replaced in one statement; flags are archived, never deleted, so a key
  // always names the same flag.
  '020_code_references': statements([
    `CREATE TABLE code_reference_branches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      repository text NOT NULL CHECK (length(repository) BETWEEN 1 AND 200),
      branch text NOT NULL CHECK (length(branch) BETWEEN 1 AND 255),
      commit_sha text CHECK (commit_sha ~ '^[0-9a-f]{7,64}$'),
      url_template text CHECK (length(url_template) <= 500),
      files_scanned integer NOT NULL CHECK (files_scanned >= 0),
      scanned_at timestamptz NOT NULL DEFAULT now(),
      uploaded_by text NOT NULL,
      UNIQUE (project_id, repository, branch)
    )`,
    `CREATE TABLE code_references (
      branch_id uuid NOT NULL REFERENCES code_reference_branches (id) ON DELETE CASCADE,
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      count integer NOT NULL CHECK (count >= 1),
      hunks jsonb NOT NULL CHECK (jsonb_typeof(hunks) = 'array'),
      PRIMARY KEY (branch_id, flag_key)
    )`,
    `CREATE INDEX code_references_flag_idx ON code_references (project_id, flag_key)`,
  ]),
  // Immutable snapshots: one row per environment and ruleset version, written
  // once by whichever instance builds it first and never updated. Bodies are
  // kept compressed only (the JSON is one gunzip away), and deltas from an
  // older version to a newer one sit beside them. Old versions are pruned as
  // newer ones are stored.
  '021_ruleset_snapshots': statements([
    `CREATE TABLE ruleset_snapshots (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      version bigint NOT NULL CHECK (version >= 0),
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      gzip bytea NOT NULL,
      brotli bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (environment_id, version)
    )`,
    `CREATE TABLE ruleset_deltas (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      version bigint NOT NULL,
      base bigint NOT NULL CHECK (base >= 0 AND base < version),
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      gzip bytea NOT NULL,
      brotli bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (environment_id, version, base)
    )`,
  ]),
  // Connected SDKs: the latest heartbeat of each SDK instance, written in
  // batches from each server's in-memory aggregate. An instance is one SDK
  // client in one process; its id is random per start, so a restarted app
  // shows up as a new instance and the old one goes stale.
  '022_sdk_instances': statements([
    `CREATE TABLE sdk_instances (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      instance_id text NOT NULL CHECK (instance_id ~ '^[A-Za-z0-9_-]{8,64}$'),
      key_kind text NOT NULL CHECK (key_kind IN ('server', 'client')),
      sdk text NOT NULL CHECK (sdk ~ '^[a-z][a-z0-9-]{0,31}$'),
      sdk_version text NOT NULL CHECK (length(sdk_version) BETWEEN 1 AND 64),
      runtime text CHECK (length(runtime) BETWEEN 1 AND 64),
      connection text NOT NULL CHECK (connection IN ('stream', 'poll')),
      ruleset_version bigint CHECK (ruleset_version >= 0),
      started_at timestamptz NOT NULL,
      first_seen_at timestamptz NOT NULL,
      last_seen_at timestamptz NOT NULL,
      PRIMARY KEY (environment_id, instance_id)
    )`,
    `CREATE INDEX sdk_instances_last_seen_idx ON sdk_instances (last_seen_at)`,
  ]),

  // Retention. The three tables that grow with traffic become range
  // partitioned by month (UTC) on their time column, so the scheduler can
  // drop a whole month once it is past its retention policy instead of
  // deleting rows: exposure counts by hour, conversion events by when they
  // happened, and the audit log by when it was written. Each also gets a
  // default partition that catches rows outside every month (a clock far off,
  // or a server down long enough that no partition was made ahead); the
  // scheduler moves those into their month. A partition key must be part of
  // every unique key, so conversions are now unique per environment, id and
  // time: an SDK retrying a batch sends the same id and time, so a retry is
  // still counted once. Existing rows are copied over, which rewrites these
  // tables once, so the copy runs without the statement timeout.
  '023_retention_partitions': statements([
    `SET LOCAL statement_timeout = 0`,
    `CREATE FUNCTION flagship_month_partitions(parent text, column_name text, upto timestamptz)
      RETURNS void LANGUAGE plpgsql AS $$
      DECLARE
        first_month timestamp;
        m timestamp;
      BEGIN
        EXECUTE format('SELECT date_trunc(''month'', min(%I) AT TIME ZONE ''UTC'') FROM %I',
          column_name, parent || '_unpartitioned') INTO first_month;
        m := least(coalesce(first_month, date_trunc('month', now() AT TIME ZONE 'UTC')),
          date_trunc('month', now() AT TIME ZONE 'UTC'));
        WHILE m < upto AT TIME ZONE 'UTC' LOOP
          EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
            parent || '_p' || to_char(m, 'YYYYMM'), parent,
            m AT TIME ZONE 'UTC', (m + interval '1 month') AT TIME ZONE 'UTC');
          m := m + interval '1 month';
        END LOOP;
        EXECUTE format('CREATE TABLE %I PARTITION OF %I DEFAULT', parent || '_default', parent);
      END $$`,

    `ALTER TABLE exposure_counts RENAME TO exposure_counts_unpartitioned`,
    `ALTER TABLE exposure_counts_unpartitioned
      RENAME CONSTRAINT exposure_counts_pkey TO exposure_counts_unpartitioned_pkey`,
    `CREATE TABLE exposure_counts (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      flag_key text NOT NULL,
      hour timestamptz NOT NULL,
      variant text NOT NULL,
      count bigint NOT NULL CHECK (count >= 0),
      PRIMARY KEY (environment_id, flag_key, hour, variant)
    ) PARTITION BY RANGE (hour)`,
    `SELECT flagship_month_partitions('exposure_counts', 'hour', now() + interval '3 months')`,
    `INSERT INTO exposure_counts (environment_id, flag_key, hour, variant, count)
      SELECT environment_id, flag_key, hour, variant, count FROM exposure_counts_unpartitioned`,
    `DROP TABLE exposure_counts_unpartitioned`,

    `DROP TRIGGER conversion_events_rollup_insert ON conversion_events`,
    `ALTER TABLE conversion_events RENAME TO conversion_events_unpartitioned`,
    `ALTER TABLE conversion_events_unpartitioned
      RENAME CONSTRAINT conversion_events_pkey TO conversion_events_unpartitioned_pkey`,
    `DROP INDEX conversion_events_context_idx`,
    `CREATE TABLE conversion_events (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      id text NOT NULL CHECK (length(id) <= 64),
      event_key text NOT NULL,
      context_key text NOT NULL CHECK (length(context_key) <= 1024),
      value double precision,
      occurred_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL,
      PRIMARY KEY (environment_id, id, occurred_at)
    ) PARTITION BY RANGE (occurred_at)`,
    `CREATE INDEX conversion_events_context_idx
      ON conversion_events (environment_id, context_key, occurred_at)`,
    `SELECT flagship_month_partitions('conversion_events', 'occurred_at', now() + interval '3 months')`,
    `INSERT INTO conversion_events
        (environment_id, id, event_key, context_key, value, occurred_at, received_at)
      SELECT environment_id, id, event_key, context_key, value, occurred_at, received_at
      FROM conversion_events_unpartitioned`,
    `DROP TABLE conversion_events_unpartitioned`,
    `CREATE TRIGGER conversion_events_rollup_insert AFTER INSERT ON conversion_events
      REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION experiment_rollup_queue_conversions()`,

    `DROP TRIGGER audit_log_events ON audit_log`,
    `ALTER TABLE audit_log RENAME TO audit_log_unpartitioned`,
    `ALTER TABLE audit_log_unpartitioned RENAME CONSTRAINT audit_log_pkey TO audit_log_unpartitioned_pkey`,
    `ALTER SEQUENCE audit_log_id_seq RENAME TO audit_log_unpartitioned_id_seq`,
    `DROP INDEX audit_log_search_idx`,
    `DROP INDEX audit_log_project_idx`,
    `DROP INDEX audit_log_target_idx`,
    `DROP INDEX audit_log_actor_idx`,
    `DROP INDEX audit_log_events_idx`,
    `CREATE TABLE audit_log (
      id bigint GENERATED ALWAYS AS IDENTITY,
      project_id uuid REFERENCES projects (id) ON DELETE CASCADE,
      environment_id uuid REFERENCES environments (id) ON DELETE SET NULL,
      actor_id uuid REFERENCES users (id) ON DELETE SET NULL,
      actor_name text NOT NULL,
      action text NOT NULL,
      target_type text NOT NULL,
      target_key text NOT NULL,
      before jsonb,
      after jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      reason text CHECK (length(reason) BETWEEN 1 AND 1000),
      link text CHECK (length(link) <= 2000 AND link ~ '^https?://'),
      search tsvector GENERATED ALWAYS AS (
        to_tsvector('simple', translate(
          action || ' ' || target_key || ' ' || actor_name || ' ' ||
            coalesce(reason, '') || ' ' || coalesce(link, ''),
          '.-_/:@#?&=+~%', '             '))
      ) STORED,
      snapshot text CHECK (snapshot IN ('flag', 'targeting', 'segment')),
      tx xid8 DEFAULT pg_current_xact_id(),
      PRIMARY KEY (id, created_at)
    ) PARTITION BY RANGE (created_at)`,
    `CREATE INDEX audit_log_search_idx ON audit_log USING gin (search)`,
    `CREATE INDEX audit_log_project_idx ON audit_log (project_id, created_at DESC, id DESC)`,
    `CREATE INDEX audit_log_target_idx
      ON audit_log (project_id, target_type, target_key, created_at DESC, id DESC)`,
    `CREATE INDEX audit_log_actor_idx ON audit_log (project_id, actor_name, created_at DESC, id DESC)`,
    `CREATE INDEX audit_log_events_idx ON audit_log (tx, id) WHERE tx IS NOT NULL`,
    `SELECT flagship_month_partitions('audit_log', 'created_at', now() + interval '3 months')`,
    `INSERT INTO audit_log (id, project_id, environment_id, actor_id, actor_name, action,
        target_type, target_key, before, after, created_at, reason, link, snapshot, tx)
      OVERRIDING SYSTEM VALUE
      SELECT id, project_id, environment_id, actor_id, actor_name, action,
        target_type, target_key, before, after, created_at, reason, link, snapshot, tx
      FROM audit_log_unpartitioned`,
    `SELECT setval(pg_get_serial_sequence('audit_log', 'id'), coalesce(max(id), 0) + 1, false)
      FROM audit_log`,
    `DROP TABLE audit_log_unpartitioned`,
    `CREATE TRIGGER audit_log_events AFTER INSERT ON audit_log
      FOR EACH STATEMENT EXECUTE FUNCTION audit_log_notify_events()`,
    `DROP FUNCTION flagship_month_partitions(text, text, timestamptz)`,
  ]),
  '024_oidc_sign_in': statements([
    // Who a single sign-on user is at the provider. Unique per provider, so a
    // subject maps to one user and a user to one subject.
    `ALTER TABLE users ADD COLUMN oidc_issuer text, ADD COLUMN oidc_subject text`,
    `ALTER TABLE users ADD CONSTRAINT users_oidc_identity_key UNIQUE (oidc_issuer, oidc_subject)`,
    `ALTER TABLE users ADD CONSTRAINT users_oidc_identity_check
      CHECK ((oidc_issuer IS NULL) = (oidc_subject IS NULL))`,
    // A sign-in between the redirect to the provider and its callback, kept
    // in Postgres so the callback can land on any instance; used once.
    `CREATE TABLE oidc_logins (
      state_hash bytea PRIMARY KEY,
      code_verifier text NOT NULL,
      nonce text NOT NULL,
      next text NOT NULL,
      expires_at timestamptz NOT NULL
    )`,
    `CREATE INDEX oidc_logins_expires_idx ON oidc_logins (expires_at)`,
  ]),
  '025_project_roles': statements([
    // A role granted to a user in one project, on top of their role everywhere:
    // the higher of the two applies to that project's routes.
    `CREATE TABLE project_roles (
      project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      role text NOT NULL CHECK (role IN ('viewer', 'editor', 'admin')),
      granted_by uuid REFERENCES users (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, project_id)
    )`,
    `CREATE INDEX project_roles_project_idx ON project_roles (project_id)`,
  ]),
  '026_environment_write_role': statements([
    // The least role that may change an environment directly. Anyone below it
    // goes through a change request that someone holding it approves and applies.
    `ALTER TABLE environments ADD COLUMN write_role text NOT NULL DEFAULT 'editor'
      CHECK (write_role IN ('editor', 'admin'))`,
  ]),
  // The audit chain. The `audit.chain` bus consumer links each entry, in
  // commit order, to the one before it: `chain_seq` counts from 1 without
  // gaps, `chain_prev` is the previous entry's hash and `chain_hash` covers
  // the entry and `chain_prev`. Keeping the previous hash on the row lets the
  // oldest entry retention kept still be checked.
  // `audit_chain` holds the head. A daily checkpoint signs the head with
  // Ed25519 when FLAGSHIP_AUDIT_SIGNING_KEY is set. Entries from before the
  // event bus get the lowest transaction id, so the consumer, which starts at
  // the very beginning, links them first, in id order.
  '027_audit_chain': statements([
    `ALTER TABLE audit_log ADD COLUMN chain_seq bigint, ADD COLUMN chain_prev text,
      ADD COLUMN chain_hash text`,
    `CREATE INDEX audit_log_chain_idx ON audit_log (chain_seq) WHERE chain_seq IS NOT NULL`,
    `UPDATE audit_log SET tx = '1'::xid8 WHERE tx IS NULL`,
    `CREATE TABLE audit_chain (
      id smallint PRIMARY KEY CHECK (id = 1),
      seq bigint NOT NULL,
      hash text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    `INSERT INTO audit_chain (id, seq, hash) VALUES (1, 0, repeat('0', 64))`,
    `INSERT INTO event_consumers (name, tx, audit_id) VALUES ('audit.chain', '0'::xid8, 0)
      ON CONFLICT (name) DO NOTHING`,
    `CREATE TABLE audit_checkpoints (
      day date PRIMARY KEY,
      seq bigint NOT NULL,
      hash text NOT NULL,
      key_id text NOT NULL,
      signature text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
  ]),
  // The kind of context whose keys a segment's included and excluded lists
  // hold. Every segment written before kinds existed lists user keys. The
  // pattern is isContextKind's in @flagship/core.
  '028_segment_context_kind': statements([
    `ALTER TABLE segments ADD COLUMN context_kind text NOT NULL DEFAULT 'user'
      CHECK (context_kind ~ '^[a-z][a-z0-9_-]{0,63}$'
        AND context_kind NOT IN ('kind', 'key', 'multi'))`,
  ]),
  // The context catalog: the kinds and attributes SDKs report evaluating in
  // an environment, with the types seen and a few sample values, for the rule
  // builder. A private attribute keeps its name and type and never a value;
  // once any SDK reports it private it stays so. Rows nobody has reported for
  // 30 days are deleted by the scheduler.
  '029_context_catalog': statements([
    `CREATE TABLE context_attributes (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_-]{0,63}$'
        AND kind NOT IN ('kind', 'key', 'multi')),
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      types text[] NOT NULL CHECK (cardinality(types) BETWEEN 1 AND 4
        AND types <@ ARRAY['string', 'number', 'boolean', 'list']),
      samples jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(samples) = 'array'),
      private boolean NOT NULL DEFAULT false,
      first_seen_at timestamptz NOT NULL,
      last_seen_at timestamptz NOT NULL,
      PRIMARY KEY (environment_id, kind, name),
      CHECK (NOT private OR samples = '[]'::jsonb)
    )`,
    `CREATE INDEX context_attributes_last_seen_idx ON context_attributes (last_seen_at)`,
  ]),
  // Large segments: membership files of up to a million keys, stored once per
  // environment under their SHA-256 and served to SDKs by it. A segment names
  // at most one through member_file, which the foreign key keeps pointing at
  // a stored file.
  '030_segment_files': statements([
    `CREATE TABLE segment_files (
      environment_id uuid NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
      sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
      body bytea NOT NULL CHECK (length(body) = 16 + 8 * keys),
      keys integer NOT NULL CHECK (keys BETWEEN 0 AND 1000000),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (environment_id, sha256)
    )`,
    `ALTER TABLE segments ADD COLUMN member_file text
      CHECK (member_file ~ '^[0-9a-f]{64}$'),
      ADD FOREIGN KEY (environment_id, member_file)
        REFERENCES segment_files (environment_id, sha256)`,
  ]),
};
