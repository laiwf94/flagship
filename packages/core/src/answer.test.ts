import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { contextArb, rulesetArb } from '../test/arbitraries.js';
import { booleanFlag, ruleset, segment } from '../test/fixtures.js';
import {
  AnswerText,
  affectedFlags,
  answerDelta,
  answerOf,
  evaluateAnswer,
  type AnsweredFlag,
} from './answer.js';
import { canonicalJson, evaluationChecksum } from './checksum.js';
import { evaluateAll } from './evaluate.js';
import type { Flag, Ruleset } from './model.js';

const on = { variant: 'on' } as const;

describe('evaluateAnswer', () => {
  const rs = ruleset([
    booleanFlag('a', { fallthrough: on, clientSide: true }),
    booleanFlag('b', { rules: [{ id: 'r', clauses: [], serve: on }] }),
    booleanFlag('broken', { offVariant: 'gone', enabled: false, clientSide: true }),
  ]);

  it('keeps values, variants, reasons and error codes, and drops rule ids and messages', () => {
    expect(evaluateAnswer(rs, { key: 'u' })).toEqual({
      a: { value: true, variant: 'on', reason: 'DEFAULT' },
      b: { value: true, variant: 'on', reason: 'TARGETING_MATCH' },
      broken: { reason: 'ERROR', errorCode: 'MALFORMED_FLAG' },
    });
    expect(answerOf({ reason: 'ERROR', errorCode: 'INVALID_CONTEXT', message: 'x' })).toEqual({
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT',
    });
  });

  it('filters with include, and evaluates only the given keys that exist', () => {
    expect(Object.keys(evaluateAnswer(rs, { key: 'u' }, (f) => f.clientSide))).toEqual([
      'a',
      'broken',
    ]);
    expect(Object.keys(evaluateAnswer(rs, { key: 'u' }, () => true, ['b', 'gone', 'a']))).toEqual([
      'b',
      'a',
    ]);
    expect(evaluateAnswer(rs, { key: 'u' }, (f) => f.clientSide, ['b'])).toEqual({});
  });
});

describe('affectedFlags', () => {
  const vip = segment('vip', { included: ['ann'] });
  const rs = ruleset(
    [
      booleanFlag('root'),
      booleanFlag('mid', { prerequisites: [{ flag: 'root', variant: 'on' }] }),
      booleanFlag('leaf', { prerequisites: [{ flag: 'mid', variant: 'on' }] }),
      booleanFlag('targets', {
        rules: [
          { id: 'r', clauses: [{ operator: 'inSegment', segments: ['other', 'vip'] }], serve: on },
        ],
      }),
      booleanFlag('orphan', { prerequisites: [{ flag: 'removed', variant: 'on' }] }),
      booleanFlag('alone', {
        rules: [
          {
            id: 'r',
            clauses: [{ attribute: 'plan', operator: 'equals', values: ['vip'] }],
            serve: on,
          },
        ],
      }),
    ],
    [vip],
  );
  const sorted = (s: Set<string>) => [...s].sort();

  it('follows prerequisites to every flag that depends on a changed one', () => {
    expect(sorted(affectedFlags(rs, ['root'], []))).toEqual(['leaf', 'mid', 'root']);
    expect(sorted(affectedFlags(rs, ['mid'], []))).toEqual(['leaf', 'mid']);
    expect(sorted(affectedFlags(rs, ['leaf'], []))).toEqual(['leaf']);
  });

  it('marks flags whose rules name a changed segment, and their dependents', () => {
    expect(sorted(affectedFlags(rs, [], ['vip']))).toEqual(['targets']);
    expect(sorted(affectedFlags(rs, [], ['unused']))).toEqual([]);
  });

  it('keeps removed flags and marks what depended on them', () => {
    expect(sorted(affectedFlags(rs, ['removed'], []))).toEqual(['orphan', 'removed']);
  });

  it('terminates on prerequisite cycles', () => {
    const cyclic = ruleset([
      booleanFlag('x', { prerequisites: [{ flag: 'y', variant: 'on' }] }),
      booleanFlag('y', { prerequisites: [{ flag: 'x', variant: 'on' }] }),
      booleanFlag('z'),
    ]);
    expect(sorted(affectedFlags(cyclic, ['x'], []))).toEqual(['x', 'y']);
  });
});

describe('answerDelta', () => {
  const t = { value: true, variant: 'on', reason: 'DEFAULT' } as const;
  const f = { value: false, variant: 'off', reason: 'DEFAULT' } as const;
  const err = { reason: 'ERROR', errorCode: 'MALFORMED_FLAG' } as const;

  it('lists added and changed answers and removed keys, sorted, and skips equal ones', () => {
    expect(
      answerDelta({ a: t, b: t, c: t, e: err }, { a: t, b: f, d: t, e: err }, [
        'e',
        'd',
        'c',
        'b',
        'a',
        'missing',
        'a',
      ]),
    ).toEqual({ changed: { b: f, d: t }, removed: ['c'] });
  });

  it('compares values by content, not key order, and errors by code', () => {
    const x = { value: { a: 1, b: 2 }, variant: 'v', reason: 'DEFAULT' } as const;
    const y = { value: { b: 2, a: 1 }, variant: 'v', reason: 'DEFAULT' } as const;
    expect(answerDelta({ k: x }, { k: y }, ['k'])).toEqual({ changed: {}, removed: [] });
    const other = { reason: 'ERROR', errorCode: 'PREREQUISITE_CYCLE' } as const;
    expect(answerDelta({ k: err }, { k: other }, ['k']).changed).toEqual({ k: other });
    expect(answerDelta({ k: err }, { k: t }, ['k']).changed).toEqual({ k: t });
  });
});

/** Changed flag and segment keys between two rulesets, by content. */
function changedKeys(a: Ruleset, b: Ruleset): { flags: string[]; segments: string[] } {
  const differ = <T>(x: Record<string, T>, y: Record<string, T>) =>
    [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(
      (k) =>
        !Object.hasOwn(x, k) || !Object.hasOwn(y, k) || canonicalJson(x[k]) !== canonicalJson(y[k]),
    );
  return { flags: differ(a.flags, b.flags), segments: differ(a.segments, b.segments) };
}

/** A ruleset taking each flag and segment from `a` or `b` (or neither) by the mask. */
function mix(a: Ruleset, b: Ruleset, mask: number[]): Ruleset {
  let i = 0;
  const pick = <T>(x: Record<string, T>, y: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
      const m = mask[i++ % mask.length] ?? 0;
      const v = m === 0 ? x[k] : m === 1 ? y[k] : undefined;
      if (v !== undefined) out[k] = v;
    }
    return out;
  };
  return {
    ...a,
    version: 2,
    flags: pick(a.flags, b.flags),
    segments: pick(a.segments, b.segments),
  };
}

describe('an answer delta from the affected flags alone', () => {
  it('turns the old answer into exactly the new one, checksum included', () => {
    const maskArb = fc.array(fc.constantFrom(0, 0, 0, 1, 2), { minLength: 1, maxLength: 12 });
    const include = fc.constantFrom<(f: Flag) => boolean>(
      () => true,
      (f) => f.clientSide,
    );
    fc.assert(
      fc.property(
        rulesetArb,
        rulesetArb,
        maskArb,
        include,
        fc.array(contextArb, { minLength: 1, maxLength: 4 }),
        (start, other, mask, inc, contexts) => {
          const end = mix(start, other, mask);
          const { flags, segments } = changedKeys(start, end);
          const affected = affectedFlags(end, flags, segments);
          for (const context of contexts) {
            const before = evaluateAnswer(start, context, inc);
            const after = evaluateAnswer(end, context, inc);
            // What the server rebuilds: the new answer with the affected flags evaluated old.
            const rebuilt = { ...after };
            for (const k of affected) Reflect.deleteProperty(rebuilt, k);
            Object.assign(rebuilt, evaluateAnswer(start, context, inc, affected));
            expect(evaluationChecksum(rebuilt)).toBe(evaluationChecksum(before));

            const delta = answerDelta(rebuilt, after, affected);
            const applied = { ...before, ...delta.changed };
            for (const k of delta.removed) Reflect.deleteProperty(applied, k);
            expect(evaluationChecksum(applied)).toBe(evaluationChecksum(after));
            // Nothing listed that did not change.
            const full = answerDelta(before, after, Object.keys({ ...before, ...after }));
            expect(delta).toEqual(full);
            // And the answer matches evaluateAll.
            expect(Object.keys(after).sort()).toEqual(
              Object.keys(evaluateAll(end, context, inc)).sort(),
            );
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('AnswerText', () => {
  const t: AnsweredFlag = { value: true, variant: 'on', reason: 'DEFAULT' };
  const f: AnsweredFlag = { value: { b: [1, 'x'], a: null }, variant: 'off', reason: 'SPLIT' };
  const err: AnsweredFlag = { reason: 'ERROR', errorCode: 'MALFORMED_FLAG' };

  it('gives the same checksum as evaluationChecksum, swaps included', () => {
    const answer = { 'b-flag': t, a: f, Z: err, é: t };
    const text = new AnswerText(answer);
    expect(text.checksum()).toBe(evaluationChecksum(answer));
    expect(new AnswerText({}).checksum()).toBe(evaluationChecksum({}));
    const swapped = text.checksum(
      undefined,
      new Map<string, AnsweredFlag | undefined>([
        ['a', t],
        ['Z', undefined],
        ['new', err],
        ['gone', undefined],
      ]),
    );
    expect(swapped).toBe(evaluationChecksum({ 'b-flag': t, a: t, new: err, é: t }));
  });

  it('agrees with evaluationChecksum on random answers and swaps', () => {
    const answered = fc.constantFrom<AnsweredFlag>(t, f, err);
    const keyArb = fc.constantFrom('a', 'b', 'B', 'a-1', 'a.1', 'z', '0', 'ä');
    fc.assert(
      fc.property(
        fc.dictionary(keyArb, answered),
        fc.array(fc.tuple(keyArb, fc.option(answered, { nil: undefined }))),
        (answer, swaps) => {
          const swap = new Map(swaps);
          const expected: Record<string, AnsweredFlag> = { ...answer };
          for (const [k, v] of swap) {
            if (v === undefined) Reflect.deleteProperty(expected, k);
            else expected[k] = v;
          }
          const text = new AnswerText(answer);
          expect(text.checksum()).toBe(evaluationChecksum(answer));
          expect(text.checksum(undefined, swap)).toBe(evaluationChecksum(expected));
        },
      ),
      { numRuns: 500 },
    );
  });
});
