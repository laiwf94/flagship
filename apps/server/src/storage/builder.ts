import { affectedFlags, type Ruleset } from '@flagship/core';
import type { Logger } from 'pino';
import type { Db } from '../db/database.js';
import type { Metrics } from '../metrics.js';
import { checksumOf, loadRuleset } from '../services/rulesets.js';
import { compress, inflate, type StoredBodies } from './bodies.js';
import { collapseChanges, type RecordedChange, type RulesetDelta } from './delta.js';
import type { SnapshotStore } from './store.js';

/** One environment's ruleset at one version, ready to serve. Never changes once made. */
export interface Snapshot {
  environmentId: string;
  /** The ruleset with its checksum, as SDKs receive it. */
  ruleset: Ruleset & { checksum: string };
  version: number;
  checksum: string;
  /** `ruleset` serialised: the identity body, and what a stream's `put` carries. */
  json: string;
  gzip: Buffer;
  br: Buffer;
  /** The version's entity tag, without quotes or an encoding suffix. */
  tag: string;
}

/**
 * What answering a browser with only the flags that changed since `from`
 * needs: the ruleset at `from`, and the flags whose evaluation may differ
 * between it and the head, sorted.
 */
export interface EvaluationBase {
  from: number;
  version: number;
  ruleset: Ruleset;
  affected: readonly string[];
}

/** The changes between two versions, ready to serve. */
export interface Delta {
  environmentId: string;
  from: number;
  version: number;
  checksum: string;
  json: string;
  gzip: Buffer;
  br: Buffer;
}

export interface SnapshotBuilderOptions {
  db: Db;
  store: SnapshotStore;
  metrics: Metrics;
  logger: Logger;
  /** How long a head is trusted without a notification; only a backstop for a lost NOTIFY. */
  ttlMs?: number;
  /** Versions kept in the store behind the newest; older ones are pruned. */
  keepVersions?: number;
  /** Deltas kept in memory, most recently used first. */
  maxDeltas?: number;
  /** Evaluation bases (older rulesets, parsed) kept in memory, most recently used first. */
  maxEvaluationBases?: number;
}

/**
 * Builds each version of an environment's snapshot once and serves it from
 * then on. A version is immutable, so once built it is stored with its gzip
 * and brotli bodies and every later request, on this instance or another,
 * reuses it.
 *
 * Requests are single-flight at each step. All requests for an environment
 * whose head is unknown wait on one lookup of its current version; all
 * lookups that miss the store for one version wait on one build; and the
 * Postgres store makes instances wait on each other the same way. Ten
 * thousand SDKs reconnecting at once after a change cost one build.
 *
 * Deltas are built from ruleset_changes, the history streams already resume
 * from, rather than by diffing two snapshots, so a delta never needs the old
 * snapshot to still exist.
 */
export class SnapshotBuilder {
  private readonly heads = new Map<string, { snapshot: Snapshot; checkedAt: number }>();
  private readonly headLoads = new Map<string, Promise<Snapshot>>();
  private readonly versionLoads = new Map<string, Promise<Snapshot>>();
  private readonly deltas = new Map<string, Delta>();
  private readonly deltaLoads = new Map<string, Promise<Delta | undefined>>();
  private readonly bases = new Map<string, EvaluationBase | undefined>();
  private readonly baseLoads = new Map<string, Promise<EvaluationBase | undefined>>();
  private generation = 0;
  private readonly ttlMs: number;
  private readonly keepVersions: number;
  private readonly maxDeltas: number;
  private readonly maxBases: number;

  constructor(private readonly o: SnapshotBuilderOptions) {
    this.ttlMs = o.ttlMs ?? 30_000;
    this.keepVersions = o.keepVersions ?? 8;
    this.maxDeltas = o.maxDeltas ?? 256;
    this.maxBases = o.maxEvaluationBases ?? 16;
  }

  /** The current snapshot of an environment. */
  async get(environmentId: string): Promise<Snapshot> {
    const hit = this.heads.get(environmentId);
    if (hit !== undefined && Date.now() - hit.checkedAt < this.ttlMs) return hit.snapshot;
    let pending = this.headLoads.get(environmentId);
    if (pending === undefined) {
      pending = this.loadHead(environmentId, hit?.snapshot).finally(() =>
        this.headLoads.delete(environmentId),
      );
      this.headLoads.set(environmentId, pending);
    }
    return pending;
  }

  /** Forgets what this instance knows about an environment's head (or every head). */
  invalidate(environmentId?: string): void {
    this.generation++;
    if (environmentId === undefined) this.heads.clear();
    else this.heads.delete(environmentId);
  }

  private async loadHead(environmentId: string, previous: Snapshot | undefined): Promise<Snapshot> {
    const generation = this.generation;
    const { ruleset_version: version } = await this.o.db
      .selectFrom('environments')
      .select('ruleset_version')
      .where('id', '=', environmentId)
      .executeTakeFirstOrThrow();
    const snapshot =
      previous !== undefined && previous.version === version
        ? previous
        : await this.at(environmentId, version);
    // An invalidation that raced this load must win: don't keep what may be stale.
    if (generation === this.generation) {
      this.heads.set(environmentId, { snapshot, checkedAt: Date.now() });
    }
    return snapshot;
  }

  /** The snapshot of `version`, or of a later one when the environment moved on meanwhile. */
  private at(environmentId: string, version: number): Promise<Snapshot> {
    const key = `${environmentId}:${version}`;
    let pending = this.versionLoads.get(key);
    if (pending === undefined) {
      pending = this.loadVersion(environmentId, version).finally(() =>
        this.versionLoads.delete(key),
      );
      this.versionLoads.set(key, pending);
    }
    return pending;
  }

  private async loadVersion(environmentId: string, version: number): Promise<Snapshot> {
    const stored = await this.o.store.getSnapshot(environmentId, version);
    if (stored !== undefined) {
      this.o.metrics.rulesetSnapshots.inc({ source: 'store' });
      return this.fromStore(environmentId, version, stored);
    }
    let built: Snapshot | undefined;
    const result = await this.o.store.snapshot(environmentId, version, async (db) => {
      built = await this.build(db, environmentId);
      return { version: built.version, bodies: built };
    });
    if (result.built && built !== undefined) {
      this.o.metrics.rulesetBuilds.inc();
      this.o.metrics.rulesetSnapshots.inc({ source: 'built' });
      this.prune(environmentId, built.version);
      return built;
    }
    // Another instance stored this version first; serve its bytes so every
    // instance answers identically.
    this.o.metrics.rulesetSnapshots.inc({ source: 'store' });
    return this.fromStore(environmentId, result.version, result.bodies);
  }

  private async build(db: Db, environmentId: string): Promise<Snapshot> {
    // One snapshot: flags, segments and the version must agree with each other.
    const loaded = await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => loadRuleset(trx, environmentId));
    // Computed from what was read, never stored apart from it, so it can't drift.
    const checksum = checksumOf(loaded);
    const ruleset = { ...loaded, checksum };
    const json = JSON.stringify(ruleset);
    const bodies = await compress(json, checksum);
    return this.snapshotOf(environmentId, ruleset, json, bodies);
  }

  private async fromStore(
    environmentId: string,
    version: number,
    stored: StoredBodies,
  ): Promise<Snapshot> {
    const json = await inflate(stored);
    const ruleset = JSON.parse(json) as Ruleset & { checksum: string };
    if (ruleset.version !== version || ruleset.checksum !== stored.checksum) {
      throw new Error(`stored snapshot ${environmentId}:${version} does not match its key`);
    }
    return this.snapshotOf(environmentId, ruleset, json, stored);
  }

  private snapshotOf(
    environmentId: string,
    ruleset: Ruleset & { checksum: string },
    json: string,
    bodies: StoredBodies,
  ): Snapshot {
    return {
      environmentId,
      ruleset,
      version: ruleset.version,
      checksum: ruleset.checksum,
      json,
      gzip: bodies.gzip,
      br: bodies.br,
      tag: `${environmentId.slice(0, 8)}-${ruleset.version}`,
    };
  }

  private prune(environmentId: string, version: number): void {
    const below = version - this.keepVersions + 1;
    if (below <= 0) return;
    this.o.store.prune(environmentId, below).catch((err: unknown) => {
      this.o.logger.warn({ err, environmentId }, 'could not prune old snapshots');
    });
  }

  /**
   * The changes from version `from` to the current head, or undefined when
   * they can't be told as a delta: `from` is ahead of the head (a restored
   * database, say) or the history between was pruned. Callers send the full
   * snapshot then.
   */
  async delta(environmentId: string, from: number): Promise<Delta | undefined> {
    const head = await this.get(environmentId);
    return this.deltaTo(head, from);
  }

  /** The changes from `from` to the given snapshot; see delta(). */
  async deltaTo(head: Snapshot, from: number): Promise<Delta | undefined> {
    if (!Number.isSafeInteger(from) || from < 0 || from > head.version) return undefined;
    const key = `${head.environmentId}:${from}:${head.version}`;
    const hit = this.deltas.get(key);
    if (hit !== undefined) {
      // Map order is insertion order: re-inserting marks it most recently used.
      this.deltas.delete(key);
      this.deltas.set(key, hit);
      return hit;
    }
    let pending = this.deltaLoads.get(key);
    if (pending === undefined) {
      pending = this.loadDelta(head, from)
        .then((delta) => {
          if (delta !== undefined) {
            this.deltas.set(key, delta);
            for (const old of this.deltas.keys()) {
              if (this.deltas.size <= this.maxDeltas) break;
              this.deltas.delete(old);
            }
          }
          return delta;
        })
        .finally(() => this.deltaLoads.delete(key));
      this.deltaLoads.set(key, pending);
    }
    return pending;
  }

  private async loadDelta(head: Snapshot, from: number): Promise<Delta | undefined> {
    const { environmentId, version } = head;
    if (from === version) {
      // Nothing changed: small enough to make on the spot and never store.
      const json = JSON.stringify(this.emptyDelta(head));
      return { environmentId, from, version, json, ...(await compress(json, head.checksum)) };
    }
    const stored = await this.o.store.getDelta(environmentId, from, version);
    if (stored !== undefined) {
      this.o.metrics.rulesetDeltas.inc({ source: 'store' });
      return { environmentId, from, version, json: await inflate(stored), ...stored };
    }
    const rows = await this.o.db
      .selectFrom('ruleset_changes')
      .select(['version', 'kind', 'key', 'value', 'checksum'])
      .where('environment_id', '=', environmentId)
      .where('version', '>', from)
      .where('version', '<=', version)
      .orderBy('version')
      .execute();
    const delta = collapseChanges(
      head.ruleset.environment,
      from,
      version,
      head.checksum,
      rows as RecordedChange[],
    );
    if (delta === undefined) return undefined;
    const json = JSON.stringify(delta);
    const made = await compress(json, delta.checksum);
    const bodies = await this.o.store.putDelta(environmentId, from, version, made);
    this.o.metrics.rulesetDeltas.inc({ source: 'built' });
    // Another instance may have stored this delta first: serve its bytes.
    return {
      environmentId,
      from,
      version,
      json: bodies === made ? json : await inflate(bodies),
      ...bodies,
    };
  }

  /**
   * The ruleset at `from` and the flags that may evaluate differently in
   * `head`, or undefined when that can't be known: `from` is not older than
   * the head, its snapshot is no longer stored, or the history between was
   * pruned. The old ruleset comes from the snapshot store, never rebuilt, so
   * it is exactly what browsers were answered from.
   *
   * Single-flight and kept in a small most-recently-used map, misses
   * included, since browsers on one version ask together after each change.
   */
  async evaluationBase(head: Snapshot, from: number): Promise<EvaluationBase | undefined> {
    if (!Number.isSafeInteger(from) || from < 0 || from >= head.version) return undefined;
    const key = `${head.environmentId}:${from}:${head.version}`;
    if (this.bases.has(key)) {
      const hit = this.bases.get(key);
      this.bases.delete(key);
      this.bases.set(key, hit);
      return hit;
    }
    let pending = this.baseLoads.get(key);
    if (pending === undefined) {
      pending = this.loadEvaluationBase(head, from)
        .then((base) => {
          this.bases.set(key, base);
          for (const old of this.bases.keys()) {
            if (this.bases.size <= this.maxBases) break;
            this.bases.delete(old);
          }
          return base;
        })
        .finally(() => this.baseLoads.delete(key));
      this.baseLoads.set(key, pending);
    }
    return pending;
  }

  private async loadEvaluationBase(
    head: Snapshot,
    from: number,
  ): Promise<EvaluationBase | undefined> {
    const [delta, stored] = await Promise.all([
      this.deltaTo(head, from),
      this.o.store.getSnapshot(head.environmentId, from),
    ]);
    if (delta === undefined || stored === undefined) return undefined;
    let old: Snapshot;
    try {
      old = await this.fromStore(head.environmentId, from, stored);
    } catch (err) {
      // A damaged old snapshot only costs browsers a full answer.
      this.o.logger.warn({ err, environmentId: head.environmentId, from }, 'unusable old snapshot');
      return undefined;
    }
    const changes = JSON.parse(delta.json) as RulesetDelta;
    const affected = affectedFlags(
      head.ruleset,
      Object.keys(changes.flags),
      Object.keys(changes.segments),
    );
    return { from, version: head.version, ruleset: old.ruleset, affected: [...affected].sort() };
  }

  private emptyDelta(head: Snapshot): RulesetDelta {
    return {
      environment: head.ruleset.environment,
      from: head.version,
      version: head.version,
      flags: {},
      segments: {},
      checksum: head.checksum,
    };
  }
}
