import { z } from 'zod';
import {
  ATTRIBUTE_OPERATORS,
  FLAG_TYPES,
  KEY_MESSAGE,
  KEY_PATTERN,
  LIMITS,
  ROLLOUT_TOTAL,
} from './limits.js';
import { isContextKind, isMultiContext, type Context } from './context.js';

export {
  ATTRIBUTE_OPERATORS,
  FLAG_TYPES,
  KEY_MESSAGE,
  KEY_PATTERN,
  LIMITS,
  ROLLOUT_TOTAL,
  isKey,
  own,
  type AttributeOperator,
  type FlagType,
} from './limits.js';

export const keySchema = z.string().min(1).max(LIMITS.keyLength).regex(KEY_PATTERN, KEY_MESSAGE);

export const attributeNameSchema = z
  .string()
  .min(1)
  .max(LIMITS.attributeNameLength)
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/, 'must be a plain attribute name such as "country"');

/**
 * The kind of context a clause, rollout or segment list reads: "user" when
 * it names none, which is the kind every flat context has (see context.ts).
 */
export const contextKindSchema = z
  .string()
  .min(1)
  .max(LIMITS.contextKindLength)
  .regex(/^[a-z][a-z0-9_-]*$/, 'must be a context kind such as "organization"')
  .refine((v) => !['kind', 'key', 'multi'].includes(v), {
    message: 'cannot be "kind", "key" or "multi"',
  });

export const clauseValueSchema = z.union([
  z.string().max(LIMITS.clauseValueLength),
  z.number(),
  z.boolean(),
]);
export type ClauseValue = z.infer<typeof clauseValueSchema>;

/**
 * The time zone an inWindow clause reads local time in: its IANA name, and
 * its rules, which travel with the clause so that no SDK needs a zone
 * database (see window.ts; zoneRule in zones.ts gives the rule for a name).
 */
export const clauseZoneSchema = z.strictObject({
  name: z.string().min(1).max(LIMITS.zoneNameLength),
  rule: z.string().min(1).max(LIMITS.zoneRuleLength),
});
export type ClauseZone = z.infer<typeof clauseZoneSchema>;

export const attributeClauseSchema = z.strictObject({
  /** The kind of context whose attribute is read; "user" when absent. */
  contextKind: contextKindSchema.optional(),
  attribute: attributeNameSchema,
  operator: z.enum(ATTRIBUTE_OPERATORS),
  values: z.array(clauseValueSchema).min(1).max(LIMITS.valuesPerClause),
  negate: z.boolean().optional(),
  /** Only on inWindow clauses, where it is required. */
  zone: clauseZoneSchema.optional(),
});
export type AttributeClause = z.infer<typeof attributeClauseSchema>;

export const segmentClauseSchema = z.strictObject({
  operator: z.literal('inSegment'),
  segments: z.array(keySchema).min(1).max(LIMITS.segmentsPerClause),
  negate: z.boolean().optional(),
});
export type SegmentClause = z.infer<typeof segmentClauseSchema>;

export const clauseSchema = z.union([segmentClauseSchema, attributeClauseSchema]);
export type Clause = z.infer<typeof clauseSchema>;

export const weightedVariantSchema = z.strictObject({
  variant: keySchema,
  weight: z.int().min(0).max(ROLLOUT_TOTAL),
});

export const rolloutSchema = z
  .strictObject({
    /** The kind of context whose key, or bucketBy attribute, is hashed; "user" when absent. */
    contextKind: contextKindSchema.optional(),
    bucketBy: attributeNameSchema.optional(),
    variants: z.array(weightedVariantSchema).min(1).max(LIMITS.variantsPerFlag),
  })
  .refine((r) => r.variants.reduce((sum, v) => sum + v.weight, 0) === ROLLOUT_TOTAL, {
    message: `weights must add up to ${ROLLOUT_TOTAL} (100%)`,
    path: ['variants'],
  });
export type Rollout = z.infer<typeof rolloutSchema>;

export const serveSchema = z.union([
  z.strictObject({ variant: keySchema }),
  z.strictObject({ rollout: rolloutSchema }),
]);
export type Serve = z.infer<typeof serveSchema>;

const ruleIdSchema = keySchema.max(64);

export const ruleSchema = z.strictObject({
  id: ruleIdSchema,
  description: z.string().max(LIMITS.descriptionLength).optional(),
  clauses: z.array(clauseSchema).min(1).max(LIMITS.clausesPerRule),
  serve: serveSchema,
});
export type Rule = z.infer<typeof ruleSchema>;

/** Where a rollout plan writes its split: the default rule or one rule, by id. */
export const rolloutTargetSchema = z.union([
  z.literal('fallthrough'),
  z.strictObject({ rule: ruleIdSchema }),
]);
export type RolloutTarget = z.infer<typeof rolloutTargetSchema>;

export const rolloutStepSchema = z.strictObject({
  /** Share of contexts on the rolled-out variant, out of ROLLOUT_TOTAL. */
  weight: z.int().min(1).max(ROLLOUT_TOTAL),
  /** Minutes to stay on this step before the next one; not used on the last step. */
  holdMinutes: z.int().min(1).max(LIMITS.rolloutHoldMinutes).optional(),
});
export type RolloutStep = z.infer<typeof rolloutStepSchema>;

/**
 * A metric that stops a rollout when the rolled-out variant does measurably
 * worse than the baseline on it. Per exposed context, like an experiment
 * metric: `conversion` is the share that sent the event at least once,
 * `count` how many times they sent it, `value` the sum of its values.
 * `worse` says which way is bad (an error rate gets worse going up, a
 * checkout rate going down), and `threshold` is the relative change the
 * rollout tolerates: 0.1 breaches only when the variant is confidently more
 * than 10% worse. `action` pauses the plan or rolls the serve back to the
 * baseline. A guard waits for `minContexts` exposed contexts on each side.
 */
export const rolloutGuardSchema = z.strictObject({
  event: keySchema,
  kind: z.enum(['conversion', 'count', 'value']).default('conversion'),
  worse: z.enum(['higher', 'lower']).default('higher'),
  threshold: z.number().min(0).max(10).default(0),
  minContexts: z.int().min(10).max(LIMITS.guardMinContexts).default(100),
  action: z.enum(['pause', 'rollback']).default('pause'),
});
export type RolloutGuard = z.infer<typeof rolloutGuardSchema>;

/**
 * A progressive rollout of one variant over another on one serve of a flag.
 * Steps only grow, so with the sticky bucketing in bucket.ts nobody who got
 * `variant` at one step loses it at the next; the last step is 100%.
 */
export const rolloutPlanSchema = z
  .strictObject({
    target: rolloutTargetSchema,
    variant: keySchema,
    baseline: keySchema,
    contextKind: contextKindSchema.optional(),
    bucketBy: attributeNameSchema.optional(),
    steps: z.array(rolloutStepSchema).min(1).max(LIMITS.rolloutSteps),
    guards: z.array(rolloutGuardSchema).max(LIMITS.rolloutGuards).optional(),
  })
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    plan.guards?.forEach((g, i) => {
      const id = `${g.event}|${g.kind}`;
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['guards', i, 'event'],
          message: `a guard on "${g.event}" (${g.kind}) is already listed`,
        });
      }
      seen.add(id);
    });
    if (plan.variant === plan.baseline) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseline'],
        message: 'must differ from the rolled-out variant',
      });
    }
    plan.steps.forEach((step, i) => {
      const prev = plan.steps[i - 1];
      if (prev !== undefined && step.weight <= prev.weight) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', i, 'weight'],
          message: 'must be larger than the step before',
        });
      }
      if (i < plan.steps.length - 1 && step.holdMinutes === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', i, 'holdMinutes'],
          message: 'is required on every step but the last',
        });
      }
    });
    if (plan.steps.at(-1)?.weight !== ROLLOUT_TOTAL) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps', plan.steps.length - 1, 'weight'],
        message: `the last step must be ${ROLLOUT_TOTAL} (100%)`,
      });
    }
  });
export type RolloutPlan = z.infer<typeof rolloutPlanSchema>;

export const prerequisiteSchema = z.strictObject({
  flag: keySchema,
  variant: keySchema,
});
export type Prerequisite = z.infer<typeof prerequisiteSchema>;

export const variantSchema = z.strictObject({
  key: keySchema,
  value: z.json(),
  name: z.string().max(100).optional(),
});
export type Variant = z.infer<typeof variantSchema>;

export const flagSchema = z.strictObject({
  key: keySchema,
  type: z.enum(FLAG_TYPES),
  variants: z.array(variantSchema).min(2).max(LIMITS.variantsPerFlag),
  /** Kill switch. When false every context gets `offVariant` and nothing else runs. */
  enabled: z.boolean(),
  offVariant: keySchema,
  prerequisites: z.array(prerequisiteSchema).max(LIMITS.prerequisitesPerFlag),
  rules: z.array(ruleSchema).max(LIMITS.rulesPerFlag),
  fallthrough: serveSchema,
  /** Mixed into the bucketing hash so two flags at 50% split users independently. */
  salt: z.string().min(1).max(LIMITS.keyLength),
  /** Whether client-side keys may see this flag's evaluated value. */
  clientSide: z.boolean(),
  version: z.int().min(0),
});
export type Flag = z.infer<typeof flagSchema>;

export const segmentRuleSchema = z.strictObject({
  id: ruleIdSchema,
  clauses: z.array(attributeClauseSchema).min(1).max(LIMITS.clausesPerRule),
});
export type SegmentRule = z.infer<typeof segmentRuleSchema>;

const memberSchema = z.string().min(1).max(LIMITS.segmentMemberLength);

/** SHA-256 of some bytes, as 64 lowercase hex digits. */
export const sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hex digits');

export const segmentSchema = z.strictObject({
  key: keySchema,
  /**
   * The kind of context whose keys `included` and `excluded` hold: "user"
   * when absent, as every segment written before kinds existed. Its rules
   * name kinds through their own clauses.
   */
  contextKind: contextKindSchema.optional(),
  included: z.array(memberSchema).max(LIMITS.segmentMembers),
  excluded: z.array(memberSchema).max(LIMITS.segmentMembers),
  rules: z.array(segmentRuleSchema).max(LIMITS.segmentRules),
  /**
   * SHA-256 of a membership file (see bigsegment.ts) whose keys, of the
   * segment's context kind, are included like `included`'s. Up to a million
   * keys stay out of the ruleset this way; SDKs fetch the file by this hash.
   */
  memberFile: sha256HexSchema.optional(),
  version: z.int().min(0),
});
export type Segment = z.infer<typeof segmentSchema>;

export const rulesetSchema = z.strictObject({
  environment: keySchema,
  version: z.int().min(0),
  flags: z.record(keySchema, flagSchema),
  segments: z.record(keySchema, segmentSchema),
  /** RulesetDigest checksum of flags and segments, sent by the server for SDKs to verify. */
  checksum: sha256HexSchema.optional(),
});
export type Ruleset = z.infer<typeof rulesetSchema>;

const contextValueSchema = z.union([
  z.string().max(LIMITS.contextStringLength),
  z.number(),
  z.boolean(),
  z.null(),
  z
    .array(z.union([z.string().max(LIMITS.contextStringLength), z.number(), z.boolean()]))
    .max(LIMITS.contextArrayLength),
]);

/** The attributes of one kind of context. `key` identifies it within its kind. */
export const contextAttributesSchema = z
  .record(attributeNameSchema, contextValueSchema)
  .refine((c) => typeof c.key === 'string' && c.key.length > 0, {
    message: 'key is required and must be a non-empty string',
    path: ['key'],
  })
  .refine((c) => Object.keys(c).length <= LIMITS.contextAttributes, {
    message: `at most ${LIMITS.contextAttributes} attributes`,
  });

/**
 * A multi-kind context: `kind` "multi" and one field per kind, such as
 * `{ "kind": "multi", "user": { "key": "u1" }, "organization": { "key": "acme" } }`.
 */
export const multiContextSchema = z
  .object({ kind: z.literal('multi') })
  .catchall(contextAttributesSchema)
  .superRefine((c, ctx) => {
    const kinds = Object.keys(c).filter((k) => k !== 'kind');
    for (const k of kinds) {
      if (!isContextKind(k)) {
        ctx.addIssue({
          code: 'custom',
          path: [k],
          message:
            'must be a context kind: lower-case letters, digits, "_" and "-", and not "key" or "multi"',
        });
      }
    }
    if (kinds.length < 1 || kinds.length > LIMITS.contextKinds) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: `a multi-kind context holds 1 to ${LIMITS.contextKinds} kinds`,
      });
    }
  });

/**
 * Whoever a flag is evaluated for. The flat form is a context of kind
 * "user", whose `key` identifies them and is what percentage rollouts hash
 * by default; the multi-kind form holds several kinds (see context.ts).
 */
export const contextSchema = z.unknown().transform((value, ctx): Context => {
  const schema = isMultiContext(value) ? multiContextSchema : contextAttributesSchema;
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data as Context;
  for (const issue of parsed.error.issues) {
    ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  }
  return z.NEVER;
});

export type {
  Context,
  ContextAttributes,
  ContextScalar,
  ContextValue,
  MultiContext,
} from './context.js';
