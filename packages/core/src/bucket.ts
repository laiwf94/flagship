import { murmur3 } from './hash.js';
import { ROLLOUT_TOTAL, own } from './limits.js';
import { contextOfKind, DEFAULT_CONTEXT_KIND } from './context.js';
import type { Context, Rollout } from './model.js';

/**
 * Bucket in [0, ROLLOUT_TOTAL) for a value under a flag's salt.
 *
 * The modulo has a bias of 2^32 mod 100,000 = 67,296 buckets getting one extra
 * hash value out of about 42,950, a relative skew of 2.3e-5. That is far below
 * anything a rollout can observe, so we keep the simple form.
 */
export function bucketOf(salt: string, value: string): number {
  return murmur3(`${salt}:${value}`) % ROLLOUT_TOTAL;
}

/**
 * The string a context is bucketed by: the key of the rollout's context kind
 * ("user" when it names none), or its `bucketBy` attribute. A missing or
 * non-scalar `bucketBy` attribute falls back to that key, so the result is
 * still stable. Undefined when the context holds no context of that kind
 * (see bucketFor).
 */
export function bucketValue(
  context: Context,
  bucketBy: string | undefined,
  contextKind: string = DEFAULT_CONTEXT_KIND,
): string | undefined {
  const attributes = contextOfKind(context, contextKind);
  if (attributes === undefined) return undefined;
  if (bucketBy === undefined || bucketBy === 'key') return attributes.key;
  const v = own(attributes, bucketBy);
  if (typeof v === 'string' && v.length > 0) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return attributes.key;
}

/** The bucket a context without the rollout's kind gets: the last one. */
export const MISSING_KIND_BUCKET = ROLLOUT_TOTAL - 1;

/**
 * The bucket a rollout puts a context in under a flag's salt. A context
 * without the rollout's kind, such as a user with no organization in a
 * rollout by organization, gets the last bucket: it lands on the last
 * variant, so with [on: p, off: 100% - p] it stays off until the rollout
 * reaches 100%, and raising p never moves it before then.
 */
export function bucketFor(
  salt: string,
  context: Context,
  rollout: Pick<Rollout, 'bucketBy' | 'contextKind'>,
): number {
  const value = bucketValue(context, rollout.bucketBy, rollout.contextKind);
  return value === undefined ? MISSING_KIND_BUCKET : bucketOf(salt, value);
}

/**
 * Walks the cumulative weight ranges in declared order. With variants
 * [on: p, off: 100% - p], a context is "on" exactly when its bucket is below p,
 * so raising p only adds contexts; nobody already "on" flips back.
 */
export function pickVariant(rollout: Rollout, bucket: number): string | undefined {
  let upper = 0;
  for (const wv of rollout.variants) {
    upper += wv.weight;
    if (bucket < upper) return wv.variant;
  }
  return rollout.variants.at(-1)?.variant;
}
