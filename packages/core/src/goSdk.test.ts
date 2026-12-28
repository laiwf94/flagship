// Equivalence between this package and its Go port in sdk/go. Seeded
// generators produce vectors from the TypeScript implementation: MurmurHash3
// and buckets, JavaScript number formatting, semver parsing and ordering,
// regex compile errors and matches, validation issues on generated and
// mutated JSON, and evaluations of generated rulesets for generated
// contexts. The Go tests (sdk/go/vectors_test.go) must reproduce every one
// exactly, including issue paths, messages and their order.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { rulesetArb, timestampArb, windowArb } from '../test/arbitraries.js';
import { booleanFlag, ruleset, segment } from '../test/fixtures.js';
import { mutate, mutation, type Json } from '../test/mutations.js';
import { bucketOf } from './bucket.js';
import { evaluate } from './evaluate.js';
import { canonicalContextKey } from './context.js';
import { murmur3 } from './hash.js';
import { LIMITS } from './limits.js';
import type { Ruleset } from './model.js';
import { patternProblem, matchesPattern } from './regex.js';
import { compareSemver, parseSemver } from './semver.js';
import { parseTimestamp } from './time.js';
import { inWindow, parseWindow, parseZoneRule, zoneOffset } from './window.js';
import { ZONE_TABLE } from './zones.data.js';
import { parseFlag, parseRuleset, parseSegment } from './shape.js';

const goDir = join(import.meta.dirname, '..', '..', '..', 'sdk', 'go');
const casesDir = join(import.meta.dirname, '..', '..', 'conformance', 'cases');

const sample = <T>(arb: fc.Arbitrary<T>, numRuns: number, seed: number): T[] =>
  fc.sample(arb, { numRuns, seed });

const text = (unit: 'grapheme' | 'binary', maxLength: number) => fc.string({ unit, maxLength });

function murmurVectors() {
  const inputs = [
    ...sample(text('grapheme', 64), 1500, 1),
    // Lone surrogates hash as U+FFFD on both sides.
    ...sample(text('binary', 24), 500, 2),
  ];
  const seeds = sample(fc.nat(), inputs.length, 3);
  return inputs.map((input, i) => {
    const seed = i % 3 === 0 ? (seeds[i] ?? 0) : 0;
    return { input, seed, hash: murmur3(input, seed) };
  });
}

function bucketVectors() {
  const pairs = sample(fc.tuple(text('grapheme', 20), text('grapheme', 40)), 1000, 4);
  return pairs.map(([salt, value]) => ({ salt, value, bucket: bucketOf(salt, value) }));
}

function numberVectors() {
  const doubles = sample(fc.double({ noNaN: true, noDefaultInfinity: true }), 2000, 5);
  const ints = sample(fc.integer({ min: -1e9, max: 1e9 }), 300, 6);
  const fixed = [
    0,
    1,
    -1,
    0.1,
    0.000001,
    0.0000001,
    1e21,
    1e20,
    123e-20,
    5e-324,
    1.7976931348623157e308,
    2 ** 53,
    2 ** 53 + 2,
    1 / 3,
    100,
    1e-6,
    999999999999999900000,
    4.35,
    0.5e-6,
  ];
  return [...fixed, ...ints, ...doubles].map((value) => ({ value, text: String(value) }));
}

const semverPiece = fc.constantFrom(
  'v',
  '0',
  '1',
  '2',
  '01',
  '12',
  '9007199254740991',
  '9007199254740992',
  '.',
  '.',
  '-',
  '+',
  'alpha',
  'beta',
  'rc',
  'x',
  'a1',
  '0a',
  '00',
  '-x',
  ' ',
  'é',
);
const semverString = fc.oneof(
  fc.array(semverPiece, { minLength: 1, maxLength: 9 }).map((parts) => parts.join('')),
  fc
    .tuple(
      fc.nat(4),
      fc.nat(4),
      fc.nat(4),
      fc.array(fc.oneof(fc.nat(12).map(String), fc.constantFrom('alpha', 'beta', 'rc', '-x')), {
        maxLength: 3,
      }),
      fc.option(fc.constantFrom('build.1', 'sha-5114f85')),
    )
    .map(
      ([a, b, c, pre, build]) =>
        `${a}.${b}.${c}${pre.length > 0 ? `-${pre.join('.')}` : ''}${build === null ? '' : `+${build}`}`,
    ),
);

function semverVectors() {
  // Inputs of 256 and 257 characters sit either side of the length limit.
  const fixed = [
    '',
    '1.0.0-' + 'a'.repeat(250),
    '1.0.0-' + 'a'.repeat(251),
    '1.0.0-' + 'a'.repeat(300),
    'v1.2',
    '99999999999999999999.0.0',
  ];
  return [...fixed, ...sample(semverString, 3000, 7)].map((input) => ({
    input,
    parsed: parseSemver(input) ?? null,
  }));
}

const timestampPiece = fc.constantFrom(
  '2027',
  '0000',
  '9999',
  '-',
  '-01',
  '-02',
  '-12',
  '-13',
  '-28',
  '-29',
  '-31',
  'T',
  't',
  ' ',
  '_',
  '00',
  '23',
  '24',
  ':',
  ':59',
  ':60',
  '.',
  '.5',
  '.123456789',
  '.1234567890',
  'Z',
  'z',
  '+01:00',
  '-23:59',
  '+24:00',
  '+0100',
  'é',
  '２',
);
const timestampString = fc.oneof(
  timestampArb,
  fc.array(timestampPiece, { minLength: 1, maxLength: 12 }).map((parts) => parts.join('')),
  // A valid timestamp with one character changed or removed.
  fc
    .tuple(timestampArb, fc.nat(30), fc.constantFrom('0', '9', ':', '-', 'T', 'Z', '+', '.', ''))
    .map(([t, i, c]) => t.slice(0, i) + c + t.slice(i + 1)),
);

const tableRules = ZONE_TABLE.map(([, rule]) => rule);

const zonePiece = fc.constantFrom(
  'CET',
  '<+03>',
  '<-0330>',
  'EST',
  'EDT',
  'A',
  '<>',
  '-1',
  '2',
  '+5',
  ':30',
  ':45:10',
  '25',
  ',',
  'M3.5.0',
  'M10.5.0',
  'M13.1.0',
  'M3.6.0',
  'J60',
  'J0',
  '59',
  '366',
  '/3',
  '/-1',
  '/26',
  '/167',
  '/168',
  ';',
  '100=0',
  '200=3600',
  '300',
  '-5=-3600',
  '=',
  '0',
  '07',
);

/** Zone rules: the table's, some broken by one character, and pieces put together. */
const zoneRuleString = fc.oneof(
  fc.constantFrom(...tableRules),
  fc
    .tuple(
      fc.constantFrom(...tableRules),
      fc.nat(60),
      fc.constantFrom('0', '9', ',', '.', '-', '+', ':', ';', '=', 'M', 'J', '<', '>', ''),
    )
    .map(([r, i, c]) => r.slice(0, i % (r.length + 1)) + c + r.slice((i % (r.length + 1)) + 1)),
  fc.array(zonePiece, { minLength: 1, maxLength: 10 }).map((parts) => parts.join('')),
);

/** Instants (seconds) mostly near now, some anywhere a Date reaches. */
const secondsArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1_546_300_800, max: 2_240_611_200 }) },
  { weight: 1, arbitrary: fc.integer({ min: -8.64e12, max: 8.64e12 }) },
);

function zoneVectors() {
  const rules = [...tableRules, ...sample(zoneRuleString, 3000, 18)];
  const instants = sample(secondsArb, rules.length * 12, 19);
  return rules.map((rule, i) => {
    const zone = parseZoneRule(rule);
    return {
      rule,
      offsets:
        zone === undefined
          ? null
          : instants.slice(i * 12, i * 12 + 12).map((t) => [t, zoneOffset(zone, t)]),
    };
  });
}

const windowPiece = fc.constantFrom(
  'mon',
  'tue',
  'sun',
  'sat',
  'Mon',
  'fri-mon',
  '-',
  ',',
  ' ',
  '09:00',
  '17:00',
  '24:00',
  '00:00',
  '23:59',
  '9:00',
  '24:01',
  '12:60',
  '-17:00',
);

const windowString = fc.oneof(
  windowArb,
  fc
    .tuple(windowArb, fc.nat(30), fc.constantFrom('0', '9', ',', '-', ':', ' ', 'x', '', 'é'))
    .map(([w, i, c]) => w.slice(0, i % (w.length + 1)) + c + w.slice((i % (w.length + 1)) + 1)),
  fc.array(windowPiece, { minLength: 1, maxLength: 6 }).map((parts) => parts.join('')),
);

function windowVectors() {
  const texts = sample(windowString, 3000, 20);
  const rules = sample(fc.constantFrom(...tableRules), texts.length, 21);
  const millis = sample(
    fc.oneof(
      {
        weight: 6,
        arbitrary: fc.integer({ min: Date.UTC(2019, 0, 1), max: Date.UTC(2041, 0, 1) }),
      },
      { weight: 1, arbitrary: fc.double({ min: -9e15, max: 9e15, noNaN: true }) },
      { weight: 1, arbitrary: fc.constantFrom(8.64e15, -8.64e15, 8.64e15 + 1, -0.5, 0.999, -1) },
    ),
    texts.length * 6,
    22,
  );
  return texts.map((text, i) => {
    const window = parseWindow(text);
    const rule = rules[i] ?? 'UTC0';
    const zone = parseZoneRule(rule);
    if (zone === undefined) throw new Error(rule);
    return {
      text,
      window: window ?? null,
      rule,
      inside:
        window === undefined
          ? []
          : millis.slice(i * 6, i * 6 + 6).map((ms) => [ms, inWindow(window, zone, ms)]),
    };
  });
}

function timestampVectors() {
  const fixed = [
    '',
    '1970-01-01T00:00:00Z',
    '0000-01-01T00:00:00+23:59',
    '9999-12-31T23:59:59.999999999-23:59',
    '2024-02-29T12:00:00.5Z',
    '2023-02-29T12:00:00Z',
    '1900-02-29T00:00:00Z',
    '2000-02-29T00:00:00Z',
    '2016-12-31T23:59:60Z',
  ];
  return [...fixed, ...sample(timestampString, 4000, 17)].map((input) => ({
    input,
    millis: parseTimestamp(input) ?? null,
  }));
}

function semverOrderVectors() {
  const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);
  return sample(fc.tuple(semverString, semverString), 6000, 8).flatMap(([a, b]) => {
    const x = parseSemver(a);
    const y = parseSemver(b);
    return x === undefined || y === undefined ? [] : [{ a, b, sign: sign(compareSemver(x, y)) }];
  });
}

const patternChar = fc.constantFrom(
  ...'ab.*+?()[]{}^$|\\-,:0123=!dDwWsStnrb'.split(''),
  '😀',
  'é',
  '1',
  '2',
  '{2}',
  '{1,3}',
  '{2,}',
  '[a-c]',
  '[^b]',
  '(?:',
  '\\.',
);

const validPattern: fc.Arbitrary<string> = fc.letrec<{ alt: string; seq: string; atom: string }>(
  (tie) => ({
    atom: fc.oneof(
      { maxDepth: 2, depthIdentifier: 'pattern' },
      fc.constantFrom('a', 'b', '.', '\\d', '\\w', '\\s', '\\S', '[a-c]', '[^b]', '[\\d_]', '😀'),
      tie('alt').map((x) => `(${x})`),
      tie('alt').map((x) => `(?:${x})`),
    ),
    seq: fc
      .array(
        fc.tuple(
          tie('atom'),
          fc.constantFrom('', '', '*', '+', '?', '{2}', '{1,3}', '{0,}', '*?', '+?'),
        ),
        { minLength: 1, maxLength: 3 },
      )
      .map((items) => items.map(([a, q]) => a + q).join('')),
    alt: fc
      .tuple(fc.boolean(), fc.array(tie('seq'), { minLength: 1, maxLength: 2 }), fc.boolean())
      .map(([start, seqs, end]) => `${start ? '^' : ''}${seqs.join('|')}${end ? '$' : ''}`),
  }),
).alt;

const subject = fc.string({
  // Weighted towards the letters the patterns use, so many of them match.
  unit: fc.constantFrom(...'aaaaabbbbcc1_ -.'.split(''), '\n', '😀', 'é', '\u3000'),
  maxLength: 10,
});

function patternVectors() {
  const fixed = [
    'a'.repeat(LIMITS.regexPatternLength),
    'a'.repeat(LIMITS.regexPatternLength + 1),
    '😀'.repeat(129),
    '(a{100}){39}',
    '(a{100}){40}',
    '(a+)+$',
    'x',
  ];
  const patterns = [
    ...fixed,
    ...sample(
      fc.array(patternChar, { maxLength: 12 }).map((cs) => cs.join('')),
      2500,
      9,
    ),
    ...sample(validPattern, 2500, 10),
  ];
  const subjects = sample(subject, patterns.length * 6, 11);
  const long = [
    'a'.repeat(LIMITS.regexInputLength) + 'x',
    'a'.repeat(LIMITS.regexInputLength - 1) + 'x',
  ];
  return patterns.map((pattern, i) => {
    const inputs = [...subjects.slice(i * 6, i * 6 + 6), ...(i < fixed.length ? long : [])];
    return {
      pattern,
      problem: patternProblem(pattern) ?? null,
      inputs: inputs.map((input) => ({ input, match: matchesPattern(pattern, input) })),
    };
  });
}

type Kind = 'ruleset' | 'flag' | 'segment';
const parsers = { ruleset: parseRuleset, flag: parseFlag, segment: parseSegment };

function validationVector(kind: Kind, json: string) {
  const result = parsers[kind](JSON.parse(json) as unknown);
  return { kind, json, issues: result.ok ? null : result.issues };
}

function validationVectors() {
  const out: ReturnType<typeof validationVector>[] = [];
  for (const r of sample(rulesetArb, 150, 12)) {
    out.push(validationVector('ruleset', JSON.stringify(r)));
    for (const f of Object.values(r.flags)) out.push(validationVector('flag', JSON.stringify(f)));
  }
  const mutated = fc.tuple(rulesetArb, fc.array(mutation, { minLength: 1, maxLength: 3 }));
  for (const [r, ms] of sample(mutated, 1500, 13)) {
    const input = ms.reduce<Json>((acc, m) => mutate(acc, m), r as unknown as Json);
    out.push(validationVector('ruleset', JSON.stringify(input)));
  }
  for (const [r, m1, m2] of sample(fc.tuple(rulesetArb, mutation, mutation), 400, 14)) {
    for (const f of Object.values(r.flags)) {
      const input = mutate(mutate(f as unknown as Json, m1), m2);
      out.push(validationVector('flag', JSON.stringify(input)));
    }
    for (const s of Object.values(r.segments)) {
      out.push(validationVector('segment', JSON.stringify(mutate(s as unknown as Json, m1))));
    }
  }
  // Inputs JSON.stringify can't produce: repeated keys, array-index keys
  // (listed first by Object.keys), a "__proto__" entry, numbers past a double.
  const flag = (key: string) => JSON.stringify(booleanFlag(key));
  const env = '"environment":"e","version":1';
  out.push(
    validationVector(
      'ruleset',
      `{${env},"segments":{},"flags":{"b":${flag('b')},"10":${flag('x')},"2":${flag('y')}}}`,
    ),
    validationVector(
      'ruleset',
      `{${env},"segments":{},"flags":{"a":${flag('a')},"a":${flag('z')}}}`,
    ),
    validationVector(
      'ruleset',
      `{${env},"segments":{},"flags":{"__proto__":${flag('p')},"q":${flag('q')}}}`,
    ),
    validationVector('ruleset', `{${env},"segments":{},"flags":{},"zz":1,"9":2,"version":1e400}`),
    validationVector('flag', flag('f').replace('"version":1', '"version":1e400')),
    validationVector(
      'flag',
      JSON.stringify({ ...booleanFlag('f'), type: 'json' }).replace(
        '"value":true',
        '"value":[1e999]',
      ),
    ),
  );
  const members = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);
  for (const n of [LIMITS.segmentMembers, LIMITS.segmentMembers + 1]) {
    out.push(validationVector('segment', JSON.stringify(segment('s', { included: members(n) }))));
  }
  const many = (n: number) => ruleset(Array.from({ length: n }, (_, i) => booleanFlag(`f${i}`)));
  for (const n of [LIMITS.flagsPerRuleset, LIMITS.flagsPerRuleset + 1]) {
    out.push(validationVector('ruleset', JSON.stringify(many(n))));
  }
  const jsonFlag = (value: unknown) =>
    JSON.stringify({
      ...booleanFlag('j'),
      type: 'json',
      variants: [
        { key: 'on', value },
        { key: 'off', value: null },
      ],
    });
  for (const bytes of [LIMITS.jsonValueBytes, LIMITS.jsonValueBytes + 1]) {
    out.push(validationVector('flag', jsonFlag({ text: 'x'.repeat(bytes - 11) })));
    // Astral characters count twice, escapes as written.
    out.push(validationVector('flag', jsonFlag({ t: '😀'.repeat((bytes - 8) / 2) })));
    out.push(validationVector('flag', jsonFlag({ t: '\n\u0001é'.repeat(bytes / 9) })));
  }
  for (const n of [LIMITS.stringValueLength, LIMITS.stringValueLength + 1]) {
    const f = {
      ...booleanFlag('s'),
      type: 'string',
      variants: [
        { key: 'on', value: '😀'.repeat(n / 2) },
        { key: 'off', value: '' },
      ],
    };
    out.push(validationVector('flag', JSON.stringify(f)));
  }
  return out;
}

/** Generated rulesets with some splits bucketed by an attribute. */
const evaluationRuleset: fc.Arbitrary<Ruleset> = fc
  .tuple(
    rulesetArb,
    fc.array(fc.constantFrom('age', 'plan', 'key', 'org', 'missing'), {
      minLength: 30,
      maxLength: 30,
    }),
  )
  .map(([r, picks]) => {
    let n = 0;
    const json = JSON.stringify(r, (k, v: unknown) => {
      if (k === 'rollout' && typeof v === 'object' && v !== null) {
        const pick = picks[n++ % picks.length];
        if (n % 3 === 0) return v;
        // Some splits by organization, the kind the contexts below add.
        return n % 5 === 0
          ? { contextKind: 'organization', bucketBy: pick, ...v }
          : { bucketBy: pick, ...v };
      }
      return v;
    });
    return JSON.parse(json) as Ruleset;
  });

const word = fc.constantFrom('us', 'de', 'jp', 'free', 'pro', 'beta', 'staff', 'acme');
const flatContextArb = fc
  .oneof(
    { weight: 20, arbitrary: fc.constant(null) },
    {
      weight: 1,
      arbitrary: fc.constantFrom<unknown>(null, [], {}, { key: '' }, { key: 5 }, 'alice'),
    },
  )
  .chain((odd) =>
    odd !== null
      ? fc.constant(odd)
      : fc.record(
          {
            key: fc.oneof(
              fc.constantFrom('alice', 'bob', 'carol', 'dave', 'erin', 'frank'),
              fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 }),
            ),
            country: fc.oneof(word, fc.constant(null), fc.nat(3)),
            plan: fc.oneof(word, fc.boolean(), fc.constant('')),
            groups: fc.oneof(fc.array(word, { maxLength: 3 }), word),
            age: fc.oneof(
              fc.integer({ min: -5, max: 120 }),
              fc.double({ noNaN: true, noDefaultInfinity: true }),
              fc.constantFrom(1e21, 0.1, 1e-7, 30.5),
            ),
            version: semverString,
            email: fc.oneof(
              fc.constantFrom('ann@acme.com', 'zed@example.org', 'test@acme.com.au', 'kim'),
              fc.string({ unit: 'grapheme', maxLength: 10 }),
            ),
            org: fc.oneof(word, fc.nat(1000), fc.constant('')),
            signedUp: fc.oneof(
              timestampString,
              fc.integer({ min: Date.UTC(2026, 11, 30), max: Date.UTC(2027, 0, 3) }),
              fc.double({ noNaN: true }),
              fc.boolean(),
            ),
          },
          { requiredKeys: ['key'] },
        ),
  );

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Multi-kind forms evaluation refuses, and ones that look multi-kind but are flat. */
const oddMultiContexts: unknown[] = [
  { kind: 'multi' },
  { kind: 'multi', organization: {} },
  { kind: 'multi', organization: { key: '' } },
  { kind: 'multi', organization: { key: 7 } },
  { kind: 'multi', organization: 'acme' },
  { kind: 'multi', organization: ['acme'] },
  { kind: 'multi', organization: null },
  { kind: 'multi', Organization: { key: 'acme' } },
  { kind: 'multi', '1org': { key: 'acme' } },
  { kind: 'multi', kind2: { key: 'a' }, 'org.x': { key: 'b' } },
  JSON.parse('{"kind":"multi","__proto__":{"key":"a"}}'),
  { kind: 'multi', key: 'alice', country: 'de' },
  { kind: 'Multi', user: { key: 'alice' } },
  { kind: 'premium', key: 'alice', plan: 'pro' },
  Object.fromEntries([
    ['kind', 'multi'],
    ...Array.from({ length: 11 }, (_, i) => [`k${i}`, { key: `x${i}` }]),
  ]),
  Object.fromEntries([
    ['kind', 'multi'],
    ...Array.from({ length: 10 }, (_, i) => [`k${i}`, { key: `x:%${i}` }]),
  ]),
];

/** Flat contexts, multi-kind contexts built from them, and odd multi-kind forms. */
const contextArb = fc.oneof(
  { weight: 6, arbitrary: flatContextArb },
  {
    weight: 4,
    arbitrary: fc
      .tuple(
        flatContextArb,
        flatContextArb,
        flatContextArb,
        fc.constantFrom('user', 'organization', 'both', 'device'),
      )
      .map(([a, b, c, which]) => {
        if (!isRecord(a) || !isRecord(b) || !isRecord(c)) return a;
        if (which === 'user') return { kind: 'multi', user: a };
        if (which === 'organization') return { kind: 'multi', organization: b };
        if (which === 'device') return { kind: 'multi', device: c, organization: b, user: a };
        return { kind: 'multi', organization: b, user: a };
      }),
  },
  { weight: 1, arbitrary: fc.constantFrom(...oddMultiContexts) },
);

function contextKeyVectors() {
  return sample(contextArb, 1500, 17).map((c) => {
    const context = JSON.parse(JSON.stringify(c)) as unknown;
    return { context, key: canonicalContextKey(context) ?? null };
  });
}

function evaluationVectors() {
  const rulesets = sample(evaluationRuleset, 250, 15);
  const contexts = sample(contextArb, rulesets.length * 12, 16);
  return rulesets.map((r, i) => {
    const flags = [...Object.keys(r.flags), 'no-such-flag'];
    const tests = contexts.slice(i * 12, i * 12 + 12).flatMap((c) => {
      const context = JSON.parse(JSON.stringify(c)) as unknown;
      return flags.map((flag) => ({ flag, context, result: evaluate(r, flag, context) }));
    });
    return { ruleset: JSON.stringify(r), tests };
  });
}

describe('the Go SDK in sdk/go', () => {
  it('is gofmt-clean, passes go vet, and reproduces every TypeScript vector', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flagship-go-vectors-'));
    try {
      const vectors = {
        murmur: murmurVectors(),
        buckets: bucketVectors(),
        numbers: numberVectors(),
        semver: semverVectors(),
        semverOrder: semverOrderVectors(),
        timestamps: timestampVectors(),
        zones: zoneVectors(),
        windows: windowVectors(),
        patterns: patternVectors(),
        validation: validationVectors(),
        evaluations: evaluationVectors(),
        contextKeys: contextKeyVectors(),
      };
      // The generators must reach the interesting outcomes, or the comparison proves little.
      expect(vectors.semver.filter((v) => v.parsed !== null).length).toBeGreaterThan(1000);
      expect(vectors.semver.filter((v) => v.parsed === null).length).toBeGreaterThan(500);
      expect(vectors.semverOrder.length).toBeGreaterThan(1000);
      expect(vectors.zones.filter((v) => v.offsets === null).length).toBeGreaterThan(1500);
      expect(vectors.zones.filter((v) => v.offsets !== null).length).toBeGreaterThan(1000);
      expect(vectors.windows.filter((v) => v.window === null).length).toBeGreaterThan(800);
      expect(
        vectors.windows.filter((v) => v.inside.some(([, inside]) => inside === true)).length,
      ).toBeGreaterThan(500);
      const problems = new Set(
        vectors.patterns.map((p) => p.problem?.replace(/ at position.*/, '')),
      );
      expect(problems.size).toBeGreaterThan(15);
      expect(vectors.patterns.filter((p) => p.inputs.some((x) => x.match)).length).toBeGreaterThan(
        1500,
      );
      expect(vectors.validation.filter((v) => v.issues === null).length).toBeGreaterThan(500);
      expect(vectors.contextKeys.filter((v) => v.key === null).length).toBeGreaterThan(50);
      expect(
        vectors.contextKeys.filter((v) => v.key?.includes(':') === true).length,
      ).toBeGreaterThan(300);
      expect(vectors.validation.filter((v) => v.issues !== null).length).toBeGreaterThan(1000);
      const reasons = new Set(
        vectors.evaluations.flatMap((e) =>
          e.tests.map((t) => (t.result.reason === 'ERROR' ? t.result.errorCode : t.result.reason)),
        ),
      );
      expect([...reasons].sort()).toEqual(
        [
          'DEFAULT',
          'DISABLED',
          'FLAG_NOT_FOUND',
          'INVALID_CONTEXT',
          'PREREQUISITE_FAILED',
          'SPLIT',
          'TARGETING_MATCH',
        ].sort(),
      );

      const file = join(dir, 'vectors.json');
      writeFileSync(file, JSON.stringify(vectors));
      const env = {
        ...process.env,
        GOFLAGS: '-mod=mod',
        GOTOOLCHAIN: 'local',
        FLAGSHIP_GO_VECTORS: file,
      };
      const run = (cmd: string, args: string[]) => {
        const result = spawnSync(cmd, args, { cwd: goDir, env, encoding: 'utf8' });
        // On failure, show what went wrong without the passing tests' lines.
        const detail = `${result.stdout}${result.stderr}`
          .split('\n')
          .filter((line) => !/^\s*(=== RUN|--- PASS)/.test(line))
          .join('\n');
        expect(result.status, `${cmd} ${args.join(' ')}\n${detail}`).toBe(0);
        return result.stdout;
      };
      expect(run('gofmt', ['-l', '.'])).toBe('');
      run('go', ['vet', './...']);
      const out = run('go', ['test', '-count=1', '-v', './...']);
      expect(out).toMatch(/--- PASS: TestVectors /);
      expect(out).not.toMatch(/--- (SKIP|FAIL)/);
      for (const part of Object.keys(vectors)) {
        expect(out).toMatch(new RegExp(`--- PASS: TestVectors/${part} `));
      }
      // TestConformance replays packages/conformance/cases, directly and through the client.
      const caseNames = readdirSync(casesDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/, ''));
      expect(caseNames.length).toBeGreaterThanOrEqual(6);
      for (const name of caseNames) {
        for (const part of ['evaluate', 'client']) {
          expect(out).toMatch(new RegExp(`--- PASS: TestConformance/${name}/${part} `));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
