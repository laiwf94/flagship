import { contextOfKind, DEFAULT_CONTEXT_KIND } from './context.js';
import { own, type AttributeOperator } from './limits.js';
import type { AttributeClause, ClauseValue, Context, ContextValue } from './model.js';
import { matchesPattern, patternProblem } from './regex.js';
import { compareSemver, parseSemver } from './semver.js';
import { instantOf, parseTimestamp } from './time.js';
import { inWindow, parseWindow, parseZoneRule, type Window, type ZoneRule } from './window.js';

type Scalar = Exclude<ContextValue, null | unknown[]>;

function matchOne(op: AttributeOperator, actual: Scalar, expected: ClauseValue): boolean {
  switch (op) {
    case 'equals':
    case 'in':
      return actual === expected;
    case 'contains':
      return (
        typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected)
      );
    case 'startsWith':
      return (
        typeof actual === 'string' && typeof expected === 'string' && actual.startsWith(expected)
      );
    case 'endsWith':
      return (
        typeof actual === 'string' && typeof expected === 'string' && actual.endsWith(expected)
      );
    case 'matches':
      return (
        typeof actual === 'string' &&
        typeof expected === 'string' &&
        matchesPattern(expected, actual)
      );
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      if (typeof actual !== 'number' || typeof expected !== 'number') return false;
      if (op === 'lt') return actual < expected;
      if (op === 'lte') return actual <= expected;
      if (op === 'gt') return actual > expected;
      return actual >= expected;
    }
    case 'semverEq':
    case 'semverLt':
    case 'semverGt': {
      if (typeof actual !== 'string' || typeof expected !== 'string') return false;
      const a = parseSemver(actual);
      const b = parseSemver(expected);
      if (a === undefined || b === undefined) return false;
      const c = compareSemver(a, b);
      return op === 'semverEq' ? c === 0 : op === 'semverLt' ? c < 0 : c > 0;
    }
    case 'before':
    case 'after': {
      if (typeof expected !== 'string') return false;
      const a = instantOf(actual);
      const b = parseTimestamp(expected);
      if (a === undefined || b === undefined) return false;
      return op === 'before' ? a < b : a > b;
    }
    case 'inWindow':
      // Matched with the clause's zone in matchWindowClause.
      return false;
  }
}

interface CompiledWindows {
  zone: ZoneRule | undefined;
  windows: (Window | undefined)[];
}

/** Window clauses parsed the first time each clause object is evaluated. */
const compiled = new WeakMap<AttributeClause, CompiledWindows>();

function compileWindows(clause: AttributeClause): CompiledWindows {
  let c = compiled.get(clause);
  if (c === undefined) {
    const rule = clause.zone?.rule;
    c = {
      zone: rule === undefined ? undefined : parseZoneRule(rule),
      windows: clause.values.map((v) => (typeof v === 'string' ? parseWindow(v) : undefined)),
    };
    compiled.set(clause, c);
  }
  return c;
}

function matchWindow(c: CompiledWindows, actual: Scalar): boolean {
  if (c.zone === undefined) return false;
  const at = instantOf(actual);
  if (at === undefined) return false;
  const zone = c.zone;
  return c.windows.some((w) => w !== undefined && inWindow(w, zone, at));
}

/**
 * True when any value of the attribute matches any value of the clause. A
 * list attribute such as `groups: ["beta", "staff"]` matches if any element
 * does. A missing or null attribute never matches, negated or not: "country is
 * not US" says nothing about someone whose country we don't know. The
 * attribute is read from the clause's context kind, and a context without
 * that kind is missing the attribute the same way.
 */
export function matchAttributeClause(clause: AttributeClause, context: Context): boolean {
  const attributes = contextOfKind(context, clause.contextKind ?? DEFAULT_CONTEXT_KIND);
  if (attributes === undefined) return false;
  const actual = own(attributes, clause.attribute);
  if (actual === undefined || actual === null) return false;
  const items: Scalar[] = Array.isArray(actual) ? actual : [actual];
  let hit: boolean;
  if (clause.operator === 'inWindow') {
    const c = compileWindows(clause);
    hit = items.some((item) => matchWindow(c, item));
  } else {
    hit = items.some((item) => clause.values.some((v) => matchOne(clause.operator, item, v)));
  }
  return clause.negate === true ? !hit : hit;
}

/** Per-operator checks on clause values. Returns problems as [valueIndex | undefined, message]. */
export function clauseValueProblems(clause: AttributeClause): [number | undefined, string][] {
  const out: [number | undefined, string][] = [];
  const { operator: op, values } = clause;
  const single = () => {
    if (values.length !== 1) out.push([undefined, `"${op}" takes exactly one value`]);
  };
  switch (op) {
    case 'equals':
      single();
      break;
    case 'in':
      break;
    case 'contains':
    case 'startsWith':
    case 'endsWith':
      values.forEach((v, i) => {
        if (typeof v !== 'string' || v.length === 0) out.push([i, 'must be a non-empty string']);
      });
      break;
    case 'matches':
      values.forEach((v, i) => {
        if (typeof v !== 'string') {
          out.push([i, 'must be a pattern string']);
          return;
        }
        const problem = patternProblem(v);
        if (problem !== undefined) out.push([i, `invalid pattern: ${problem}`]);
      });
      break;
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      single();
      values.forEach((v, i) => {
        if (typeof v !== 'number') out.push([i, 'must be a number']);
      });
      break;
    case 'semverEq':
    case 'semverLt':
    case 'semverGt':
      single();
      values.forEach((v, i) => {
        if (typeof v !== 'string' || parseSemver(v) === undefined) {
          out.push([i, 'must be a semantic version such as 2.4.0']);
        }
      });
      break;
    case 'before':
    case 'after':
      single();
      values.forEach((v, i) => {
        if (typeof v !== 'string' || parseTimestamp(v) === undefined) {
          out.push([i, 'must be an RFC 3339 timestamp such as 2027-01-04T09:00:00Z']);
        }
      });
      break;
    case 'inWindow':
      values.forEach((v, i) => {
        if (typeof v !== 'string' || parseWindow(v) === undefined) {
          out.push([i, 'must be a window such as "mon-fri 09:00-17:00"']);
        }
      });
      break;
  }
  return out;
}

/**
 * The problem with a clause's zone, as [path under the clause, message]:
 * an inWindow clause needs one with a rule parseZoneRule reads, and no other
 * operator takes one.
 */
export function clauseZoneProblem(clause: AttributeClause): [string[], string] | undefined {
  if (clause.operator !== 'inWindow') {
    return clause.zone === undefined ? undefined : [['zone'], 'is only used by "inWindow"'];
  }
  if (clause.zone === undefined) return [['zone'], 'is required by "inWindow"'];
  if (parseZoneRule(clause.zone.rule) === undefined) {
    return [
      ['zone', 'rule'],
      'must be a POSIX TZ rule such as "CET-1CEST,M3.5.0,M10.5.0/3", optionally followed by ";" and offset changes',
    ];
  }
  return undefined;
}
