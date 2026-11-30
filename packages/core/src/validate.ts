import type { z } from 'zod';
import {
  flagSchema,
  rulesetSchema,
  segmentSchema,
  type Flag,
  type Ruleset,
  type Segment,
} from './model.js';
import {
  flagIssues,
  formatPath,
  rulesetIssues,
  segmentIssues,
  settle,
  type ValidationIssue,
  type ValidationResult,
} from './semantics.js';

export { formatPath, type ValidationIssue, type ValidationResult } from './semantics.js';

function fromZod(error: z.ZodError, prefix: readonly PropertyKey[] = []): ValidationIssue[] {
  return error.issues.map((i) => ({
    path: formatPath([...prefix, ...i.path]),
    message: i.message,
  }));
}

/** Validates one flag on its own: shape, variant types and variant references. */
export function validateFlag(input: unknown): ValidationResult<Flag> {
  const parsed = flagSchema.safeParse(input);
  if (!parsed.success) return { ok: false, issues: fromZod(parsed.error) };
  return settle(parsed.data, flagIssues(parsed.data));
}

export function validateSegment(input: unknown): ValidationResult<Segment> {
  const parsed = segmentSchema.safeParse(input);
  if (!parsed.success) return { ok: false, issues: fromZod(parsed.error) };
  return settle(parsed.data, segmentIssues(parsed.data));
}

/**
 * Validates a whole ruleset, including references between flags and segments.
 * The server runs this on the candidate ruleset before committing any edit, so
 * a stored ruleset is always valid; SDKs run it again on every snapshot.
 */
export function validateRuleset(input: unknown): ValidationResult<Ruleset> {
  const parsed = rulesetSchema.safeParse(input);
  if (!parsed.success) return { ok: false, issues: fromZod(parsed.error) };
  return settle(parsed.data, rulesetIssues(parsed.data));
}
