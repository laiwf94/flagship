import { canonicalJson, type Flag, type Ruleset, type Segment } from '@flagship/core';

/**
 * What changed in one environment between two ruleset versions. Applying it
 * to the ruleset at `from` gives the ruleset at `version`: every listed flag
 * or segment is replaced by its value, and a null value removes it. The
 * checksum is the whole ruleset's at `version`, so an SDK verifies the result
 * exactly as it verifies a patch.
 */
export interface RulesetDelta {
  environment: string;
  from: number;
  version: number;
  flags: Record<string, Flag | null>;
  segments: Record<string, Segment | null>;
  checksum: string;
}

/** One recorded change, as ruleset_changes holds it. */
export interface RecordedChange {
  version: number;
  kind: 'flag' | 'segment';
  key: string;
  value: Flag | Segment | null;
  checksum: string | null;
}

export class DeltaMismatchError extends Error {}

/**
 * Collapses the recorded changes after `from` up to and including `to` into
 * one delta: the last value of each key wins. Returns undefined when the
 * changes do not cover every version in between (older ones were pruned), so
 * the caller falls back to a full snapshot.
 *
 * `checksum` is the snapshot's at `to`. When the last change carries a
 * checksum of its own and the two disagree, the history and the snapshot
 * describe different rulesets; that is a bug, and it throws rather than hand
 * out a delta nobody can verify.
 */
export function collapseChanges(
  environment: string,
  from: number,
  to: number,
  checksum: string,
  changes: readonly RecordedChange[],
): RulesetDelta | undefined {
  if (to < from) throw new RangeError(`delta from ${from} to ${to} goes backwards`);
  if (changes.length !== to - from) return undefined;
  const flags = new Map<string, Flag | null>();
  const segments = new Map<string, Segment | null>();
  let expected = from + 1;
  for (const c of changes) {
    if (c.version !== expected) return undefined;
    expected++;
    if (c.kind === 'flag') flags.set(c.key, c.value as Flag | null);
    else segments.set(c.key, c.value as Segment | null);
  }
  const last = changes.at(-1);
  if (last !== undefined && last.checksum !== null && last.checksum !== checksum) {
    throw new DeltaMismatchError(
      `change ${last.version} has checksum ${last.checksum} but the snapshot has ${checksum}`,
    );
  }
  return {
    environment,
    from,
    version: to,
    flags: Object.fromEntries(flags),
    segments: Object.fromEntries(segments),
    checksum,
  };
}

function diffEntries<T>(
  before: Readonly<Record<string, T>>,
  after: Readonly<Record<string, T>>,
): Record<string, T | null> {
  const out = new Map<string, T | null>();
  for (const [key, value] of Object.entries(after)) {
    const old = Object.hasOwn(before, key) ? before[key] : undefined;
    if (old === undefined || canonicalJson(old) !== canonicalJson(value)) out.set(key, value);
  }
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) out.set(key, null);
  return Object.fromEntries(out);
}

/**
 * The delta between two snapshots of one environment, entry by entry. It
 * needs both rulesets in full, so the builder works from recorded changes
 * instead; this is the reference it is tested against, and what a store
 * without a change history would use.
 */
export function diffRulesets(from: Ruleset, to: Ruleset & { checksum: string }): RulesetDelta {
  return {
    environment: to.environment,
    from: from.version,
    version: to.version,
    flags: diffEntries(from.flags, to.flags),
    segments: diffEntries(from.segments, to.segments),
    checksum: to.checksum,
  };
}

/** Applies a delta to the ruleset it starts from. */
export function applyDelta(ruleset: Ruleset, delta: RulesetDelta): Ruleset {
  if (ruleset.version !== delta.from) {
    throw new RangeError(`delta starts at ${delta.from}, the ruleset is at ${ruleset.version}`);
  }
  const apply = <T>(base: Readonly<Record<string, T>>, changes: Record<string, T | null>) => {
    const out = new Map(Object.entries(base));
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) out.delete(key);
      else out.set(key, value);
    }
    return Object.fromEntries(out);
  };
  return {
    environment: delta.environment,
    version: delta.version,
    flags: apply(ruleset.flags, delta.flags),
    segments: apply(ruleset.segments, delta.segments),
  };
}
