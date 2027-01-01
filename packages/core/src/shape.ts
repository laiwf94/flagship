// A zod-free twin of the ruleset schemas in model.ts, for SDKs that bundle
// the evaluator without zod (see evaluator.ts). parseRuleset, parseFlag and
// parseSegment accept exactly the JSON that validateRuleset, validateFlag and
// validateSegment accept; shape.test.ts checks that on generated and mutated
// rulesets. The messages are shorter than zod's. Only JSON input is in scope:
// the SDKs call these on what JSON.parse returned. On success the value is
// the input itself, not a copy (zod's copies also drop "__proto__" fields
// inside variant values; these keep them, as JSON.parse made them).

import { ATTRIBUTE_OPERATORS, FLAG_TYPES, LIMITS, ROLLOUT_TOTAL, isKey, own } from './limits.js';
import { isContextKind } from './context.js';
import type { Flag, Ruleset, Segment } from './model.js';
import {
  flagIssues,
  formatPath,
  rulesetIssues,
  segmentIssues,
  settle,
  type ValidationIssue,
  type ValidationResult,
} from './semantics.js';

type Path = (string | number)[];

class Shape {
  readonly issues: ValidationIssue[] = [];

  add(path: Path, message: string): false {
    this.issues.push({ path: formatPath(path), message });
    return false;
  }

  /** A plain object with only the listed fields, and every required one present. */
  object(
    v: unknown,
    path: Path,
    required: readonly string[],
    optional: readonly string[] = [],
  ): v is Record<string, unknown> {
    if (!isRecord(v)) return this.add(path, 'must be an object');
    let ok = true;
    for (const k of Object.keys(v)) {
      if (!required.includes(k) && !optional.includes(k)) {
        ok = this.add(path, `unknown field "${k}"`);
      }
    }
    for (const k of required) {
      if (!Object.hasOwn(v, k)) ok = this.add([...path, k], 'is required');
    }
    return ok;
  }

  string(v: unknown, path: Path, max: number, min = 0): v is string {
    if (typeof v !== 'string') return this.add(path, 'must be a string');
    if (v.length < min) return this.add(path, `must be at least ${min} characters`);
    if (v.length > max) return this.add(path, `must be at most ${max} characters`);
    return true;
  }

  key(v: unknown, path: Path, max: number = LIMITS.keyLength): v is string {
    if (!isKey(v) || v.length > max) return this.add(path, 'must be a key');
    return true;
  }

  attribute(v: unknown, path: Path): boolean {
    if (
      typeof v !== 'string' ||
      v.length < 1 ||
      v.length > LIMITS.attributeNameLength ||
      !ATTRIBUTE_NAME.test(v)
    ) {
      return this.add(path, 'must be a plain attribute name');
    }
    return true;
  }

  int(v: unknown, path: Path, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
    if (!Number.isSafeInteger(v)) return this.add(path, 'must be an integer');
    if ((v as number) < min || (v as number) > max) {
      return this.add(path, `must be between ${min} and ${max}`);
    }
    return true;
  }

  boolean(v: unknown, path: Path): v is boolean {
    return typeof v === 'boolean' || this.add(path, 'must be true or false');
  }

  /** An array of `min` to `max` items, each checked by `item`. */
  array(
    v: unknown,
    path: Path,
    min: number,
    max: number,
    item: (x: unknown, path: Path) => boolean,
  ): v is unknown[] {
    if (!Array.isArray(v)) return this.add(path, 'must be an array');
    if (v.length < min) return this.add(path, `must have at least ${min} items`);
    if (v.length > max) return this.add(path, `must have at most ${max} items`);
    let ok = true;
    v.forEach((x, i) => {
      if (!item(x, [...path, i])) ok = false;
    });
    return ok;
  }

  optional(v: Record<string, unknown>, field: string, check: () => boolean): boolean {
    return !Object.hasOwn(v, field) || check();
  }

  // Each check below runs every field's test, so all the problems are reported.

  serve(v: unknown, path: Path): boolean {
    if (isRecord(v) && Object.hasOwn(v, 'rollout')) {
      if (!this.object(v, path, ['rollout'])) return false;
      return this.rollout(v.rollout, [...path, 'rollout']);
    }
    if (!this.object(v, path, ['variant'])) return false;
    return this.key(v.variant, [...path, 'variant']);
  }

  rollout(v: unknown, path: Path): boolean {
    if (!this.object(v, path, ['variants'], ['contextKind', 'bucketBy'])) return false;
    const contextKind = this.optional(v, 'contextKind', () =>
      this.contextKind(v.contextKind, [...path, 'contextKind']),
    );
    const bucketBy = this.optional(v, 'bucketBy', () =>
      this.attribute(v.bucketBy, [...path, 'bucketBy']),
    );
    const variants = this.array(
      v.variants,
      [...path, 'variants'],
      1,
      LIMITS.variantsPerFlag,
      (w, p) =>
        this.object(w, p, ['variant', 'weight']) &&
        all(
          this.key(w.variant, [...p, 'variant']),
          this.int(w.weight, [...p, 'weight'], 0, ROLLOUT_TOTAL),
        ),
    );
    if (!contextKind || !bucketBy || !variants) return false;
    const sum = (v.variants as { weight: number }[]).reduce((s, w) => s + w.weight, 0);
    if (sum !== ROLLOUT_TOTAL) {
      return this.add([...path, 'variants'], `weights must add up to ${ROLLOUT_TOTAL} (100%)`);
    }
    return true;
  }

  contextKind(v: unknown, path: Path): boolean {
    return isContextKind(v) || this.add(path, 'must be a context kind');
  }

  attributeClause(v: unknown, path: Path): boolean {
    const optional = ['contextKind', 'negate', 'zone'];
    if (!this.object(v, path, ['attribute', 'operator', 'values'], optional)) return false;
    return all(
      this.optional(v, 'contextKind', () =>
        this.contextKind(v.contextKind, [...path, 'contextKind']),
      ),
      this.attribute(v.attribute, [...path, 'attribute']),
      (ATTRIBUTE_OPERATORS as readonly unknown[]).includes(v.operator) ||
        this.add([...path, 'operator'], 'is not a known operator'),
      this.array(v.values, [...path, 'values'], 1, LIMITS.valuesPerClause, (x, p) =>
        typeof x === 'string'
          ? this.string(x, p, LIMITS.clauseValueLength)
          : (typeof x === 'number' && Number.isFinite(x)) ||
            typeof x === 'boolean' ||
            this.add(p, 'must be a string, number or boolean'),
      ),
      this.optional(v, 'negate', () => this.boolean(v.negate, [...path, 'negate'])),
      this.optional(v, 'zone', () => {
        const p = [...path, 'zone'];
        if (!this.object(v.zone, p, ['name', 'rule'])) return false;
        return all(
          this.string(v.zone.name, [...p, 'name'], LIMITS.zoneNameLength, 1),
          this.string(v.zone.rule, [...p, 'rule'], LIMITS.zoneRuleLength, 1),
        );
      }),
    );
  }

  clause(v: unknown, path: Path): boolean {
    if (!isRecord(v) || v.operator !== 'inSegment') return this.attributeClause(v, path);
    if (!this.object(v, path, ['operator', 'segments'], ['negate'])) return false;
    return all(
      this.array(v.segments, [...path, 'segments'], 1, LIMITS.segmentsPerClause, (x, p) =>
        this.key(x, p),
      ),
      this.optional(v, 'negate', () => this.boolean(v.negate, [...path, 'negate'])),
    );
  }

  rule(v: unknown, path: Path): boolean {
    if (!this.object(v, path, ['id', 'clauses', 'serve'], ['description'])) return false;
    return all(
      this.key(v.id, [...path, 'id'], 64),
      this.optional(v, 'description', () =>
        this.string(v.description, [...path, 'description'], LIMITS.descriptionLength),
      ),
      this.array(v.clauses, [...path, 'clauses'], 1, LIMITS.clausesPerRule, (c, p) =>
        this.clause(c, p),
      ),
      this.serve(v.serve, [...path, 'serve']),
    );
  }

  flag(v: unknown, path: Path): v is Flag {
    const fields = [
      'key',
      'type',
      'variants',
      'enabled',
      'offVariant',
      'prerequisites',
      'rules',
      'fallthrough',
      'salt',
      'clientSide',
      'version',
    ];
    if (!this.object(v, path, fields)) return false;
    return all(
      this.key(v.key, [...path, 'key']),
      (FLAG_TYPES as readonly unknown[]).includes(v.type) ||
        this.add([...path, 'type'], 'must be boolean, string, number or json'),
      this.array(v.variants, [...path, 'variants'], 2, LIMITS.variantsPerFlag, (x, p) =>
        this.variant(x, p),
      ),
      this.boolean(v.enabled, [...path, 'enabled']),
      this.key(v.offVariant, [...path, 'offVariant']),
      this.array(
        v.prerequisites,
        [...path, 'prerequisites'],
        0,
        LIMITS.prerequisitesPerFlag,
        (x, p) =>
          this.object(x, p, ['flag', 'variant']) &&
          all(this.key(x.flag, [...p, 'flag']), this.key(x.variant, [...p, 'variant'])),
      ),
      this.array(v.rules, [...path, 'rules'], 0, LIMITS.rulesPerFlag, (x, p) => this.rule(x, p)),
      this.serve(v.fallthrough, [...path, 'fallthrough']),
      this.string(v.salt, [...path, 'salt'], LIMITS.keyLength, 1),
      this.boolean(v.clientSide, [...path, 'clientSide']),
      this.int(v.version, [...path, 'version'], 0),
    );
  }

  variant(v: unknown, path: Path): boolean {
    if (!this.object(v, path, ['key', 'value'], ['name'])) return false;
    return all(
      this.key(v.key, [...path, 'key']),
      isJsonValue(v.value) || this.add([...path, 'value'], 'must be a JSON value'),
      this.optional(v, 'name', () => this.string(v.name, [...path, 'name'], 100)),
    );
  }

  segment(v: unknown, path: Path): v is Segment {
    const fields = ['key', 'included', 'excluded', 'rules', 'version'];
    if (!this.object(v, path, fields, ['contextKind', 'memberFile'])) return false;
    const member = (x: unknown, p: Path) => this.string(x, p, LIMITS.segmentMemberLength, 1);
    return all(
      this.key(v.key, [...path, 'key']),
      this.optional(v, 'contextKind', () =>
        this.contextKind(v.contextKind, [...path, 'contextKind']),
      ),
      this.array(v.included, [...path, 'included'], 0, LIMITS.segmentMembers, member),
      this.array(v.excluded, [...path, 'excluded'], 0, LIMITS.segmentMembers, member),
      this.array(v.rules, [...path, 'rules'], 0, LIMITS.segmentRules, (x, p) => {
        if (!this.object(x, p, ['id', 'clauses'])) return false;
        return all(
          this.key(x.id, [...p, 'id'], 64),
          this.array(x.clauses, [...p, 'clauses'], 1, LIMITS.clausesPerRule, (c, q) =>
            this.attributeClause(c, q),
          ),
        );
      }),
      this.optional(v, 'memberFile', () => this.hex64(v.memberFile, [...path, 'memberFile'])),
      this.int(v.version, [...path, 'version'], 0),
    );
  }

  /** A SHA-256 as 64 lowercase hex digits. */
  hex64(v: unknown, path: Path): boolean {
    return (
      (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)) ||
      this.add(path, 'must be 64 lowercase hex digits')
    );
  }

  ruleset(v: unknown): v is Ruleset {
    if (!this.object(v, [], ['environment', 'version', 'flags', 'segments'], ['checksum'])) {
      return false;
    }
    const entries = (
      field: 'flags' | 'segments',
      check: (x: unknown, p: Path) => boolean,
    ): boolean => {
      const map = v[field];
      if (!isRecord(map)) return this.add([field], 'must be an object');
      let ok = true;
      for (const k of Object.keys(map)) {
        // zod's records skip a "__proto__" entry; parseRuleset leaves it out the same way.
        if (k === '__proto__') continue;
        if (!isKey(k)) ok = this.add([field, k], 'is not a valid key');
        if (!check(own(map, k), [field, k])) ok = false;
      }
      return ok;
    };
    return all(
      this.key(v.environment, ['environment']),
      this.int(v.version, ['version'], 0),
      entries('flags', (x, p) => this.flag(x, p)),
      entries('segments', (x, p) => this.segment(x, p)),
      this.optional(v, 'checksum', () => this.hex64(v.checksum, ['checksum'])),
    );
  }
}

const ATTRIBUTE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Every argument has already been evaluated, so each check reports its own problems. */
function all(...results: boolean[]): boolean {
  return results.every(Boolean);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isJsonValue(v: unknown): boolean {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isJsonValue);
  return isRecord(v) && Object.values(v).every(isJsonValue);
}

/** The ruleset itself, or a copy without the "__proto__" entries zod would also drop. */
function withoutProtoEntries(r: Ruleset): Ruleset {
  const strip = <T>(map: Record<string, T>): Record<string, T> => {
    if (!Object.hasOwn(map, '__proto__')) return map;
    const copy: Record<string, T> = {};
    for (const k of Object.keys(map)) if (k !== '__proto__') copy[k] = map[k] as T;
    return copy;
  };
  const flags = strip(r.flags);
  const segments = strip(r.segments);
  return flags === r.flags && segments === r.segments ? r : { ...r, flags, segments };
}

/** validateRuleset without zod: the same answer on any JSON input. */
export function parseRuleset(input: unknown): ValidationResult<Ruleset> {
  const shape = new Shape();
  if (!shape.ruleset(input)) return { ok: false, issues: shape.issues };
  const ruleset = withoutProtoEntries(input);
  return settle(ruleset, rulesetIssues(ruleset));
}

/** validateFlag without zod: the same answer on any JSON input. */
export function parseFlag(input: unknown): ValidationResult<Flag> {
  const shape = new Shape();
  if (!shape.flag(input, [])) return { ok: false, issues: shape.issues };
  return settle(input, flagIssues(input));
}

/** validateSegment without zod: the same answer on any JSON input. */
export function parseSegment(input: unknown): ValidationResult<Segment> {
  const shape = new Shape();
  if (!shape.segment(input, [])) return { ok: false, issues: shape.issues };
  return settle(input, segmentIssues(input));
}
