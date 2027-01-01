import { createHash } from 'node:crypto';
import {
  DEFAULT_CONTEXT_KIND,
  own,
  rulesetChecksum,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core';
import { currentTraceparent } from '@flagship/telemetry';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import type { ManagedBy } from '../db/schema.js';

export const CHANGES_CHANNEL = 'flagship_changes';

/** SHA-256 through node:crypto: the same digests as the core's, several times faster. */
export const nativeSha256 = (text: string): Uint8Array =>
  createHash('sha256').update(text, 'utf8').digest();

/** The checksum SDKs verify a ruleset against; see RulesetDigest in @flagship/core. */
export function checksumOf(ruleset: Pick<Ruleset, 'flags' | 'segments'>): string {
  return rulesetChecksum(ruleset, nativeSha256);
}

export interface FlagRow {
  id: string;
  project_id: string;
  key: string;
  name: string;
  description: string;
  type: Flag['type'];
  variants: Flag['variants'];
  salt: string;
  client_side: boolean;
  version: number;
  archived_at: Date | null;
  managed_by: ManagedBy | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConfigRow {
  environment_id: string;
  flag_id: string;
  enabled: boolean;
  off_variant: string;
  prerequisites: Flag['prerequisites'];
  rules: Flag['rules'];
  fallthrough: Flag['fallthrough'];
  version: number;
  updated_at: Date;
}

export interface SegmentRow {
  id: string;
  environment_id: string;
  key: string;
  name: string;
  description: string;
  context_kind: string;
  included: string[];
  excluded: string[];
  rules: Segment['rules'];
  member_file: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

type FlagPart = Pick<FlagRow, 'key' | 'type' | 'variants' | 'salt' | 'client_side' | 'version'>;
type ConfigPart = Pick<
  ConfigRow,
  'enabled' | 'off_variant' | 'prerequisites' | 'rules' | 'fallthrough' | 'version'
>;

/**
 * The version SDKs see for a flag in one environment. Every change bumps
 * exactly one of the two by one (metadata for all environments, targeting for
 * one), so their sum goes up by one with each change that environment sees.
 * A new flag starts at 1.
 */
export function rulesetFlagVersion(metadata: number, targeting: number): number {
  return metadata + targeting - 1;
}

/** The ruleset form of a flag in one environment: what SDKs evaluate. */
export function toFlag(f: FlagPart, c: ConfigPart): Flag {
  return {
    key: f.key,
    type: f.type,
    variants: f.variants,
    enabled: c.enabled,
    offVariant: c.off_variant,
    prerequisites: c.prerequisites,
    rules: c.rules,
    fallthrough: c.fallthrough,
    salt: f.salt,
    clientSide: f.client_side,
    version: rulesetFlagVersion(f.version, c.version),
  };
}

/**
 * The ruleset form of a segment. A segment of the user kind names no kind,
 * so it reads, and checksums, exactly as it did before segments had kinds.
 */
export function toSegment(
  s: Pick<SegmentRow, 'key' | 'included' | 'excluded' | 'rules' | 'version'> & {
    context_kind?: string | undefined;
    member_file?: string | null | undefined;
  },
): Segment {
  return {
    key: s.key,
    ...(s.context_kind === undefined || s.context_kind === DEFAULT_CONTEXT_KIND
      ? {}
      : { contextKind: s.context_kind }),
    included: s.included,
    excluded: s.excluded,
    rules: s.rules,
    ...(s.member_file === undefined || s.member_file === null ? {} : { memberFile: s.member_file }),
    version: s.version,
  };
}

/** Reads one environment's ruleset. Callers wanting a consistent snapshot pass a transaction. */
export async function loadRuleset(db: Db, environmentId: string): Promise<Ruleset> {
  const env = await db
    .selectFrom('environments')
    .select(['key', 'ruleset_version'])
    .where('id', '=', environmentId)
    .executeTakeFirstOrThrow();
  const rows = await db
    .selectFrom('flags')
    .innerJoin('flag_configs', 'flag_configs.flag_id', 'flags.id')
    .select([
      'flags.key',
      'flags.type',
      'flags.variants',
      'flags.salt',
      'flags.client_side',
      'flags.version as flag_version',
      'flag_configs.version',
      'flag_configs.enabled',
      'flag_configs.off_variant',
      'flag_configs.prerequisites',
      'flag_configs.rules',
      'flag_configs.fallthrough',
    ])
    .where('flag_configs.environment_id', '=', environmentId)
    .where('flags.archived_at', 'is', null)
    .orderBy('flags.key')
    .execute();
  const segments = await db
    .selectFrom('segments')
    .selectAll()
    .where('environment_id', '=', environmentId)
    .orderBy('key')
    .execute();
  const flags: Record<string, Flag> = {};
  for (const r of rows) flags[r.key] = toFlag({ ...r, version: r.flag_version }, r);
  return {
    environment: env.key,
    version: env.ruleset_version,
    flags,
    segments: Object.fromEntries(segments.map((s) => [s.key, toSegment(s)])),
  };
}

/**
 * Locks environment rows in a fixed order so concurrent writers can't deadlock.
 * FOR NO KEY UPDATE serialises the writers just as FOR UPDATE would, but does
 * not block the FOR KEY SHARE lock a foreign key check takes. A transaction
 * that holds other rows and then inserts an audit entry or ruleset change for
 * the environment (the lifecycle check does) would otherwise wait on a writer
 * that is itself waiting on those rows.
 */
export async function lockEnvironments(trx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await trx
    .selectFrom('environments')
    .select('id')
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
}

/**
 * Bumps the environment's ruleset version, records the patch for stream
 * resume and notifies every server instance. NOTIFY is delivered on commit,
 * so listeners never see a change that was rolled back.
 *
 * Call it after the change is written. The patch value and the checksum are
 * read back from the database in this transaction rather than taken from the
 * caller, so applying the patch to the previous ruleset gives exactly the
 * ruleset a snapshot of this version holds, checksum and all. Bumping the
 * version locks the environment row first, so concurrent writers to one
 * environment record their changes one at a time, each seeing the last.
 */
export async function recordChange(
  trx: Db,
  environmentId: string,
  kind: 'flag' | 'segment',
  key: string,
  retention: number,
): Promise<number> {
  const { ruleset_version: version } = await trx
    .updateTable('environments')
    .set((eb) => ({ ruleset_version: eb('ruleset_version', '+', 1) }))
    .where('id', '=', environmentId)
    .returning('ruleset_version')
    .executeTakeFirstOrThrow();
  const ruleset = await loadRuleset(trx, environmentId);
  const value =
    own<Flag | Segment>(kind === 'flag' ? ruleset.flags : ruleset.segments, key) ?? null;
  await trx
    .insertInto('ruleset_changes')
    .values({
      environment_id: environmentId,
      version,
      kind,
      key,
      value: value === null ? null : JSON.stringify(value),
      checksum: checksumOf(ruleset),
    })
    .execute();
  await trx
    .deleteFrom('ruleset_changes')
    .where('environment_id', '=', environmentId)
    .where('version', '<=', version - retention)
    .execute();
  // The change's trace rides along, so every instance's fan-out joins it.
  const traceparent = currentTraceparent();
  const payload = `${environmentId}:${version}${traceparent === undefined ? '' : `:${traceparent}`}`;
  await sql`SELECT pg_notify(${CHANGES_CHANNEL}, ${payload})`.execute(trx);
  return version;
}
