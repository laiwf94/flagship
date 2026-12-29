import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { anyContextArb } from '../test/arbitraries.js';
import { booleanFlag, ruleset } from '../test/fixtures.js';
import { bucketFor, bucketOf, bucketValue, MISSING_KIND_BUCKET } from './bucket.js';
import {
  canonicalContextKey,
  contextKinds,
  contextOfKind,
  isContextKind,
  isEvaluableContext,
  isMultiContext,
  type Context,
} from './context.js';
import { evaluate, explain } from './evaluate.js';
import { contextSchema, ROLLOUT_TOTAL, type Rollout } from './model.js';
import { stepServe, sameServe } from './plan.js';
import { parseRuleset, parseSegment } from './shape.js';
import { validateRuleset, validateSegment } from './validate.js';

const multi = (kinds: Record<string, unknown>): unknown => ({ kind: 'multi', ...kinds });

describe('isContextKind', () => {
  it('takes lower-case names that start with a letter', () => {
    for (const k of ['user', 'organization', 'device', 'a', 'org_2', 'team-a', 'x'.repeat(64)]) {
      expect(isContextKind(k), k).toBe(true);
    }
  });

  it('refuses reserved, empty, long, upper-case and non-string names', () => {
    for (const k of [
      'kind',
      'key',
      'multi',
      '',
      'x'.repeat(65),
      'Org',
      '1org',
      '_org',
      'a.b',
      'é',
      7,
    ]) {
      expect(isContextKind(k), String(k)).toBe(false);
    }
  });
});

describe('isMultiContext and isEvaluableContext', () => {
  it('read a context as multi-kind only with kind "multi" and no key', () => {
    expect(isMultiContext(multi({ user: { key: 'u1' } }))).toBe(true);
    expect(isMultiContext({ kind: 'multi', key: 'u1' })).toBe(false);
    expect(isMultiContext({ kind: 'premium', key: 'u1' })).toBe(false);
    expect(isMultiContext({ key: 'u1' })).toBe(false);
    expect(isMultiContext(null)).toBe(false);
    expect(isMultiContext([])).toBe(false);
  });

  it('accept flat contexts with a key and multi-kind contexts whose every kind has one', () => {
    expect(isEvaluableContext({ key: 'u1' })).toBe(true);
    expect(isEvaluableContext({ key: 'u1', kind: 'multi' })).toBe(true);
    expect(isEvaluableContext(multi({ organization: { key: 'acme' } }))).toBe(true);
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, { key: 'x' }]));
    expect(isEvaluableContext(multi(ten))).toBe(true);
  });

  it('refuse everything else', () => {
    const eleven = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`k${i}`, { key: 'x' }]),
    );
    for (const c of [
      null,
      'u1',
      [],
      {},
      { key: '' },
      { key: 5 },
      multi({}),
      multi({ user: { key: '' } }),
      multi({ user: {} }),
      multi({ user: 'u1' }),
      multi({ user: ['u1'] }),
      multi({ user: null }),
      multi({ User: { key: 'u1' } }),
      multi({ user: { key: 'u1' }, 'org.a': { key: 'a' } }),
      multi(eleven),
      JSON.parse('{"kind":"multi","__proto__":{"key":"a"}}') as unknown,
    ]) {
      expect(isEvaluableContext(c), JSON.stringify(c)).toBe(false);
    }
  });
});

describe('contextOfKind and contextKinds', () => {
  const both = multi({
    user: { key: 'u1', role: 'admin' },
    organization: { key: 'acme' },
  }) as Context;

  it('give a flat context as the user and nothing else', () => {
    const flat: Context = { key: 'u1', kind: 'organization' };
    expect(contextOfKind(flat, 'user')).toBe(flat);
    expect(contextOfKind(flat, 'organization')).toBeUndefined();
    expect(contextKinds(flat)).toEqual(['user']);
  });

  it('give each kind of a multi-kind context', () => {
    expect(contextOfKind(both, 'user')).toEqual({ key: 'u1', role: 'admin' });
    expect(contextOfKind(both, 'organization')).toEqual({ key: 'acme' });
    expect(contextOfKind(both, 'device')).toBeUndefined();
    expect(contextOfKind(both, 'kind')).toBeUndefined();
    expect(contextOfKind(both, 'constructor')).toBeUndefined();
    expect(contextKinds(both)).toEqual(['user', 'organization']);
  });
});

describe('canonicalContextKey', () => {
  it('keeps the user key of flat contexts and of a multi-kind context with only a user', () => {
    expect(canonicalContextKey({ key: 'u1' })).toBe('u1');
    expect(canonicalContextKey({ key: 'a:b', kind: 'multi' })).toBe('a:b');
    expect(canonicalContextKey(multi({ user: { key: 'u1' } }))).toBe('u1');
  });

  it('writes other contexts as sorted kind:key pairs with ":" and "%" escaped', () => {
    expect(canonicalContextKey(multi({ user: { key: 'u1' }, organization: { key: 'acme' } }))).toBe(
      'organization:acme:user:u1',
    );
    expect(canonicalContextKey(multi({ organization: { key: 'acme' }, user: { key: 'u1' } }))).toBe(
      'organization:acme:user:u1',
    );
    expect(canonicalContextKey(multi({ organization: { key: 'acme' } }))).toBe('organization:acme');
    expect(canonicalContextKey(multi({ device: { key: 'a:b%3A' }, user: { key: 'u:1' } }))).toBe(
      'device:a%3Ab%253A:user:u%3A1',
    );
  });

  it('is undefined for a context evaluation refuses', () => {
    expect(canonicalContextKey(multi({}))).toBeUndefined();
    expect(canonicalContextKey({ key: '' })).toBeUndefined();
    expect(canonicalContextKey(undefined)).toBeUndefined();
  });

  it('never gives two different contexts the same key (property)', () => {
    const keyArb = fc.string({
      minLength: 1,
      maxLength: 6,
      unit: fc.constantFrom('a', ':', '%', '3', 'A'),
    });
    const kindsArb = fc.dictionary(
      fc.constantFrom('user', 'organization', 'device'),
      keyArb.map((key) => ({ key })),
      { minKeys: 1 },
    );
    fc.assert(
      fc.property(kindsArb, kindsArb, (a, b) => {
        const same =
          JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
        expect(canonicalContextKey(multi(a)) === canonicalContextKey(multi(b))).toBe(same);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('bucketing by kind', () => {
  const byOrg: Pick<Rollout, 'bucketBy' | 'contextKind'> = { contextKind: 'organization' };
  const both = multi({
    user: { key: 'u1', region: 'us' },
    organization: { key: 'acme', region: 'eu' },
  }) as Context;

  it('hashes the key or the bucketBy attribute of the rollout kind', () => {
    expect(bucketValue(both, undefined)).toBe('u1');
    expect(bucketValue(both, undefined, 'organization')).toBe('acme');
    expect(bucketValue(both, 'region', 'organization')).toBe('eu');
    expect(bucketValue(both, 'region')).toBe('us');
    expect(bucketValue(both, 'missing', 'organization')).toBe('acme');
    expect(bucketFor('f', both, byOrg)).toBe(bucketOf('f', 'acme'));
  });

  it('puts a context without the rollout kind in the last bucket', () => {
    expect(bucketValue({ key: 'acme' }, undefined, 'organization')).toBeUndefined();
    expect(bucketFor('f', { key: 'acme' }, byOrg)).toBe(MISSING_KIND_BUCKET);
    expect(MISSING_KIND_BUCKET).toBe(ROLLOUT_TOTAL - 1);
  });
});

describe('rulesets that name kinds', () => {
  const flag = {
    ...booleanFlag('by-org'),
    rules: [
      {
        id: 'big',
        clauses: [
          {
            contextKind: 'organization',
            attribute: 'seats',
            operator: 'gte' as const,
            values: [100],
          },
        ],
        serve: { variant: 'on' },
      },
    ],
    fallthrough: {
      rollout: {
        contextKind: 'organization',
        bucketBy: 'region',
        variants: [
          { variant: 'on', weight: 30_000 },
          { variant: 'off', weight: 70_000 },
        ],
      },
    },
  };
  const rs = ruleset([flag]);

  it('validate with zod and without it', () => {
    expect(validateRuleset(rs).ok).toBe(true);
    expect(parseRuleset(JSON.parse(JSON.stringify(rs))).ok).toBe(true);
  });

  it('refuse a bad kind on a clause and a rollout', () => {
    const bad = JSON.parse(JSON.stringify(rs).replaceAll('"organization"', '"multi"')) as unknown;
    const zod = validateRuleset(bad);
    const shape = parseRuleset(bad);
    expect(zod.ok).toBe(false);
    expect(shape.ok).toBe(false);
    if (!zod.ok && !shape.ok) {
      const paths = [
        'flags.by-org.rules[0].clauses[0].contextKind',
        'flags.by-org.fallthrough.rollout.contextKind',
      ];
      expect(zod.issues.map((i) => i.path)).toEqual(expect.arrayContaining(paths));
      expect(shape.issues.map((i) => i.path)).toEqual(expect.arrayContaining(paths));
    }
    const upper = JSON.parse(JSON.stringify(rs).replaceAll('"organization"', '"Org"')) as unknown;
    expect(validateRuleset(upper)).toMatchObject({
      ok: false,
      issues: [
        {
          path: 'flags.by-org.rules[0].clauses[0].contextKind',
          message: 'must be a context kind such as "organization"',
        },
        {
          path: 'flags.by-org.fallthrough.rollout.contextKind',
          message: 'must be a context kind such as "organization"',
        },
      ],
    });
    // A segment names the kind its lists hold, and is held to the same names.
    const segment = {
      key: 's',
      contextKind: 'organization',
      included: ['acme'],
      excluded: [],
      rules: [],
      version: 1,
    };
    expect(validateSegment(segment).ok).toBe(true);
    expect(parseSegment(segment).ok).toBe(true);
    for (const kind of ['multi', 'Org', '', 7]) {
      for (const result of [validateSegment, parseSegment].map((check) =>
        check({ ...segment, contextKind: kind }),
      )) {
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.issues.length).toBeGreaterThan(0);
          expect(result.issues.every((issue) => issue.path === 'contextKind')).toBe(true);
        }
      }
    }
  });

  it('explain the clause and the bucket by kind', () => {
    const ctx = multi({
      user: { key: 'u1' },
      organization: { key: 'acme', seats: 5, region: 'eu' },
    });
    const { evaluation, trace } = explain(rs, 'by-org', ctx);
    expect(evaluation).toEqual(evaluate(rs, 'by-org', ctx));
    expect(trace.at(-2)).toMatchObject({ step: 'rule', matched: false });
    expect(trace.at(-1)).toEqual({
      step: 'fallthrough',
      bucket: {
        contextKind: 'organization',
        bucketBy: 'region',
        value: 'eu',
        bucket: bucketOf('by-org', 'eu'),
      },
    });
    const none = explain(rs, 'by-org', { key: 'u1' });
    expect(none.evaluation).toMatchObject({ reason: 'SPLIT', variant: 'off' });
    expect(none.trace.at(-1)).toEqual({
      step: 'fallthrough',
      bucket: {
        contextKind: 'organization',
        bucketBy: 'region',
        value: '',
        bucket: ROLLOUT_TOTAL - 1,
      },
    });
  });

  it('explain an invalid multi-kind context like evaluate', () => {
    expect(explain(rs, 'by-org', multi({}))).toEqual({
      evaluation: evaluate(rs, 'by-org', multi({})),
      trace: [],
    });
    expect(evaluate(rs, 'by-org', multi({}))).toMatchObject({
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT',
    });
  });
});

describe('rollout plans by kind', () => {
  const plan = {
    target: 'fallthrough' as const,
    variant: 'on',
    baseline: 'off',
    contextKind: 'organization',
    steps: [{ weight: 10_000, holdMinutes: 60 }, { weight: ROLLOUT_TOTAL }],
  };

  it('write the kind into each step split', () => {
    expect(stepServe(plan, 0)).toEqual({
      rollout: {
        contextKind: 'organization',
        variants: [
          { variant: 'on', weight: 10_000 },
          { variant: 'off', weight: 90_000 },
        ],
      },
    });
  });

  it('count splits of different kinds as different, and "user" as no kind', () => {
    const variants = [
      { variant: 'on', weight: 50_000 },
      { variant: 'off', weight: 50_000 },
    ];
    expect(
      sameServe({ rollout: { variants } }, { rollout: { contextKind: 'user', variants } }),
    ).toBe(true);
    expect(
      sameServe({ rollout: { variants } }, { rollout: { contextKind: 'organization', variants } }),
    ).toBe(false);
  });
});

describe('contextSchema', () => {
  it('accepts flat and multi-kind contexts', () => {
    expect(contextSchema.safeParse({ key: 'u1', kind: 'multi', plan: 'pro' }).success).toBe(true);
    expect(
      contextSchema.safeParse(
        multi({ user: { key: 'u1', groups: ['a'] }, organization: { key: 'acme' } }),
      ).success,
    ).toBe(true);
  });

  it('reports the problem inside the form it was given', () => {
    const flat = contextSchema.safeParse({ key: '' });
    expect(flat.success).toBe(false);
    expect(flat.error?.issues).toMatchObject([
      { path: ['key'], message: 'key is required and must be a non-empty string' },
    ]);
    const kinds = contextSchema.safeParse(multi({ organization: { plan: 'pro' } }));
    expect(kinds.error?.issues).toMatchObject([
      { path: ['organization', 'key'], message: 'key is required and must be a non-empty string' },
    ]);
    const empty = contextSchema.safeParse(multi({}));
    expect(empty.error?.issues).toMatchObject([
      { path: [], message: 'a multi-kind context holds 1 to 10 kinds' },
    ]);
  });

  it('refuses what evaluation refuses', () => {
    for (const c of [
      multi({}),
      multi({ user: { key: '' } }),
      multi({ Org: { key: 'a' } }),
      multi({ user: { key: 'u1', nested: { a: 1 } } }),
      multi(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, { key: 'x' }]))),
      { kind: 'multi', key: 'u1', user: { key: 'u1' } },
    ]) {
      expect(contextSchema.safeParse(c).success, JSON.stringify(c)).toBe(false);
    }
  });

  it('accepts only contexts evaluation reads (property)', () => {
    fc.assert(
      fc.property(anyContextArb, (c) => {
        expect(contextSchema.safeParse(c).success).toBe(true);
        expect(isEvaluableContext(c)).toBe(true);
      }),
    );
  });
});
