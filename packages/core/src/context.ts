// Contexts of one or several kinds, with no dependency on zod so the edge
// SDK's evaluator can use it (see evaluator.ts).
//
// A context is either the flat form every SDK has always taken, which is a
// context of the default kind "user":
//
//   { "key": "user-42", "country": "de" }
//
// or a multi-kind context, which names each kind it holds:
//
//   { "kind": "multi", "user": { "key": "user-42" }, "organization": { "key": "acme" } }
//
// A context is multi-kind exactly when its `kind` is "multi" and it has no
// `key`. A flat context always has a string `key`, so no context that
// evaluated before multi-kind contexts existed is read any differently: one
// that happens to send an attribute named "kind", even "multi", is still a
// flat user context. A single context of another kind is written as a
// multi-kind context with one kind.

import { LIMITS, own } from './limits.js';

/** A list attribute holds strings, numbers or booleans. */
export type ContextScalar = string | number | boolean;
export type ContextValue = ContextScalar | null | ContextScalar[];

/** The attributes of one kind of context: `key` identifies it within its kind. */
export type ContextAttributes = { key: string } & Record<string, ContextValue>;

/** A context of several kinds, each with its own key and attributes. */
export type MultiContext = { kind: 'multi' } & Record<string, ContextAttributes | 'multi'>;

/**
 * Whoever a flag is evaluated for: a flat context of kind "user", or a
 * multi-kind context.
 */
export type Context = ContextAttributes | MultiContext;

/** The kind a flat context has, and the kind clauses and rollouts use when they name none. */
export const DEFAULT_CONTEXT_KIND = 'user';

const KIND_PATTERN = /^[a-z][a-z0-9_-]*$/;

/** Names a multi-kind context cannot use for a kind, since they mean something else there. */
const RESERVED_KINDS: readonly string[] = ['kind', 'key', 'multi'];

/**
 * Whether `value` can name a context kind: lower-case letters, digits, "_"
 * and "-", starting with a letter, at most LIMITS.contextKindLength long,
 * and not "kind", "key" or "multi".
 */
export function isContextKind(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= LIMITS.contextKindLength &&
    KIND_PATTERN.test(value) &&
    !RESERVED_KINDS.includes(value)
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasKey(v: unknown): v is ContextAttributes {
  return isRecord(v) && typeof v.key === 'string' && v.key.length > 0;
}

/** Whether `context` is in the multi-kind form: `kind` "multi" and no `key`. */
export function isMultiContext(context: unknown): context is MultiContext {
  return isRecord(context) && context.kind === 'multi' && !Object.hasOwn(context, 'key');
}

/**
 * Whether evaluation can read `context`: a flat context with a non-empty
 * string key, or a multi-kind context with one to LIMITS.contextKinds kinds,
 * each named as isContextKind allows and each with a non-empty string key.
 * Attribute values are not checked here; one evaluation cannot use doesn't
 * match anything.
 */
export function isEvaluableContext(context: unknown): context is Context {
  if (!isMultiContext(context)) return hasKey(context);
  let kinds = 0;
  for (const name of Object.keys(context)) {
    if (name === 'kind') continue;
    if (!isContextKind(name) || !hasKey(context[name])) return false;
    kinds++;
  }
  return kinds >= 1 && kinds <= LIMITS.contextKinds;
}

/**
 * The attributes of one kind in a context that isEvaluableContext accepted,
 * or undefined when it has none of that kind. A flat context is of kind
 * "user" only.
 */
export function contextOfKind(context: Context, kind: string): ContextAttributes | undefined {
  if (!isMultiContext(context)) return kind === DEFAULT_CONTEXT_KIND ? context : undefined;
  if (kind === 'kind') return undefined;
  const found = own(context, kind);
  return hasKey(found) ? found : undefined;
}

/** The kinds a context holds, in the order its fields were written. */
export function contextKinds(context: Context): string[] {
  if (!isMultiContext(context)) return [DEFAULT_CONTEXT_KIND];
  return Object.keys(context).filter((k) => k !== 'kind' && hasKey(context[k]));
}

/**
 * One string that identifies a context in exposure and conversion events, so
 * a conversion is matched with the exposure of the same context. A flat
 * context, and a multi-kind context holding only a user, is its user key, as
 * it has always been. Any other context is its kinds in sorted order, each as
 * `kind:key` with "%" and ":" in the key escaped as %25 and %3A, joined by ":",
 * so `{ kind: "multi", user: { key: "u1" }, organization: { key: "acme" } }`
 * is "organization:acme:user:u1". Undefined when isEvaluableContext refuses
 * the context.
 */
export function canonicalContextKey(context: unknown): string | undefined {
  if (!isEvaluableContext(context)) return undefined;
  if (!isMultiContext(context)) return context.key;
  const kinds = contextKinds(context).sort();
  if (kinds.length === 1 && kinds[0] === DEFAULT_CONTEXT_KIND) {
    return (context[DEFAULT_CONTEXT_KIND] as ContextAttributes).key;
  }
  return kinds
    .map((k) => {
      const key = (context[k] as ContextAttributes).key;
      return `${k}:${key.replaceAll('%', '%25').replaceAll(':', '%3A')}`;
    })
    .join(':');
}
