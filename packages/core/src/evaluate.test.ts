import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { rulesetArb, timestampArb } from '../test/arbitraries.js';
import { booleanFlag, ruleset, segment } from '../test/fixtures.js';
import { encodeBigSegment, parseBigSegment } from './bigsegment.js';
import { bucketOf } from './bucket.js';
import {
  attachMemberFile,
  evaluate,
  evaluateAll,
  explain,
  hasMemberFile,
  inSegment,
  type Evaluation,
} from './evaluate.js';
import {
  ROLLOUT_TOTAL,
  own,
  type AttributeClause,
  type Clause,
  type Context,
  type ContextAttributes,
  type Flag,
  type Ruleset,
  type Serve,
} from './model.js';
import { validateRuleset } from './validate.js';

const variantOf = (e: Evaluation) => (e.reason === 'ERROR' ? `ERROR:${e.errorCode}` : e.variant);

const beta = { id: 'beta', clauses: [{ operator: 'inSegment' as const, segments: ['beta'] }] };

describe('evaluate', () => {
  const rs = ruleset(
    [
      booleanFlag('billing', {
        fallthrough: { variant: 'on' },
        rules: [
          {
            id: 'no-de',
            clauses: [{ attribute: 'country', operator: 'equals', values: ['de'] }],
            serve: { variant: 'off' },
          },
        ],
      }),
      booleanFlag('checkout', {
        prerequisites: [{ flag: 'billing', variant: 'on' }],
        rules: [
          { ...beta, serve: { variant: 'on' } },
          {
            id: 'half-of-pro',
            clauses: [{ attribute: 'plan', operator: 'equals', values: ['pro'] }],
            serve: {
              rollout: {
                variants: [
                  { variant: 'on', weight: 50_000 },
                  { variant: 'off', weight: 50_000 },
                ],
              },
            },
          },
        ],
      }),
      booleanFlag('killed', { enabled: false, fallthrough: { variant: 'on' } }),
      booleanFlag('split', {
        fallthrough: {
          rollout: {
            variants: [
              { variant: 'on', weight: ROLLOUT_TOTAL },
              { variant: 'off', weight: 0 },
            ],
          },
        },
      }),
    ],
    [segment('beta', { included: ['alice'], excluded: ['mallory'] })],
  );

  it('serves the off variant when the kill switch is off, whatever the rules say', () => {
    expect(evaluate(rs, 'killed', { key: 'alice' })).toEqual({
      reason: 'DISABLED',
      variant: 'off',
      value: false,
    });
  });

  it('serves the first matching rule with its id', () => {
    expect(evaluate(rs, 'checkout', { key: 'alice' })).toEqual({
      reason: 'TARGETING_MATCH',
      variant: 'on',
      value: true,
      ruleId: 'beta',
    });
  });

  it('buckets inside a rule that serves a rollout', () => {
    const results = new Set(
      ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8'].map((key) =>
        variantOf(evaluate(rs, 'checkout', { key, plan: 'pro' })),
      ),
    );
    expect(results).toEqual(new Set(['on', 'off']));
  });

  it('falls through to the default rule', () => {
    expect(evaluate(rs, 'checkout', { key: 'bob' })).toEqual({
      reason: 'DEFAULT',
      variant: 'off',
      value: false,
    });
    expect(evaluate(rs, 'split', { key: 'bob' })).toEqual({
      reason: 'SPLIT',
      variant: 'on',
      value: true,
    });
  });

  it('serves the off variant when a prerequisite is not met', () => {
    expect(evaluate(rs, 'checkout', { key: 'alice', country: 'de' })).toEqual({
      reason: 'PREREQUISITE_FAILED',
      variant: 'off',
      value: false,
    });
  });

  it('treats a disabled prerequisite as unmet even if its off variant matches', () => {
    const r = ruleset([
      booleanFlag('a', { enabled: false, offVariant: 'on' }),
      booleanFlag('b', {
        prerequisites: [{ flag: 'a', variant: 'on' }],
        fallthrough: { variant: 'on' },
      }),
    ]);
    expect(evaluate(r, 'b', { key: 'x' }).reason).toBe('PREREQUISITE_FAILED');
  });

  it('treats a missing prerequisite flag as unmet', () => {
    const r = ruleset([booleanFlag('b', { prerequisites: [{ flag: 'gone', variant: 'on' }] })]);
    expect(evaluate(r, 'b', { key: 'x' }).reason).toBe('PREREQUISITE_FAILED');
  });

  it('honours segment exclusion over inclusion', () => {
    expect(variantOf(evaluate(rs, 'checkout', { key: 'mallory' }))).toBe('off');
    const s = segment('s', {
      included: ['eve'],
      excluded: ['eve'],
      rules: [{ id: 'r', clauses: [{ attribute: 'plan', operator: 'equals', values: ['pro'] }] }],
    });
    expect(inSegment(s, { key: 'eve' })).toBe(false);
    expect(inSegment(s, { key: 'zed', plan: 'pro' })).toBe(true);
    expect(inSegment(s, { key: 'zed', plan: 'free' })).toBe(false);
  });

  it('reads segment lists as keys of the segment kind, user when it names none', () => {
    const orgs = segment('orgs', {
      contextKind: 'organization',
      included: ['acme', 'shared'],
      excluded: ['blocked'],
      rules: [{ id: 'r', clauses: [{ attribute: 'plan', operator: 'equals', values: ['pro'] }] }],
    });
    const users = segment('users', { included: ['shared'] });
    const multi = (user: string | undefined, org: string) => ({
      kind: 'multi' as const,
      ...(user === undefined ? {} : { user: { key: user } }),
      organization: { key: org },
    });
    expect(inSegment(orgs, multi(undefined, 'acme'))).toBe(true);
    expect(inSegment(orgs, multi('acme', 'other'))).toBe(false);
    // A flat context is a user: its key is never read as an organization's.
    expect(inSegment(orgs, { key: 'acme' })).toBe(false);
    expect(inSegment(users, { key: 'shared' })).toBe(true);
    expect(inSegment(users, multi(undefined, 'shared'))).toBe(false);
    // Exclusion wins over the rules, whose clauses read the user by default.
    expect(
      inSegment(orgs, {
        kind: 'multi',
        user: { key: 'u', plan: 'pro' },
        organization: { key: 'blocked' },
      }),
    ).toBe(false);
    expect(inSegment(orgs, { key: 'u', plan: 'pro' })).toBe(true);
    // contextKind "user" is the same segment as none.
    expect(inSegment({ ...users, contextKind: 'user' }, { key: 'shared' })).toBe(true);
  });

  it('includes the keys of an attached membership file, after the exclude list', () => {
    const file = parseBigSegment(encodeBigSegment(['big-1', 'big-2', 'blocked', 'acme']));
    const sha = 'f'.repeat(64);
    const users = segment('users', { memberFile: sha, excluded: ['blocked'] });
    const orgs = segment('orgs', { memberFile: sha, contextKind: 'organization' });
    // Not attached yet: the file includes nobody.
    expect(hasMemberFile(users)).toBe(false);
    expect(inSegment(users, { key: 'big-1' })).toBe(false);
    attachMemberFile(users, file);
    attachMemberFile(orgs, file);
    expect(hasMemberFile(users)).toBe(true);
    expect(inSegment(users, { key: 'big-1' })).toBe(true);
    expect(inSegment(users, { key: 'big-3' })).toBe(false);
    expect(inSegment(users, { key: 'blocked' })).toBe(false);
    // The file holds keys of the segment's kind.
    expect(inSegment(orgs, { key: 'acme' })).toBe(false);
    expect(inSegment(orgs, { kind: 'multi', organization: { key: 'acme' } })).toBe(true);
    // A copy of the segment, as a patch delivers it, has no file until one is attached.
    const patched = { ...users };
    expect(hasMemberFile(patched)).toBe(false);
    expect(inSegment(patched, { key: 'big-1' })).toBe(false);

    const rs = ruleset(
      [
        booleanFlag('f', {
          rules: [
            {
              id: 'big',
              clauses: [{ operator: 'inSegment', segments: ['users'] }],
              serve: { variant: 'on' },
            },
          ],
        }),
      ],
      [users],
    );
    expect(evaluate(rs, 'f', { key: 'big-2' })).toMatchObject({ variant: 'on', ruleId: 'big' });
    expect(variantOf(evaluate(rs, 'f', { key: 'other' }))).toBe('off');
    expect(explain(rs, 'f', { key: 'big-2' }).trace).toContainEqual(
      expect.objectContaining({
        step: 'rule',
        matched: true,
        clauses: [
          expect.objectContaining({ segments: [{ key: 'users', found: true, matched: true }] }),
        ],
      }),
    );
  });

  it('supports negated segment clauses and ignores unknown segments', () => {
    const r = ruleset(
      [
        booleanFlag('f', {
          rules: [
            {
              id: 'not-beta',
              clauses: [{ operator: 'inSegment', segments: ['beta', 'ghost'], negate: true }],
              serve: { variant: 'on' },
            },
          ],
        }),
      ],
      [segment('beta', { included: ['alice'] })],
    );
    expect(variantOf(evaluate(r, 'f', { key: 'alice' }))).toBe('off');
    expect(variantOf(evaluate(r, 'f', { key: 'bob' }))).toBe('on');
  });

  it('returns errors instead of throwing', () => {
    expect(evaluate(rs, 'nope', { key: 'a' })).toMatchObject({
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND',
    });
    for (const bad of [null, 'alice', [], {}, { key: '' }, { key: 7 }]) {
      expect(evaluate(rs, 'checkout', bad)).toMatchObject({ errorCode: 'INVALID_CONTEXT' });
    }
    const broken = ruleset([booleanFlag('f', { offVariant: 'gone', enabled: false })]);
    expect(evaluate(broken, 'f', { key: 'a' })).toMatchObject({ errorCode: 'MALFORMED_FLAG' });
  });

  it('detects prerequisite cycles in a ruleset that skipped validation', () => {
    const cyclic = ruleset([
      booleanFlag('a', { prerequisites: [{ flag: 'b', variant: 'on' }] }),
      booleanFlag('b', { prerequisites: [{ flag: 'a', variant: 'on' }] }),
    ]);
    expect(evaluate(cyclic, 'a', { key: 'x' })).toMatchObject({
      reason: 'ERROR',
      errorCode: 'PREREQUISITE_CYCLE',
    });
  });

  it('stops prerequisite chains deeper than the limit', () => {
    const chain = Array.from({ length: 12 }, (_, i) =>
      booleanFlag(`f${i}`, {
        fallthrough: { variant: 'on' },
        prerequisites: i === 11 ? [] : [{ flag: `f${i + 1}`, variant: 'on' }],
      }),
    );
    expect(evaluate(ruleset(chain), 'f0', { key: 'x' })).toMatchObject({
      errorCode: 'PREREQUISITE_CYCLE',
    });
    expect(variantOf(evaluate(ruleset(chain), 'f3', { key: 'x' }))).toBe('on');
  });
});

describe('evaluateAll', () => {
  it('evaluates only the flags the filter lets through', () => {
    const rs = ruleset([booleanFlag('a', { clientSide: true }), booleanFlag('b')]);
    expect(Object.keys(evaluateAll(rs, { key: 'x' }, (f) => f.clientSide))).toEqual(['a']);
    expect(Object.keys(evaluateAll(rs, { key: 'x' }))).toEqual(['a', 'b']);
  });
});

describe('prerequisite validation', () => {
  it('rejects two- and three-flag cycles with the cycle spelled out', () => {
    const two = ruleset([
      booleanFlag('a', { prerequisites: [{ flag: 'b', variant: 'on' }] }),
      booleanFlag('b', { prerequisites: [{ flag: 'a', variant: 'on' }] }),
    ]);
    const three = ruleset([
      booleanFlag('a', { prerequisites: [{ flag: 'b', variant: 'on' }] }),
      booleanFlag('b', { prerequisites: [{ flag: 'c', variant: 'on' }] }),
      booleanFlag('c', { prerequisites: [{ flag: 'a', variant: 'on' }] }),
    ]);
    const messages = (r: Ruleset) => {
      const v = validateRuleset(r);
      return v.ok ? [] : v.issues.map((i) => `${i.path}: ${i.message}`);
    };
    expect(messages(two)).toEqual([
      'flags.b.prerequisites: prerequisites form a cycle: a -> b -> a',
    ]);
    expect(messages(three)).toEqual([
      'flags.c.prerequisites: prerequisites form a cycle: a -> b -> c -> a',
    ]);
  });

  it('rejects chains longer than the depth limit and accepts diamonds', () => {
    const chain = (n: number) =>
      ruleset(
        Array.from({ length: n }, (_, i) =>
          booleanFlag(`f${i}`, {
            prerequisites: i === n - 1 ? [] : [{ flag: `f${i + 1}`, variant: 'on' }],
          }),
        ),
      );
    expect(validateRuleset(chain(10)).ok).toBe(true);
    const deep = validateRuleset(chain(11));
    expect(deep.ok ? [] : deep.issues).toEqual([
      { path: 'flags.f0.prerequisites', message: 'prerequisite chain is longer than 10 flags' },
    ]);
    const diamond = ruleset([
      booleanFlag('top', {
        prerequisites: [
          { flag: 'left', variant: 'on' },
          { flag: 'right', variant: 'on' },
        ],
      }),
      booleanFlag('left', { prerequisites: [{ flag: 'bottom', variant: 'on' }] }),
      booleanFlag('right', { prerequisites: [{ flag: 'bottom', variant: 'on' }] }),
      booleanFlag('bottom'),
    ]);
    expect(validateRuleset(diamond).ok).toBe(true);
  });
});

/**
 * A second, plain implementation of the evaluation semantics for the subset
 * the generators produce (x.y.z versions, simple patterns). It shares only the
 * bucketing function, which has its own tests.
 */
function reference(rs: Ruleset, key: string, ctx: Context): string {
  const flag = own(rs.flags, key);
  if (flag === undefined) throw new Error('generator produced a dangling key');
  if (!flag.enabled) return flag.offVariant;
  for (const p of flag.prerequisites) {
    const target = own(rs.flags, p.flag);
    if (target === undefined || !target.enabled || reference(rs, p.flag, ctx) !== p.variant) {
      return flag.offVariant;
    }
  }
  const serve = (s: Serve): string => {
    if ('variant' in s) return s.variant;
    const who = referenceKind(ctx, s.rollout.contextKind);
    const b = who === undefined ? ROLLOUT_TOTAL - 1 : bucketOf(flag.salt, who.key);
    let acc = 0;
    for (const v of s.rollout.variants) {
      acc += v.weight;
      if (b < acc) return v.variant;
    }
    return s.rollout.variants[s.rollout.variants.length - 1]?.variant ?? '';
  };
  for (const rule of flag.rules) {
    if (rule.clauses.every((c) => referenceClause(rs, c, ctx))) return serve(rule.serve);
  }
  return serve(flag.fallthrough);
}

function referenceClause(rs: Ruleset, c: Clause, ctx: Context): boolean {
  if (c.operator === 'inSegment') {
    const hit = c.segments.some((k) => {
      const s = own(rs.segments, k);
      if (s === undefined) return false;
      const key = referenceKind(ctx, s.contextKind)?.key;
      if (key !== undefined && s.excluded.includes(key)) return false;
      if (key !== undefined && s.included.includes(key)) return true;
      if (key !== undefined && s.memberFile !== undefined && heldFiles.get(s)?.includes(key)) {
        return true;
      }
      return s.rules.some((r) => r.clauses.every((cl) => referenceClause(rs, cl, ctx)));
    });
    return c.negate === true ? !hit : hit;
  }
  return referenceAttribute(c, ctx);
}

/** The attributes of one kind: a flat context is the user; a multi-kind one lists its kinds. */
function referenceKind(ctx: Context, kind = 'user'): ContextAttributes | undefined {
  if ('key' in ctx && typeof ctx.key === 'string') {
    return kind === 'user' ? (ctx as ContextAttributes) : undefined;
  }
  const found = (ctx as Record<string, unknown>)[kind];
  return typeof found === 'object' && found !== null ? (found as ContextAttributes) : undefined;
}

function referenceAttribute(c: AttributeClause, ctx: Context): boolean {
  const who = referenceKind(ctx, c.contextKind);
  if (who === undefined) return false;
  const raw = own(who, c.attribute);
  if (raw === undefined || raw === null) return false;
  const values = Array.isArray(raw) ? raw : [raw];
  const instant = (x: unknown) =>
    typeof x === 'number' ? x : typeof x === 'string' ? Date.parse(x) : NaN;
  const version = (s: string) => s.split('.').map(Number);
  const cmpVersion = (a: string, b: string) => {
    const [x, y] = [version(a), version(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  };
  const one = (a: unknown, e: unknown): boolean => {
    const s = typeof a === 'string' && typeof e === 'string';
    const n = typeof a === 'number' && typeof e === 'number';
    switch (c.operator) {
      case 'equals':
      case 'in':
        return a === e;
      case 'contains':
        return s && a.indexOf(e) >= 0;
      case 'startsWith':
        return s && a.slice(0, e.length) === e;
      case 'endsWith':
        return s && a.slice(-e.length) === e;
      case 'matches':
        return s && new RegExp(e, 'u').test(a);
      case 'lt':
        return n && a < e;
      case 'lte':
        return n && a <= e;
      case 'gt':
        return n && a > e;
      case 'gte':
        return n && a >= e;
      case 'semverEq':
        return s && /^\d+\.\d+\.\d+$/.test(a) && cmpVersion(a, e) === 0;
      case 'semverLt':
        return s && /^\d+\.\d+\.\d+$/.test(a) && cmpVersion(a, e) < 0;
      case 'semverGt':
        return s && /^\d+\.\d+\.\d+$/.test(a) && cmpVersion(a, e) > 0;
      // The arbitraries only write timestamps Date.parse reads the same way.
      case 'before':
        return typeof e === 'string' && instant(a) < Date.parse(e);
      case 'after':
        return typeof e === 'string' && instant(a) > Date.parse(e);
      case 'inWindow':
        return (
          typeof e === 'string' &&
          c.zone !== undefined &&
          referenceWindow(e, c.zone.name, instant(a))
        );
    }
  };
  const hit = values.some((a) => c.values.some((e) => one(a, e)));
  return c.negate === true ? !hit : hit;
}

/** Window membership from Intl's local weekday and time in the named zone. */
function referenceWindow(text: string, zone: string, millis: number): boolean {
  if (Number.isNaN(millis)) return false;
  const names = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const [days = '', times = ''] = text.split(' ');
  const listed = new Set<number>();
  for (const item of days.split(',')) {
    const [from = '', to = from] = item.split('-');
    for (let d = names.indexOf(from); ; d = (d + 1) % 7) {
      listed.add(d);
      if (d === names.indexOf(to)) break;
    }
  }
  const [start = 0, end = 0] = times
    .split('-')
    .map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(millis);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = names.indexOf(get('weekday').toLowerCase());
  const minute = Number(get('hour')) * 60 + Number(get('minute'));
  if (start < end) return listed.has(day) && minute >= start && minute < end;
  return (listed.has(day) && minute >= start) || (listed.has((day + 6) % 7) && minute < end);
}

const flatContextArb: fc.Arbitrary<ContextAttributes> = fc.record(
  {
    key: fc.constantFrom('alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'zed'),
    country: fc.constantFrom('us', 'de', 'jp', 'xx'),
    plan: fc.constantFrom('free', 'pro', 'acme'),
    age: fc.integer({ min: -1, max: 101 }),
    version: fc.tuple(fc.nat(3), fc.nat(3), fc.nat(3)).map(([a, b, c]) => `${a}.${b}.${c}`),
    email: fc.constantFrom('alice@acme.com', 'zed@example.org', 'test@acme.com'),
    groups: fc.uniqueArray(fc.constantFrom('beta', 'staff', 'acme'), { maxLength: 3 }),
    signedUp: fc.oneof(
      timestampArb,
      fc.integer({ min: Date.UTC(2026, 11, 28), max: Date.UTC(2027, 0, 5) }),
    ),
  },
  { requiredKeys: ['key'] },
);

/** Flat contexts, and multi-kind ones with a user, an organization or both. */
const contextArb: fc.Arbitrary<Context> = fc.oneof(
  flatContextArb,
  fc
    .tuple(fc.option(flatContextArb, { nil: undefined }), flatContextArb)
    .map(([user, organization]) =>
      user === undefined
        ? { kind: 'multi' as const, organization }
        : { kind: 'multi' as const, user, organization },
    ),
);

/** The member keys of the file attached to each segment, for the reference model. */
const heldFiles = new WeakMap<object, string[]>();

/** Generated segments name one of two files; only the first is held. */
const FILE_KEYS: Record<string, string[]> = { ['a'.repeat(64)]: ['bob', 'erin', 'zed'] };

describe('evaluate against the reference model', () => {
  it('agrees on every flag of random valid rulesets', () => {
    fc.assert(
      fc.property(rulesetArb, fc.array(contextArb, { minLength: 1, maxLength: 5 }), (rs, ctxs) => {
        for (const s of Object.values(rs.segments)) {
          const keys = s.memberFile === undefined ? undefined : FILE_KEYS[s.memberFile];
          if (keys === undefined) continue;
          attachMemberFile(s, parseBigSegment(encodeBigSegment(keys)));
          heldFiles.set(s, keys);
        }
        for (const ctx of ctxs) {
          for (const key of Object.keys(rs.flags)) {
            const got = evaluate(rs, key, ctx);
            expect(got.reason).not.toBe('ERROR');
            expect(variantOf(got)).toBe(reference(rs, key, ctx));
          }
        }
      }),
      { numRuns: 1000 },
    );
  }, 30_000);

  it('serves the off variant to everyone when the kill switch is off', () => {
    fc.assert(
      fc.property(rulesetArb, contextArb, (rs, ctx) => {
        for (const flag of Object.values<Flag>(rs.flags)) {
          const off = { ...rs, flags: { ...rs.flags, [flag.key]: { ...flag, enabled: false } } };
          expect(evaluate(off, flag.key, ctx)).toMatchObject({
            reason: 'DISABLED',
            variant: flag.offVariant,
          });
        }
      }),
    );
  });
});
