import { compareSemver, parseSemver, type SemVer } from '@flagship/core';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import type { Db } from '../db/database.js';
import type { KeyKind } from '../db/schema.js';
import type { Metrics } from '../metrics.js';

/** What one SDK instance says about itself in a heartbeat. */
export interface Heartbeat {
  /** Random per SDK client and start, so a restarted app is a new instance. */
  id: string;
  /** Which SDK: node, browser, edge, go, ... */
  sdk: string;
  /** The SDK's own version. */
  version: string;
  /** The language runtime and its version, such as "node 22.12.0". */
  runtime?: string | undefined;
  connection: 'stream' | 'poll';
  /** The ruleset version the instance evaluates with, or null before its first. */
  rulesetVersion: number | null;
  /** When the SDK client started, epoch milliseconds. */
  startedAt: number;
}

export interface InstanceRow {
  environmentId: string;
  instanceId: string;
  keyKind: KeyKind;
  sdk: string;
  sdkVersion: string;
  runtime: string | null;
  connection: 'stream' | 'poll';
  rulesetVersion: number | null;
  startedAt: Date;
  seenAt: Date;
}

/**
 * The latest heartbeat of each SDK instance, waiting to be written. A newer
 * heartbeat from the same instance replaces the one held, so memory is
 * bounded by distinct instances, not heartbeats, and each flush writes one
 * row per instance however often it reported. Heartbeats from instances not
 * already held are refused while the bound is reached; the SDK simply
 * reports again on its next beat.
 */
export class SdkInstanceQueue {
  private pending = new Map<string, InstanceRow>();
  /** The batch a flush is writing: in neither pending nor the table until the write commits. */
  private writing = new Map<string, InstanceRow>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private followUp: Promise<void> | null = null;

  constructor(
    private readonly o: {
      write: (rows: InstanceRow[]) => Promise<void>;
      limit: number;
      flushMs: number;
      metrics: Metrics;
      logger: Logger;
      now: () => Date;
    },
  ) {
    o.metrics.sdkInstanceQueue.collect(() => {
      o.metrics.sdkInstanceQueue.set(this.pending.size);
    });
  }

  get size(): number {
    return this.pending.size;
  }

  /** Holds every heartbeat in the batch, or none of them when the bound would be passed. */
  offer(environmentId: string, keyKind: KeyKind, beats: readonly Heartbeat[]): boolean {
    const now = this.o.now();
    const fresh = new Set<string>();
    for (const b of beats) {
      const key = `${environmentId}\u0000${b.id}`;
      if (!this.pending.has(key)) fresh.add(key);
    }
    if (this.pending.size + fresh.size > this.o.limit) {
      this.o.metrics.sdkHeartbeats.inc({ result: 'refused' }, beats.length);
      return false;
    }
    for (const b of beats) {
      this.pending.set(`${environmentId}\u0000${b.id}`, {
        environmentId,
        instanceId: b.id,
        keyKind,
        sdk: b.sdk,
        sdkVersion: b.version,
        runtime: b.runtime ?? null,
        connection: b.connection,
        rulesetVersion: b.rulesetVersion,
        // A clock ahead of ours can't have started in our future.
        startedAt: new Date(Math.min(b.startedAt, now.getTime())),
        seenAt: now,
      });
    }
    this.o.metrics.sdkHeartbeats.inc({ result: 'accepted' }, beats.length);
    return true;
  }

  /** Held heartbeats for one environment, which a listing merges over the stored rows. */
  pendingFor(environmentId: string): InstanceRow[] {
    // Rows being written count too, or a listing during a flush would miss
    // them. A newer heartbeat held since replaces its row.
    const rows = new Map<string, InstanceRow>();
    for (const held of [this.writing, this.pending]) {
      for (const [key, r] of held) if (r.environmentId === environmentId) rows.set(key, r);
    }
    return [...rows.values()];
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.flush();
    }, this.o.flushMs);
    this.timer.unref();
  }

  /** Writes everything held. On failure the rows go back, unless a newer heartbeat came meanwhile. */
  flush(): Promise<void> {
    if (this.flushing === null) {
      this.flushing = this.doFlush().finally(() => {
        this.flushing = null;
      });
      return this.flushing;
    }
    this.followUp ??= this.flushing.then(() => {
      this.followUp = null;
      return this.flush();
    });
    return this.followUp;
  }

  private async doFlush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Map();
    this.writing = batch;
    const start = performance.now();
    const seconds = () => (performance.now() - start) / 1000;
    try {
      await this.o.write([...batch.values()]);
      this.o.metrics.flushDuration.observe(seconds(), { queue: 'sdk_instances', result: 'ok' });
    } catch (err) {
      this.o.metrics.flushDuration.observe(seconds(), { queue: 'sdk_instances', result: 'error' });
      this.o.logger.warn({ err, rows: batch.size }, 'SDK instance flush failed; will retry');
      for (const [key, row] of batch) if (!this.pending.has(key)) this.pending.set(key, row);
    } finally {
      this.writing = new Map();
    }
  }

  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
}

/**
 * One multi-row upsert per 1,000 instances, in key order so two servers
 * flushing at once take row locks in the same order. A row only moves
 * forward: a heartbeat older than the stored one (a slower server's flush)
 * changes nothing.
 */
export function sdkInstanceWriter(db: Db) {
  return async (rows: InstanceRow[]): Promise<void> => {
    const sorted = [...rows].sort((a, b) =>
      a.environmentId !== b.environmentId
        ? a.environmentId < b.environmentId
          ? -1
          : 1
        : a.instanceId < b.instanceId
          ? -1
          : a.instanceId > b.instanceId
            ? 1
            : 0,
    );
    for (let i = 0; i < sorted.length; i += 1000) {
      await db
        .insertInto('sdk_instances')
        .values(
          sorted.slice(i, i + 1000).map((r) => ({
            environment_id: r.environmentId,
            instance_id: r.instanceId,
            key_kind: r.keyKind,
            sdk: r.sdk,
            sdk_version: r.sdkVersion,
            runtime: r.runtime,
            connection: r.connection,
            ruleset_version: r.rulesetVersion,
            started_at: r.startedAt,
            first_seen_at: r.seenAt,
            last_seen_at: r.seenAt,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns(['environment_id', 'instance_id'])
            .doUpdateSet({
              key_kind: sql`excluded.key_kind`,
              sdk: sql`excluded.sdk`,
              sdk_version: sql`excluded.sdk_version`,
              runtime: sql`excluded.runtime`,
              connection: sql`excluded.connection`,
              ruleset_version: sql`excluded.ruleset_version`,
              started_at: sql`excluded.started_at`,
              last_seen_at: sql`excluded.last_seen_at`,
            })
            .where(sql<boolean>`sdk_instances.last_seen_at <= excluded.last_seen_at`),
        )
        .execute();
    }
  };
}

/** Instances not heard from in this many days are deleted. */
export const SDK_INSTANCE_RETENTION_DAYS = 7;

/** Removes instances last seen before the retention window, a bounded batch per turn. */
export function pruneSdkInstances(db: Db, retentionDays = SDK_INSTANCE_RETENTION_DAYS) {
  return async (now: Date): Promise<number> => {
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
    const result = await sql`
      DELETE FROM sdk_instances WHERE (environment_id, instance_id) IN (
        SELECT environment_id, instance_id FROM sdk_instances
        WHERE last_seen_at < ${cutoff}
        LIMIT 5000
      )`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  };
}

/**
 * How long after a ruleset change an instance may still report the older
 * version before it counts as lagging: a polling SDK checks every 30 s by
 * default, and a heartbeat may have been on its way when the change landed.
 */
export const RULESET_LAG_GRACE_MS = 60_000;

export interface SdkInstanceView {
  id: string;
  sdk: string;
  version: string;
  runtime: string | null;
  keyKind: KeyKind;
  connection: 'stream' | 'poll';
  rulesetVersion: number | null;
  startedAt: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** connected: heard from within `staleAfterSeconds`; stale: not since. */
  state: 'connected' | 'stale';
  /** Versions between the instance's ruleset and the environment's, 0 when current. */
  rulesetBehind: number;
  /**
   * Still on an older ruleset (or none) at its last heartbeat, longer than
   * the grace period after the newer one was made.
   */
  rulesetLagging: boolean;
  /** An older version of its SDK than the newest any connected instance here runs. */
  sdkOutdated: boolean;
}

export interface SdkInstanceList {
  rulesetVersion: number;
  staleAfterSeconds: number;
  /** The newest version of each SDK among connected instances. */
  latestVersions: Record<string, string>;
  summary: { connected: number; stale: number; rulesetLagging: number; sdkOutdated: number };
  /** Most recently seen first. */
  instances: SdkInstanceView[];
  /** More instances were seen than `limit`; the oldest were left out. */
  truncated: boolean;
}

interface Stored {
  instanceId: string;
  keyKind: KeyKind;
  sdk: string;
  sdkVersion: string;
  runtime: string | null;
  connection: 'stream' | 'poll';
  rulesetVersion: number | null;
  startedAt: Date;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/**
 * The SDK instances seen in an environment, with which are stale, which lag
 * behind the current ruleset and which run an older SDK. Heartbeats this
 * server holds but has not written yet are merged in, so a listing right
 * after a heartbeat already shows it.
 */
export async function listSdkInstances(
  db: Db,
  environmentId: string,
  o: { now: Date; staleAfterMs: number; limit: number; pending?: readonly InstanceRow[] },
): Promise<SdkInstanceList> {
  const env = await db
    .selectFrom('environments')
    .select('ruleset_version')
    .where('id', '=', environmentId)
    .executeTakeFirstOrThrow();
  const current = env.ruleset_version;
  const rows = await db
    .selectFrom('sdk_instances')
    .selectAll()
    .where('environment_id', '=', environmentId)
    .orderBy('last_seen_at', 'desc')
    .orderBy('instance_id')
    .limit(o.limit + 1)
    .execute();
  const byId = new Map<string, Stored>();
  for (const r of rows) {
    byId.set(r.instance_id, {
      instanceId: r.instance_id,
      keyKind: r.key_kind,
      sdk: r.sdk,
      sdkVersion: r.sdk_version,
      runtime: r.runtime,
      connection: r.connection,
      rulesetVersion: r.ruleset_version,
      startedAt: r.started_at,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
    });
  }
  for (const p of o.pending ?? []) {
    const stored = byId.get(p.instanceId);
    if (stored !== undefined && stored.lastSeenAt > p.seenAt) continue;
    byId.set(p.instanceId, {
      instanceId: p.instanceId,
      keyKind: p.keyKind,
      sdk: p.sdk,
      sdkVersion: p.sdkVersion,
      runtime: p.runtime,
      connection: p.connection,
      rulesetVersion: p.rulesetVersion,
      startedAt: p.startedAt,
      firstSeenAt: stored?.firstSeenAt ?? p.seenAt,
      lastSeenAt: p.seenAt,
    });
  }
  const all = [...byId.values()].sort(
    (a, b) =>
      b.lastSeenAt.getTime() - a.lastSeenAt.getTime() ||
      (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0),
  );
  const truncated = all.length > o.limit;
  const shown = all.slice(0, o.limit);

  const now = o.now.getTime();
  const connected = (s: Stored) => now - s.lastSeenAt.getTime() <= o.staleAfterMs;

  // When the first version after each one an instance reports was made.
  const behind = [
    ...new Set(
      shown.flatMap((s) =>
        s.rulesetVersion !== null && s.rulesetVersion < current ? [s.rulesetVersion] : [],
      ),
    ),
  ];
  const changedAfter = new Map<number, Date | null>();
  if (behind.length > 0) {
    const result = await sql<{ version: string | number; at: Date | null }>`
      SELECT v.version, (
        SELECT min(c.created_at) FROM ruleset_changes c
        WHERE c.environment_id = ${environmentId} AND c.version > v.version
      ) AS at
      FROM unnest(${behind}::bigint[]) AS v(version)`.execute(db);
    for (const r of result.rows) changedAfter.set(Number(r.version), r.at);
  }
  const lagging = (s: Stored): boolean => {
    const seen = s.lastSeenAt.getTime();
    if (s.rulesetVersion === null) return seen - s.startedAt.getTime() > RULESET_LAG_GRACE_MS;
    if (s.rulesetVersion >= current) return false;
    // With the change history pruned past it, the newer version is old news.
    const at = changedAfter.get(s.rulesetVersion) ?? null;
    return at === null || seen - at.getTime() > RULESET_LAG_GRACE_MS;
  };

  const latest = new Map<string, { text: string; semver: SemVer }>();
  for (const s of shown) {
    if (!connected(s)) continue;
    const semver = parseSemver(s.sdkVersion);
    if (semver === undefined) continue;
    const held = latest.get(s.sdk);
    if (held === undefined || compareSemver(semver, held.semver) > 0) {
      latest.set(s.sdk, { text: s.sdkVersion, semver });
    }
  }
  const outdated = (s: Stored): boolean => {
    const newest = latest.get(s.sdk);
    const semver = parseSemver(s.sdkVersion);
    return newest !== undefined && semver !== undefined && compareSemver(semver, newest.semver) < 0;
  };

  const summary = { connected: 0, stale: 0, rulesetLagging: 0, sdkOutdated: 0 };
  const instances = shown.map((s): SdkInstanceView => {
    const view: SdkInstanceView = {
      id: s.instanceId,
      sdk: s.sdk,
      version: s.sdkVersion,
      runtime: s.runtime,
      keyKind: s.keyKind,
      connection: s.connection,
      rulesetVersion: s.rulesetVersion,
      startedAt: s.startedAt.toISOString(),
      firstSeenAt: s.firstSeenAt.toISOString(),
      lastSeenAt: s.lastSeenAt.toISOString(),
      state: connected(s) ? 'connected' : 'stale',
      rulesetBehind: s.rulesetVersion === null ? current : Math.max(0, current - s.rulesetVersion),
      rulesetLagging: lagging(s),
      sdkOutdated: outdated(s),
    };
    summary[view.state] += 1;
    if (view.rulesetLagging) summary.rulesetLagging += 1;
    if (view.sdkOutdated) summary.sdkOutdated += 1;
    return view;
  });

  return {
    rulesetVersion: current,
    staleAfterSeconds: Math.round(o.staleAfterMs / 1000),
    latestVersions: Object.fromEntries([...latest].map(([sdk, v]) => [sdk, v.text])),
    summary,
    instances,
    truncated,
  };
}
