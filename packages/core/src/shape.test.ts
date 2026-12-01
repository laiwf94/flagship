import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { rulesetArb } from '../test/arbitraries.js';
import { booleanFlag, ruleset, segment } from '../test/fixtures.js';
import { mutate, mutation, type Json } from '../test/mutations.js';
import { LIMITS } from './limits.js';
import { parseFlag, parseRuleset, parseSegment } from './shape.js';
import { validateFlag, validateRuleset, validateSegment } from './validate.js';

function same<T>(
  input: unknown,
  zod: (x: unknown) => { ok: boolean; value?: T },
  plain: (x: unknown) => { ok: boolean; value?: T },
): void {
  const a = zod(input);
  const b = plain(input);
  expect({ ok: b.ok, input }).toEqual({ ok: a.ok, input });
  // zod's copies leave out "__proto__" fields inside variant values; the input keeps them.
  if (a.ok) expect(withoutProto(b.value)).toEqual(a.value);
}

function withoutProto(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v), (k, x: unknown) => (k === '__proto__' ? undefined : x));
}

describe('parseRuleset, parseFlag and parseSegment', () => {
  it('accept every valid generated ruleset, flag and segment', () => {
    fc.assert(
      fc.property(rulesetArb, (r) => {
        const json = JSON.parse(JSON.stringify(r)) as unknown;
        expect(parseRuleset(json)).toEqual(validateRuleset(json));
        for (const f of Object.values(r.flags)) expect(parseFlag(f)).toEqual(validateFlag(f));
        for (const s of Object.values(r.segments)) {
          expect(parseSegment(s)).toEqual(validateSegment(s));
        }
      }),
      { numRuns: 200 },
    );
  });

  // Several seeds of a few hundred runs each, so every test stays well inside
  // the default timeout on a busy CI runner. A one-off run of 55,000 cases
  // found no disagreement.
  it.each([20261130, 20261131, 20261132, 20261133, 20261134])(
    'agree with the zod validators on mutated rulesets (seed %i)',
    (seed) => {
      fc.assert(
        fc.property(rulesetArb, fc.array(mutation, { minLength: 1, maxLength: 3 }), (r, ms) => {
          const input = ms.reduce<Json>((acc, m) => mutate(acc, m), r as unknown as Json);
          same(input, validateRuleset, parseRuleset);
        }),
        { numRuns: 600, seed },
      );
    },
  );

  it.each([20261201, 20261202, 20261203])(
    'agree with the zod validators on mutated flags and segments (seed %i)',
    (seed) => {
      fc.assert(
        fc.property(rulesetArb, mutation, mutation, (r, m1, m2) => {
          for (const f of Object.values(r.flags)) {
            same(mutate(mutate(f as unknown as Json, m1), m2), validateFlag, parseFlag);
          }
          for (const s of Object.values(r.segments)) {
            same(mutate(s as unknown as Json, m1), validateSegment, parseSegment);
          }
        }),
        { numRuns: 500, seed },
      );
    },
  );

  it('agree at the size limits', () => {
    const members = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);
    for (const n of [LIMITS.segmentMembers, LIMITS.segmentMembers + 1]) {
      same(segment('s', { included: members(n) }), validateSegment, parseSegment);
    }
    const values = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
    for (const n of [LIMITS.valuesPerClause, LIMITS.valuesPerClause + 1]) {
      const flag = booleanFlag('f', {
        rules: [
          {
            id: 'r',
            clauses: [{ attribute: 'plan', operator: 'in', values: values(n) }],
            serve: { variant: 'on' },
          },
        ],
      });
      same(flag, validateFlag, parseFlag);
    }
    for (const n of [LIMITS.rulesPerFlag, LIMITS.rulesPerFlag + 1]) {
      const rules = Array.from({ length: n }, (_, i) => ({
        id: `r${i}`,
        clauses: [{ attribute: 'plan', operator: 'equals' as const, values: ['pro'] }],
        serve: { variant: 'on' },
      }));
      same(booleanFlag('f', { rules }), validateFlag, parseFlag);
    }
    const many = (n: number) => ruleset(Array.from({ length: n }, (_, i) => booleanFlag(`f${i}`)));
    for (const n of [LIMITS.flagsPerRuleset, LIMITS.flagsPerRuleset + 1]) {
      same(many(n), validateRuleset, parseRuleset);
    }
    const value = (bytes: number) => ({ text: 'x'.repeat(bytes - 11) });
    for (const bytes of [LIMITS.jsonValueBytes, LIMITS.jsonValueBytes + 1]) {
      const flag = {
        ...booleanFlag('j'),
        type: 'json',
        variants: [
          { key: 'on', value: value(bytes) },
          { key: 'off', value: null },
        ],
      };
      same(flag, validateFlag, parseFlag);
    }
  });

  it('report where the shape is wrong', () => {
    const bad = parseRuleset({ ...ruleset([booleanFlag('f')]), extra: 1 });
    expect(bad).toEqual({ ok: false, issues: [{ path: '', message: 'unknown field "extra"' }] });
    const flag = parseFlag({ ...booleanFlag('f'), salt: '', version: -1 });
    expect(flag.ok ? [] : flag.issues).toEqual([
      { path: 'salt', message: 'must be at least 1 characters' },
      { path: 'version', message: 'must be between 0 and 9007199254740991' },
    ]);
    const weights = parseFlag(
      booleanFlag('f', {
        fallthrough: {
          rollout: {
            variants: [
              { variant: 'on', weight: 1 },
              { variant: 'off', weight: 1 },
            ],
          },
        },
      }),
    );
    expect(weights.ok ? [] : weights.issues).toEqual([
      { path: 'fallthrough.rollout.variants', message: 'weights must add up to 100000 (100%)' },
    ]);
    expect(parseSegment([]).ok).toBe(false);
    expect(parseRuleset({ ...ruleset([]), flags: [] }).ok).toBe(false);
    expect(parseRuleset({ ...ruleset([]), checksum: 'abc' }).ok).toBe(false);
  });

  it('passes valid shapes on to the same checks as validateRuleset', () => {
    const r = ruleset([booleanFlag('f', { offVariant: 'missing' })]);
    expect(parseRuleset(r)).toEqual(validateRuleset(r));
    expect(parseRuleset(r).ok).toBe(false);
  });
});
