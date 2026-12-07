import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { rulesetArb } from '../test/arbitraries.js';
import { booleanFlag, ruleset, segment } from '../test/fixtures.js';
import { RulesetDigest, rulesetChecksum } from './checksum.js';
import { applyRulesetDelta, type RulesetDelta } from './delta.js';
import type { Flag, Ruleset, Segment } from './model.js';
import { parseFlag, parseSegment } from './shape.js';
import { validateFlag, validateSegment } from './validate.js';

const zod = { flag: validateFlag, segment: validateSegment };
const plain = { flag: parseFlag, segment: parseSegment };

function diff<T>(a: Record<string, T>, b: Record<string, T>): Record<string, T | null> {
  const out: Record<string, T | null> = {};
  for (const [k, v] of Object.entries(b)) {
    if (JSON.stringify(a[k]) !== JSON.stringify(v)) out[k] = v;
  }
  for (const k of Object.keys(a)) if (!Object.hasOwn(b, k)) out[k] = null;
  return out;
}

function deltaOf(from: Ruleset, to: Ruleset): RulesetDelta {
  return {
    environment: to.environment,
    from: from.version,
    version: to.version,
    flags: diff(from.flags, to.flags),
    segments: diff(from.segments, to.segments),
    checksum: rulesetChecksum(to),
  };
}

const a = booleanFlag('a');
const b = booleanFlag('b');
const beta = segment('beta', { included: ['u1'] });
const base: Ruleset = { ...ruleset([a, b], [beta]), environment: 'production', version: 4 };

describe('applyRulesetDelta', () => {
  it('replaces, adds and removes entries, reports what changed and commits the digest', () => {
    const next: Ruleset = {
      ...base,
      version: 7,
      flags: { a: { ...a, enabled: false, version: 2 }, c: booleanFlag('c') },
      segments: {},
    };
    const digest = RulesetDigest.of(base);
    const before = digest.checksum;
    const result = applyRulesetDelta(base, digest, deltaOf(base, next), zod);
    if (!result.ok) throw new Error(result.reason);
    expect(digest.checksum).toBe(before);
    expect(result.ruleset).toEqual({ ...next, checksum: rulesetChecksum(next) });
    expect(result.flags.sort()).toEqual(['a', 'b', 'c']);
    expect(result.segments).toEqual(['beta']);
    result.commit();
    expect(digest.checksum).toBe(rulesetChecksum(next));
    // The ruleset it started from is left alone.
    expect(Object.keys(base.flags)).toEqual(['a', 'b']);
  });

  it('keeps the same objects when one side does not change', () => {
    const next = { ...base, version: 5, flags: { ...base.flags, b: { ...b, version: 3 } } };
    const result = applyRulesetDelta(base, RulesetDigest.of(base), deltaOf(base, next), plain);
    if (!result.ok) throw new Error(result.reason);
    expect(result.ruleset.segments).toBe(base.segments);
    expect(result.segments).toEqual([]);
  });

  it('does not count an entry listed with the value it already has', () => {
    const delta = { ...deltaOf(base, { ...base, version: 6 }), flags: { a } };
    const result = applyRulesetDelta(base, RulesetDigest.of(base), delta, zod);
    if (!result.ok) throw new Error(result.reason);
    expect(result.flags).toEqual([]);
    expect(result.ruleset.version).toBe(6);
  });

  const good = deltaOf(base, { ...base, version: 5, flags: { a } });
  it.each<[string, unknown, RegExp]>([
    ['not an object', 'delta', /not an object/],
    ['an array', [], /not an object/],
    ['without flags', { ...good, flags: undefined }, /malformed/],
    ['with flags as an array', { ...good, flags: [] }, /malformed/],
    ['with a fractional version', { ...good, version: 5.5 }, /malformed/],
    ['with a negative from', { ...good, from: -1 }, /malformed/],
    ['with a short checksum', { ...good, checksum: 'abc' }, /malformed/],
    ['for another environment', { ...good, environment: 'staging' }, /another environment/],
    ['from another version', { ...good, from: 3 }, /does not start/],
    ['going backwards', { ...good, from: 4, version: 3 }, /does not start/],
    ['with a bad key', { ...good, flags: { 'no spaces': null } }, /invalid flag key/],
    ['with a too long key', { ...good, flags: { ['k'.repeat(101)]: null } }, /invalid flag key/],
    ['with an invalid flag', { ...good, flags: { a: { key: 'a' } } }, /invalid flag$/],
    ['with an invalid segment', { ...good, segments: { beta: { key: 1 } } }, /invalid segment$/],
    ['with a flag under another key', { ...good, flags: { z: a } }, /under another key/],
    ['with a wrong checksum', { ...good, checksum: '0'.repeat(64) }, /checksum/],
  ])('refuses a delta %s', (_name, input, reason) => {
    for (const check of [zod, plain]) {
      const digest = RulesetDigest.of(base);
      const result = applyRulesetDelta(base, digest, input, check);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(reason);
      expect(digest.checksum).toBe(rulesetChecksum(base));
    }
  });

  it('gives the target ruleset and its checksum from any start (property)', () => {
    fc.assert(
      fc.property(rulesetArb, rulesetArb, fc.nat(1000), (start, end, gap) => {
        const from = { ...start, environment: 'production', version: 3 };
        const to = { ...end, environment: 'production', version: 3 + gap };
        const digest = RulesetDigest.of(from);
        const result = applyRulesetDelta(from, digest, deltaOf(from, to), plain);
        if (!result.ok) throw new Error(result.reason);
        result.commit();
        expect(result.ruleset).toEqual({ ...to, checksum: rulesetChecksum(to) });
        expect(digest.checksum).toBe(rulesetChecksum(to));
        expect(digest.size).toBe(Object.keys(to.flags).length + Object.keys(to.segments).length);
      }),
      { numRuns: 200 },
    );
  });
});

describe('RulesetDigest.prepareAll', () => {
  it('previews several changes at once and refuses a key listed twice', () => {
    const d = RulesetDigest.of(ruleset([a], [beta]));
    const changes: { kind: 'flag' | 'segment'; key: string; value: Flag | Segment | null }[] = [
      { kind: 'flag', key: 'b', value: b },
      { kind: 'segment', key: 'beta', value: null },
      { kind: 'flag', key: 'missing', value: null },
    ];
    const pending = d.prepareAll(changes);
    expect(d.checksum).toBe(rulesetChecksum(ruleset([a], [beta])));
    expect(pending.checksum).toBe(rulesetChecksum(ruleset([a, b])));
    pending.apply();
    expect(d.checksum).toBe(pending.checksum);
    expect(d.size).toBe(2);
    expect(d.prepareAll([]).checksum).toBe(d.checksum);
    expect(() =>
      d.prepareAll([
        { kind: 'flag', key: 'a', value: null },
        { kind: 'flag', key: 'a', value: a },
      ]),
    ).toThrow(/listed twice/);
    // A flag and a segment may share a key.
    expect(() =>
      d.prepareAll([
        { kind: 'flag', key: 'beta', value: null },
        { kind: 'segment', key: 'beta', value: null },
      ]),
    ).not.toThrow();
  });
});
