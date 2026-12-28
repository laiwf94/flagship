// The constants and helpers the evaluator needs, with no dependency on zod,
// so an SDK that bundles only evaluation (see evaluator.ts) stays small.

/**
 * Hard limits on ruleset size. They bound evaluation cost in every SDK and the
 * size of a snapshot on the wire, so the server enforces them on write and the
 * SDKs enforce them again on receipt.
 */
export const LIMITS = {
  keyLength: 100,
  variantsPerFlag: 20,
  stringValueLength: 4096,
  jsonValueBytes: 32_768,
  rulesPerFlag: 100,
  clausesPerRule: 20,
  valuesPerClause: 1000,
  clauseValueLength: 1024,
  segmentsPerClause: 20,
  prerequisitesPerFlag: 10,
  prerequisiteDepth: 10,
  segmentMembers: 10_000,
  segmentMemberLength: 256,
  segmentRules: 50,
  attributeNameLength: 64,
  descriptionLength: 500,
  regexPatternLength: 256,
  regexInputLength: 1024,
  zoneNameLength: 64,
  /** A zone rule with its changes: Casablanca's Ramadan changes up to 2087 take about 2,500. */
  zoneRuleLength: 8192,
  contextAttributes: 100,
  /** Kinds in one multi-kind context, such as user, organization and device. */
  contextKinds: 10,
  contextKindLength: 64,
  contextStringLength: 1024,
  contextArrayLength: 100,
  flagsPerRuleset: 5000,
  segmentsPerRuleset: 1000,
  rolloutSteps: 20,
  /** Longest hold on one rollout step: 30 days. */
  rolloutHoldMinutes: 43_200,
  /** Guard metrics on one rollout plan. */
  rolloutGuards: 5,
  /** Exposed contexts a guard can ask for on each side before it judges. */
  guardMinContexts: 1_000_000,
} as const;

/** Rollout weights are integers out of this total, so 1 unit is 0.001%. */
export const ROLLOUT_TOTAL = 100_000;

export const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const KEY_MESSAGE =
  'must start with a letter or digit and use only letters, digits, ".", "_" and "-"';

export const ATTRIBUTE_OPERATORS = [
  'equals',
  'in',
  'contains',
  'startsWith',
  'endsWith',
  'matches',
  'lt',
  'lte',
  'gt',
  'gte',
  'semverEq',
  'semverLt',
  'semverGt',
  'before',
  'after',
  'inWindow',
] as const;
export type AttributeOperator = (typeof ATTRIBUTE_OPERATORS)[number];

export const FLAG_TYPES = ['boolean', 'string', 'number', 'json'] as const;
export type FlagType = (typeof FLAG_TYPES)[number];

/** Own-property lookup, so a key like "constructor" never reaches Object.prototype. */
export function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Whether `value` is a key as keySchema accepts it: flags, segments, variants, events. */
export function isKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= LIMITS.keyLength &&
    KEY_PATTERN.test(value)
  );
}
