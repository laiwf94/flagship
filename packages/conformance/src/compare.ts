// The case format and the comparison every evaluator is held to. This module
// uses no Node API, so tests can bundle it for Deno and workerd.

import {
  canonicalJson,
  type Evaluation,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core/evaluator';

export interface ConformanceTest {
  name: string;
  flag: string;
  context: Record<string, unknown>;
  expect:
    { reason: string; variant: string; value: unknown } | { reason: 'ERROR'; errorCode: string };
}

/** One stream patch and the checksum of the ruleset after it is applied. */
export interface ConformancePatch {
  version: number;
  kind: 'flag' | 'segment';
  key: string;
  value: Flag | Segment | null;
  checksum: string;
}

/** A JSON value, its canonical JSON (RFC 8785) and the SHA-256 hex of that text. */
export interface CanonicalVector {
  value: unknown;
  json: string;
  sha256: string;
}

export interface ConformanceCase {
  name: string;
  description: string;
  ruleset: Ruleset;
  tests: ConformanceTest[];
  /** Checksum every SDK must compute for `ruleset`. */
  checksum?: string;
  /** Patches applied in order, each with the checksum after it. */
  patches?: ConformancePatch[];
  canonical?: CanonicalVector[];
}

/** What an evaluator under test reports. Extra fields such as ruleId are ignored. */
export type Observed =
  { reason: string; variant: string; value: unknown } | { reason: 'ERROR'; errorCode: string };

export function toObserved(e: Evaluation): Observed {
  return e.reason === 'ERROR'
    ? { reason: 'ERROR', errorCode: e.errorCode }
    : { reason: e.reason, variant: e.variant, value: e.value };
}

/** Returns a description of the mismatch, or undefined when they agree. */
export function mismatch(
  expected: ConformanceTest['expect'],
  observed: Observed,
): string | undefined {
  const pick = (o: Observed) =>
    o.reason === 'ERROR' && 'errorCode' in o
      ? { reason: o.reason, errorCode: o.errorCode }
      : {
          reason: o.reason,
          variant: (o as { variant: string }).variant,
          value: (o as { value: unknown }).value,
        };
  // Canonical JSON, so a value whose object keys came back in another order
  // (Postgres jsonb sorts them, for one) still counts as the same value.
  const a = canonicalJson(pick(expected));
  const b = canonicalJson(pick(observed));
  return a === b ? undefined : `expected ${a}, got ${b}`;
}
