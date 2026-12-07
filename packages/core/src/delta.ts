import type { RulesetDigest } from './checksum.js';
import { isKey, own } from './limits.js';
import type { Flag, Ruleset, Segment } from './model.js';
import type { ValidationResult } from './semantics.js';

/**
 * What changed in one environment between two ruleset versions, as
 * `GET /sdk/v1/ruleset?since=<from>` answers when `x-flagship-ruleset` says
 * `delta`. Applying it to the ruleset at `from` gives the ruleset at
 * `version`: every listed flag or segment is replaced by its value, and a
 * null value removes it. `checksum` is the whole ruleset's at `version`.
 */
export interface RulesetDelta {
  environment: string;
  from: number;
  version: number;
  flags: Record<string, Flag | null>;
  segments: Record<string, Segment | null>;
  checksum: string;
}

/** How an SDK checks one flag or segment: validateFlag (zod) or parseFlag (no zod). */
export interface EntryCheckers {
  flag: (input: unknown) => ValidationResult<Flag>;
  segment: (input: unknown) => ValidationResult<Segment>;
}

/**
 * A delta that applies: the ruleset it gives, the keys whose content changed
 * (sorted), and how to commit the digest.
 */
export interface AppliedDelta {
  ok: true;
  ruleset: Ruleset;
  flags: string[];
  segments: string[];
  /** Moves the digest to the new ruleset. Call it only once the ruleset is taken. */
  commit: () => void;
}

/** Why a delta could not be applied; the SDK fetches the whole ruleset instead. */
export interface RejectedDelta {
  ok: false;
  reason: string;
  meta: Record<string, unknown>;
}

const HEX64 = /^[0-9a-f]{64}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isVersion(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Checks a delta against the ruleset in use and works out the ruleset it
 * gives, without changing anything. It is refused, so the caller falls back
 * to a full snapshot, when it is malformed, starts from another version,
 * belongs to another environment, holds an entry that is not valid, or does
 * not give the checksum it carries. `digest` must be the one of `current`.
 */
export function applyRulesetDelta(
  current: Ruleset,
  digest: RulesetDigest,
  input: unknown,
  check: EntryCheckers,
): AppliedDelta | RejectedDelta {
  const reject = (reason: string, meta: Record<string, unknown> = {}): RejectedDelta => ({
    ok: false,
    reason,
    meta,
  });
  if (!isRecord(input)) return reject('the delta is not an object');
  const { environment, from, version, checksum } = input;
  if (
    typeof environment !== 'string' ||
    !isVersion(from) ||
    !isVersion(version) ||
    typeof checksum !== 'string' ||
    !HEX64.test(checksum) ||
    !isRecord(input.flags) ||
    !isRecord(input.segments)
  ) {
    return reject('the delta is malformed');
  }
  if (environment !== current.environment) {
    return reject('the delta is for another environment', {
      expected: current.environment,
      actual: environment,
    });
  }
  if (from !== current.version || version < from) {
    return reject('the delta does not start at the version in use', {
      from,
      version,
      current: current.version,
    });
  }
  const changes: { kind: 'flag' | 'segment'; key: string; value: Flag | Segment | null }[] = [];
  const flags = new Map<string, Flag | null>();
  const segments = new Map<string, Segment | null>();
  for (const kind of ['flag', 'segment'] as const) {
    const entries = kind === 'flag' ? input.flags : input.segments;
    for (const [key, raw] of Object.entries(entries)) {
      if (!isKey(key)) return reject(`the delta has an invalid ${kind} key`, { key });
      let value: Flag | Segment | null = null;
      if (raw !== null) {
        const v = check[kind](raw);
        if (!v.ok) {
          return reject(`the delta has an invalid ${kind}`, { key, issues: v.issues.slice(0, 5) });
        }
        if (v.value.key !== key) {
          return reject(`the delta lists a ${kind} under another key`, {
            key,
            actual: v.value.key,
          });
        }
        value = v.value;
      }
      changes.push({ kind, key, value });
      if (kind === 'flag') flags.set(key, value as Flag | null);
      else segments.set(key, value as Segment | null);
    }
  }
  const pending = digest.prepareAll(changes);
  if (pending.checksum !== checksum) {
    return reject('the delta does not match its checksum', {
      version,
      expected: checksum,
      actual: pending.checksum,
    });
  }
  const merge = <T>(base: Record<string, T>, delta: Map<string, T | null>): Record<string, T> => {
    if (delta.size === 0) return base;
    const out = new Map(Object.entries(base));
    for (const [key, value] of delta) {
      if (value === null) out.delete(key);
      else out.set(key, value);
    }
    return Object.fromEntries(out);
  };
  // Only entries that really differ count as changed: a delta may list an
  // entry that was changed and changed back.
  const differs = (base: Record<string, unknown>, key: string, value: unknown) =>
    JSON.stringify(own(base, key)) !== JSON.stringify(value ?? undefined);
  const changed = (base: Record<string, unknown>, delta: Map<string, unknown>) =>
    [...delta]
      .filter(([k, v]) => differs(base, k, v))
      .map(([k]) => k)
      .sort();
  return {
    ok: true,
    ruleset: {
      environment,
      version,
      flags: merge(current.flags, flags),
      segments: merge(current.segments, segments),
      checksum,
    },
    flags: changed(current.flags, flags),
    segments: changed(current.segments, segments),
    commit: pending.apply,
  };
}
