import type { Flag, Ruleset, Segment } from '@flagship/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checksumOf } from '../services/rulesets.js';
import {
  applyDelta,
  collapseChanges,
  DeltaMismatchError,
  diffRulesets,
  type RecordedChange,
} from './delta.js';

const flag = (key: string, on: boolean, version = 1): Flag => ({
  key,
  type: 'boolean',
  variants: [
    { key: 'on', value: true },
    { key: 'off', value: false },
  ],
  enabled: on,
  offVariant: 'off',
  prerequisites: [],
  rules: [],
  fallthrough: { variant: 'on' },
  salt: key,
  clientSide: false,
  version,
});

const segment = (key: string, included: string[], version = 1): Segment => ({
  key,
  included,
  excluded: [],
  rules: [],
  version,
});

const withChecksum = (r: Ruleset) => ({ ...r, checksum: checksumOf(r) });

/** Plays one change onto a ruleset the way the write path records it. */
function play(r: Ruleset, c: Omit<RecordedChange, 'checksum' | 'version'>): Ruleset {
  const flags = new Map(Object.entries(r.flags));
  const segments = new Map(Object.entries(r.segments));
  const target: Map<string, Flag | Segment> = c.kind === 'flag' ? flags : segments;
  if (c.value === null) target.delete(c.key);
  else target.set(c.key, c.value);
  return {
    ...r,
    version: r.version + 1,
    flags: Object.fromEntries(flags),
    segments: Object.fromEntries(segments),
  };
}

describe('collapseChanges', () => {
  const base: Ruleset = { environment: 'production', version: 4, flags: {}, segments: {} };

  it('keeps the last value of each key and marks removals with null', () => {
    const steps: Omit<RecordedChange, 'checksum' | 'version'>[] = [
      { kind: 'flag', key: 'a', value: flag('a', false) },
      { kind: 'flag', key: 'b', value: flag('b', false) },
      { kind: 'segment', key: 'beta', value: segment('beta', ['u1']) },
      { kind: 'flag', key: 'a', value: flag('a', true, 2) },
      { kind: 'flag', key: 'b', value: null },
    ];
    let r = base;
    const changes: RecordedChange[] = [];
    for (const s of steps) {
      r = play(r, s);
      changes.push({ ...s, version: r.version, checksum: checksumOf(r) });
    }
    const delta = collapseChanges('production', 4, 9, checksumOf(r), changes);
    expect(delta).toEqual({
      environment: 'production',
      from: 4,
      version: 9,
      flags: { a: flag('a', true, 2), b: null },
      segments: { beta: segment('beta', ['u1']) },
      checksum: checksumOf(r),
    });
    expect(applyDelta(base, delta!)).toEqual(r);
  });

  it('gives up when older changes were pruned or one is missing', () => {
    const c = (version: number): RecordedChange => ({
      version,
      kind: 'flag',
      key: 'a',
      value: flag('a', true),
      checksum: null,
    });
    // Versions 5 and 6 are gone: only 7 and 8 are on record.
    expect(collapseChanges('p', 4, 8, 'x', [c(7), c(8)])).toBeUndefined();
    // A hole in the middle with the right count is still a hole.
    expect(collapseChanges('p', 4, 6, 'x', [c(5), c(7)])).toBeUndefined();
    expect(() => collapseChanges('p', 6, 4, 'x', [])).toThrow(RangeError);
  });

  it('accepts changes recorded before checksums, trusting the snapshot', () => {
    const changes: RecordedChange[] = [
      { version: 5, kind: 'flag', key: 'a', value: flag('a', true), checksum: null },
    ];
    expect(collapseChanges('p', 4, 5, 'c'.repeat(64), changes)?.checksum).toBe('c'.repeat(64));
  });

  it('refuses a history that disagrees with the snapshot', () => {
    const changes: RecordedChange[] = [
      { version: 5, kind: 'flag', key: 'a', value: flag('a', true), checksum: 'a'.repeat(64) },
    ];
    expect(() => collapseChanges('p', 4, 5, 'b'.repeat(64), changes)).toThrow(DeltaMismatchError);
  });

  it('is empty from a version to itself', () => {
    expect(collapseChanges('p', 4, 4, 'c'.repeat(64), [])).toMatchObject({
      flags: {},
      segments: {},
    });
  });
});

describe('applyDelta', () => {
  it('refuses a delta that starts somewhere else', () => {
    const r: Ruleset = { environment: 'p', version: 3, flags: {}, segments: {} };
    const delta = { environment: 'p', from: 2, version: 4, flags: {}, segments: {}, checksum: '' };
    expect(() => applyDelta(r, delta)).toThrow(/starts at 2/);
  });
});

describe('deltas over random histories', () => {
  const keys = ['a', 'b', 'c', 'd', '__proto__x', 'constructor'];
  const change = fc.oneof(
    fc.record({
      kind: fc.constant('flag' as const),
      key: fc.constantFrom(...keys),
      value: fc.option(
        fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 9 })).map(([on, v]) => [on, v] as const),
        { nil: null },
      ),
    }),
    fc.record({
      kind: fc.constant('segment' as const),
      key: fc.constantFrom(...keys),
      value: fc.option(fc.array(fc.constantFrom('u1', 'u2', 'u3'), { maxLength: 3 }), {
        nil: null,
      }),
    }),
  );

  it('collapsing the history and diffing the two ends give the same ruleset', () => {
    fc.assert(
      fc.property(fc.array(change, { maxLength: 30 }), fc.nat({ max: 30 }), (raw, split) => {
        let r: Ruleset = { environment: 'p', version: 0, flags: {}, segments: {} };
        const history: { ruleset: Ruleset; change: RecordedChange }[] = [];
        for (const c of raw) {
          let value: Flag | Segment | null = null;
          if (c.kind === 'flag' && c.value !== null) value = flag(c.key, c.value[0], c.value[1]);
          if (c.kind === 'segment' && c.value !== null) value = segment(c.key, c.value);
          r = play(r, { kind: c.kind, key: c.key, value });
          history.push({
            ruleset: r,
            change: {
              version: r.version,
              kind: c.kind,
              key: c.key,
              value,
              checksum: checksumOf(r),
            },
          });
        }
        const from = Math.min(split, history.length);
        const start: Ruleset =
          from === 0
            ? { environment: 'p', version: 0, flags: {}, segments: {} }
            : history[from - 1]!.ruleset;
        const end = withChecksum(r);
        const collapsed = collapseChanges(
          'p',
          from,
          end.version,
          end.checksum,
          history.slice(from).map((h) => h.change),
        );
        expect(collapsed).toBeDefined();
        const viaHistory = applyDelta(start, collapsed!);
        const viaDiff = applyDelta(start, diffRulesets(start, end));
        expect(checksumOf(viaHistory)).toBe(end.checksum);
        expect(viaHistory).toEqual(r);
        expect(viaDiff).toEqual(r);
        // A diff names only what really differs; a collapsed history may
        // also name keys that changed and changed back.
        for (const key of Object.keys(diffRulesets(start, end).flags)) {
          expect(Object.hasOwn(collapsed!.flags, key)).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });
});
