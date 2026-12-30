// `@flagship/core/evaluator`: evaluation, checksums, ruleset validation and
// the context catalog with no dependency on zod, for SDKs where bundle size matters (the edge
// SDK). evaluator.test.ts fails if anything reachable from here imports zod.

export * from './limits.js';
export * from './context.js';
export * from './shape.js';
export { formatPath, type ValidationIssue, type ValidationResult } from './semantics.js';
export * from './hash.js';
export * from './checksum.js';
export * from './delta.js';
export * from './answer.js';
export * from './bucket.js';
export * from './semver.js';
export * from './time.js';
export * from './window.js';
export * from './regex.js';
export * from './operators.js';
export * from './evaluate.js';
export * from './catalog.js';
export type {
  AttributeClause,
  Clause,
  ClauseZone,
  ClauseValue,
  Flag,
  Prerequisite,
  Rollout,
  Rule,
  Ruleset,
  Segment,
  SegmentClause,
  SegmentRule,
  Serve,
  Variant,
} from './model.js';
