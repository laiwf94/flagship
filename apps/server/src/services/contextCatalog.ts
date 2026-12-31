import {
  ATTRIBUTE_TYPES,
  DEFAULT_CONTEXT_KIND,
  type AttributeType,
  type CatalogReport,
  type ContextScalar,
} from '@flagship/core';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import type { Db } from '../db/database.js';
import type { Metrics } from '../metrics.js';

/** Distinct sample values kept per attribute; each SDK sends at most 5. */
export const CATALOG_SAMPLES = 10;

/** Attributes kept per environment, across kinds; new ones past it are dropped. */
export const CATALOG_ATTRIBUTES = 1000;

/** Attributes nobody has reported for this many days are deleted. */
export const CATALOG_RETENTION_DAYS = 30;

/** One attribute of one kind, merged from the reports held for an environment. */
export interface CatalogRow {
  environmentId: string;
  kind: string;
  name: string;
  types: Set<AttributeType>;
  /** Distinct values, oldest first, keyed by type and value; empty when private. */
  samples: Map<string, ContextScalar>;
  private: boolean;
  seenAt: Date;
}

const sampleId = (v: ContextScalar) => `${typeof v}:${String(v)}`;

/** Adds `values` to `samples`, keeping CATALOG_SAMPLES at most, oldest first. */
function addSamples(samples: Map<string, ContextScalar>, values: Iterable<ContextScalar>): void {
  for (const v of values) {
    if (samples.size >= CATALOG_SAMPLES) return;
    const id = sampleId(v);
    if (!samples.has(id)) samples.set(id, v);
  }
}

/**
 * Catalog reports waiting to be written, merged per (environment, kind,
 * attribute), so memory is bounded by distinct attributes, not reports, and
 * a thousand SDKs reporting the same attributes write one row each. A report
 * that would hold more than `limit` attributes is refused whole; the SDK
 * offers it again with its next report.
 */
export class ContextCatalogQueue {
  private pending = new Map<string, CatalogRow>();
  /** The batch a flush is writing: in neither pending nor the table until the write commits. */
  private writing = new Map<string, CatalogRow>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private followUp: Promise<void> | null = null;

  constructor(
    private readonly o: {
      /** Writes rows and answers how many new attributes it left out. */
      write: (rows: CatalogRow[]) => Promise<number>;
      limit: number;
      flushMs: number;
      metrics: Metrics;
      logger: Logger;
      now: () => Date;
    },
  ) {
    o.metrics.contextCatalogQueue.collect(() => {
      o.metrics.contextCatalogQueue.set(this.pending.size);
    });
  }

  get size(): number {
    return this.pending.size;
  }

  /** Holds every attribute in the report, or none when the bound would be passed. */
  offer(environmentId: string, report: CatalogReport): boolean {
    const keys = report.kinds.flatMap((k) =>
      k.attributes.map((a) => `${environmentId}\u0000${k.kind}\u0000${a.name}`),
    );
    const fresh = keys.filter((key) => !this.pending.has(key)).length;
    if (this.pending.size + fresh > this.o.limit) {
      this.o.metrics.contextCatalog.inc({ result: 'refused' }, keys.length);
      return false;
    }
    const now = this.o.now();
    for (const k of report.kinds) {
      for (const a of k.attributes) {
        const key = `${environmentId}\u0000${k.kind}\u0000${a.name}`;
        let row = this.pending.get(key);
        if (row === undefined) {
          row = {
            environmentId,
            kind: k.kind,
            name: a.name,
            types: new Set(),
            samples: new Map(),
            private: false,
            seenAt: now,
          };
          this.pending.set(key, row);
        }
        for (const t of a.types) row.types.add(t);
        row.seenAt = now;
        if (a.private === true) {
          row.private = true;
          row.samples.clear();
        } else if (!row.private) {
          addSamples(row.samples, a.samples ?? []);
        }
      }
    }
    this.o.metrics.contextCatalog.inc({ result: 'accepted' }, keys.length);
    return true;
  }

  /** Held attributes of one environment, which a listing merges over the stored rows. */
  pendingFor(environmentId: string): CatalogRow[] {
    // Rows being written count too, or a listing during a flush would miss
    // them. An attribute can be in both; the listing merges the two.
    return [...this.writing.values(), ...this.pending.values()].filter(
      (r) => r.environmentId === environmentId,
    );
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.flush();
    }, this.o.flushMs);
    this.timer.unref();
  }

  /** Writes everything held. On failure the rows are merged back with anything newer. */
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
      const dropped = await this.o.write([...batch.values()]);
      if (dropped > 0) this.o.metrics.contextCatalog.inc({ result: 'dropped' }, dropped);
      this.o.metrics.flushDuration.observe(seconds(), { queue: 'context_catalog', result: 'ok' });
    } catch (err) {
      this.o.metrics.flushDuration.observe(seconds(), {
        queue: 'context_catalog',
        result: 'error',
      });
      this.o.logger.warn({ err, rows: batch.size }, 'context catalog flush failed; will retry');
      for (const [key, row] of batch) {
        const newer = this.pending.get(key);
        if (newer === undefined) {
          this.pending.set(key, row);
          continue;
        }
        for (const t of row.types) newer.types.add(t);
        if (row.private) {
          newer.private = true;
          newer.samples.clear();
        } else if (!newer.private) {
          const merged = new Map(row.samples);
          addSamples(merged, newer.samples.values());
          newer.samples = merged;
        }
      }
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

const compareRows = (a: CatalogRow, b: CatalogRow): number =>
  a.environmentId !== b.environmentId
    ? a.environmentId < b.environmentId
      ? -1
      : 1
    : a.kind !== b.kind
      ? a.kind < b.kind
        ? -1
        : 1
      : a.name < b.name
        ? -1
        : a.name > b.name
          ? 1
          : 0;

/**
 * Upserts catalog rows, in key order so two servers flushing at once take row
 * locks in the same order. Types are unioned, `private` once true stays true
 * and empties the samples, samples keep the 10 oldest distinct values, and
 * `last_seen_at` only moves forward. An environment holds at most
 * CATALOG_ATTRIBUTES attributes: rows it already has are always updated, and
 * new ones past the bound are left out and counted. Two servers flushing new
 * attributes for one environment at once can pass it by one flush's worth.
 */
export function contextCatalogWriter(db: Db, maxAttributes = CATALOG_ATTRIBUTES) {
  return async (rows: CatalogRow[]): Promise<number> => {
    const byEnvironment = new Map<string, CatalogRow[]>();
    for (const r of [...rows].sort(compareRows)) {
      const list = byEnvironment.get(r.environmentId);
      if (list === undefined) byEnvironment.set(r.environmentId, [r]);
      else list.push(r);
    }
    let dropped = 0;
    const keep: CatalogRow[] = [];
    for (const [environmentId, list] of byEnvironment) {
      const stored = await sql<{ kind: string; name: string; total: string | number }>`
        SELECT a.kind, a.name, (SELECT count(*) FROM context_attributes
          WHERE environment_id = ${environmentId}) AS total
        FROM context_attributes a
        WHERE a.environment_id = ${environmentId}
          AND (a.kind, a.name) IN (
            SELECT * FROM unnest(${list.map((r) => r.kind)}::text[], ${list.map((r) => r.name)}::text[]))
      `.execute(db);
      const known = new Set(stored.rows.map((r) => `${r.kind}\u0000${r.name}`));
      let total: number;
      if (stored.rows.length > 0) total = Number(stored.rows[0]?.total);
      else {
        const count = await db
          .selectFrom('context_attributes')
          .select((eb) => eb.fn.countAll<string | number>().as('n'))
          .where('environment_id', '=', environmentId)
          .executeTakeFirstOrThrow();
        total = Number(count.n);
      }
      let room = Math.max(0, maxAttributes - total);
      for (const r of list) {
        if (known.has(`${r.kind}\u0000${r.name}`)) keep.push(r);
        else if (room > 0) {
          keep.push(r);
          room--;
        } else dropped++;
      }
    }
    for (let i = 0; i < keep.length; i += 1000) {
      await db
        .insertInto('context_attributes')
        .values(
          keep.slice(i, i + 1000).map((r) => ({
            environment_id: r.environmentId,
            kind: r.kind,
            name: r.name,
            types: ATTRIBUTE_TYPES.filter((t) => r.types.has(t)),
            samples: JSON.stringify(r.private ? [] : [...r.samples.values()]),
            private: r.private,
            first_seen_at: r.seenAt,
            last_seen_at: r.seenAt,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['environment_id', 'kind', 'name']).doUpdateSet({
            types: sql`ARRAY(SELECT DISTINCT t FROM unnest(context_attributes.types || excluded.types) AS t ORDER BY t)`,
            private: sql`context_attributes.private OR excluded.private`,
            samples: sql`CASE WHEN context_attributes.private OR excluded.private THEN '[]'::jsonb
              ELSE (SELECT coalesce(jsonb_agg(v ORDER BY o), '[]'::jsonb) FROM (
                SELECT v, min(o) AS o
                FROM jsonb_array_elements(context_attributes.samples || excluded.samples)
                  WITH ORDINALITY AS e(v, o)
                GROUP BY v ORDER BY min(o) LIMIT ${sql.lit(CATALOG_SAMPLES)}) s) END`,
            last_seen_at: sql`greatest(context_attributes.last_seen_at, excluded.last_seen_at)`,
          }),
        )
        .execute();
    }
    return dropped;
  };
}

/** Removes attributes not reported within the retention window, a bounded batch per turn. */
export function pruneContextCatalog(db: Db, retentionDays = CATALOG_RETENTION_DAYS) {
  return async (now: Date): Promise<number> => {
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
    const result = await sql`
      DELETE FROM context_attributes WHERE (environment_id, kind, name) IN (
        SELECT environment_id, kind, name FROM context_attributes
        WHERE last_seen_at < ${cutoff}
        LIMIT 5000
      )`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  };
}

export interface CatalogAttributeView {
  name: string;
  /** In the order string, number, boolean, list. */
  types: AttributeType[];
  /** Up to 10 values seen, oldest first; empty for `key` and private attributes. */
  samples: ContextScalar[];
  /** Some SDK reported it private: its values are never stored. */
  private: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ContextCatalogView {
  /** `user` first, then by name. */
  kinds: { kind: string; attributes: CatalogAttributeView[] }[];
}

interface Held {
  types: Set<string>;
  samples: Map<string, ContextScalar>;
  private: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/**
 * The kinds and attributes SDKs have reported evaluating in an environment.
 * Reports this server holds but has not written yet are merged in, so an
 * attribute shows up as soon as an SDK reports it.
 */
export async function listContextCatalog(
  db: Db,
  environmentId: string,
  pending: readonly CatalogRow[] = [],
): Promise<ContextCatalogView> {
  const rows = await db
    .selectFrom('context_attributes')
    .selectAll()
    .where('environment_id', '=', environmentId)
    .execute();
  const held = new Map<string, Map<string, Held>>();
  const at = (kind: string) => {
    let m = held.get(kind);
    if (m === undefined) held.set(kind, (m = new Map<string, Held>()));
    return m;
  };
  for (const r of rows) {
    const samples = new Map<string, ContextScalar>();
    addSamples(samples, r.samples);
    at(r.kind).set(r.name, {
      types: new Set(r.types),
      samples,
      private: r.private,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
    });
  }
  for (const p of pending) {
    const kind = at(p.kind);
    const stored = kind.get(p.name);
    if (stored === undefined) {
      kind.set(p.name, {
        types: new Set(p.types),
        samples: p.private ? new Map<string, ContextScalar>() : new Map(p.samples),
        private: p.private,
        firstSeenAt: p.seenAt,
        lastSeenAt: p.seenAt,
      });
      continue;
    }
    for (const t of p.types) stored.types.add(t);
    if (p.private) {
      stored.private = true;
      stored.samples.clear();
    } else if (!stored.private) addSamples(stored.samples, p.samples.values());
    if (p.seenAt > stored.lastSeenAt) stored.lastSeenAt = p.seenAt;
  }
  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const kinds = [...held.keys()].sort((a, b) =>
    a === DEFAULT_CONTEXT_KIND ? -1 : b === DEFAULT_CONTEXT_KIND ? 1 : byName(a, b),
  );
  return {
    kinds: kinds.map((kind) => {
      const attrs = held.get(kind) ?? new Map<string, Held>();
      const names = [...attrs.keys()].sort((a, b) =>
        a === 'key' ? -1 : b === 'key' ? 1 : byName(a, b),
      );
      return {
        kind,
        attributes: names.map((name): CatalogAttributeView => {
          const h = attrs.get(name) as Held;
          return {
            name,
            types: ATTRIBUTE_TYPES.filter((t) => h.types.has(t)),
            samples: h.private ? [] : [...h.samples.values()],
            private: h.private,
            firstSeenAt: h.firstSeenAt.toISOString(),
            lastSeenAt: h.lastSeenAt.toISOString(),
          };
        }),
      };
    }),
  };
}
