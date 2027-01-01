import fc from 'fast-check';
import {
  ROLLOUT_TOTAL,
  type AttributeClause,
  type Clause,
  type Context,
  type ContextAttributes,
  type Flag,
  type Prerequisite,
  type Ruleset,
  type Segment,
  type Serve,
  type Variant,
} from '../src/model.js';
import { clauseZone } from '../src/zones.js';

export const ATTRIBUTES = ['country', 'plan', 'age', 'version', 'email', 'groups'] as const;

const word = fc.constantFrom('us', 'de', 'jp', 'free', 'pro', 'beta', 'staff', 'acme');

/** Instants around the start of 2027, written with different offsets and precisions. */
export const timestampArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.integer({ min: Date.UTC(2026, 11, 30), max: Date.UTC(2027, 0, 3) }),
    fc.constantFrom(0, 60, -300, 330, 840, -720),
    fc.boolean(),
  )
  .map(([ms, offset, fraction]) => {
    const local = new Date(ms + offset * 60_000).toISOString();
    const abs = Math.abs(offset);
    const zone =
      offset === 0
        ? 'Z'
        : `${offset < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    return `${local.slice(0, fraction ? 23 : 19)}${zone}`;
  });

const weekday = fc.constantFrom('sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat');
const clock = fc
  .integer({ min: 0, max: 1440 })
  .map((m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);

/** Valid inWindow values: weekdays and ranges, then a start and a different end. */
export const windowArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.array(
      fc.oneof(
        weekday,
        fc.tuple(weekday, weekday).map(([a, b]) => `${a}-${b}`),
      ),
      {
        minLength: 1,
        maxLength: 3,
      },
    ),
    clock.filter((c) => c !== '24:00'),
    clock,
  )
  .filter(([, start, end]) => start !== end)
  .map(([days, start, end]) => `${days.join(',')} ${start}-${end}`);

/**
 * Zones whose rules this runtime's Intl data agrees with around 2027, so the
 * reference model in evaluate.test.ts can check windows against Intl.
 */
export const WINDOW_ZONES = [
  'Europe/Berlin',
  'America/New_York',
  'Australia/Sydney',
  'Asia/Kolkata',
  'Pacific/Chatham',
  'America/Sao_Paulo',
  'Africa/Casablanca',
] as const;

/**
 * Adds a `contextKind` to some generated values: none (the user kind), "user"
 * written out, or "organization".
 */
export function withKind<T extends object>(arb: fc.Arbitrary<T>): fc.Arbitrary<T> {
  return fc
    .tuple(arb, fc.constantFrom(undefined, undefined, 'user', 'organization'))
    .map(([value, contextKind]) => (contextKind === undefined ? value : { contextKind, ...value }));
}

export const attributeClause: fc.Arbitrary<AttributeClause> = withKind(
  fc.oneof(
    fc.record({
      attribute: fc.constantFrom('country', 'plan', 'groups'),
      operator: fc.constantFrom('equals', 'contains', 'startsWith', 'endsWith'),
      values: word.map((w) => [w]),
      negate: fc.boolean(),
    }),
    fc.record({
      attribute: fc.constantFrom('country', 'plan', 'groups'),
      operator: fc.constant('in'),
      values: fc.uniqueArray(word, { minLength: 1, maxLength: 4 }),
      negate: fc.boolean(),
    }),
    fc.record({
      attribute: fc.constant('age'),
      operator: fc.constantFrom('lt', 'lte', 'gt', 'gte'),
      values: fc.integer({ min: 0, max: 100 }).map((n) => [n]),
      negate: fc.boolean(),
    }),
    fc.record({
      attribute: fc.constant('version'),
      operator: fc.constantFrom('semverEq', 'semverLt', 'semverGt'),
      values: fc.tuple(fc.nat(3), fc.nat(3), fc.nat(3)).map(([a, b, c]) => [`${a}.${b}.${c}`]),
      negate: fc.boolean(),
    }),
    fc.record({
      attribute: fc.constant('email'),
      operator: fc.constant('matches'),
      values: fc.constantFrom('@acme\\.com$', '^[a-m]', 'test').map((p) => [p]),
      negate: fc.boolean(),
    }),
    fc.record({
      attribute: fc.constant('signedUp'),
      operator: fc.constantFrom('before', 'after'),
      values: timestampArb.map((t) => [t]),
      negate: fc.boolean(),
    }),
    fc.record({
      attribute: fc.constant('signedUp'),
      operator: fc.constant('inWindow'),
      values: fc.array(windowArb, { minLength: 1, maxLength: 3 }),
      negate: fc.boolean(),
      zone: fc.constantFrom(...WINDOW_ZONES).map((name) => {
        const zone = clauseZone(name);
        if (zone === undefined) throw new Error(`no zone ${name}`);
        return zone;
      }),
    }),
  ),
);

function serve(variants: readonly string[]): fc.Arbitrary<Serve> {
  const fixed = fc.constantFrom(...variants).map((variant) => ({ variant }));
  const rollout = fc
    .array(fc.nat(ROLLOUT_TOTAL), {
      minLength: variants.length - 1,
      maxLength: variants.length - 1,
    })
    .map((cuts) => {
      const points = [0, ...cuts.sort((a, b) => a - b), ROLLOUT_TOTAL];
      return {
        variants: variants.map((variant, i) => ({
          variant,
          weight: (points[i + 1] ?? 0) - (points[i] ?? 0),
        })),
      };
    });
  return fc.oneof(
    fixed,
    withKind(rollout).map((r) => ({ rollout: r })),
  );
}

const segmentArb = (key: string): fc.Arbitrary<Segment> =>
  withKind(
    fc.record(
      {
        key: fc.constant(key),
        included: fc.uniqueArray(fc.constantFrom('alice', 'bob', 'carol', 'dave'), {
          maxLength: 3,
        }),
        excluded: fc.uniqueArray(fc.constantFrom('erin', 'frank', 'alice'), { maxLength: 2 }),
        rules: fc
          .array(fc.array(attributeClause, { minLength: 1, maxLength: 3 }), { maxLength: 2 })
          .map((rules) => rules.map((clauses, i) => ({ id: `r${i}`, clauses }))),
        memberFile: fc.constantFrom('a'.repeat(64), '0123456789abcdef'.repeat(4)),
        version: fc.constant(1),
      },
      { requiredKeys: ['key', 'included', 'excluded', 'rules', 'version'] },
    ),
  );

function flagArb(
  key: string,
  earlier: readonly Flag[],
  segments: readonly string[],
): fc.Arbitrary<Flag> {
  const clause: fc.Arbitrary<Clause> =
    segments.length === 0
      ? attributeClause
      : fc.oneof(
          attributeClause,
          fc.record({
            operator: fc.constant('inSegment' as const),
            segments: fc.uniqueArray(fc.constantFrom(...segments), { minLength: 1, maxLength: 2 }),
            negate: fc.boolean(),
          }),
        );
  const kinds = fc.constantFrom('boolean', 'string', 'number', 'json');
  return kinds.chain((type) => {
    const variants: fc.Arbitrary<Variant[]> =
      type === 'boolean'
        ? fc.constant<Variant[]>([
            { key: 'on', value: true },
            { key: 'off', value: false },
          ])
        : fc.integer({ min: 2, max: 4 }).map((n) =>
            Array.from({ length: n }, (_, i) => ({
              key: `v${i}`,
              value: type === 'string' ? `value-${i}` : type === 'number' ? i * 1.5 : { tier: i },
            })),
          );
    return variants.chain((vs) => {
      const keys = vs.map((v) => v.key);
      const prereq: fc.Arbitrary<Prerequisite[]> =
        earlier.length === 0
          ? fc.constant([])
          : fc
              .uniqueArray(fc.constantFrom(...earlier), {
                maxLength: 2,
                selector: (f) => f.key,
              })
              .chain((fs) =>
                fc.tuple(
                  ...fs.map((f) =>
                    fc.constantFrom(...f.variants.map((v) => v.key)).map((variant) => ({
                      flag: f.key,
                      variant,
                    })),
                  ),
                ),
              )
              .map((ps) => [...ps]);
      return fc.record({
        key: fc.constant(key),
        type: fc.constant(type),
        variants: fc.constant(vs),
        enabled: fc.boolean(),
        offVariant: fc.constantFrom(...keys),
        prerequisites: prereq,
        rules: fc
          .array(
            fc.record({
              clauses: fc.array(clause, { minLength: 1, maxLength: 3 }),
              serve: serve(keys),
            }),
            { maxLength: 4 },
          )
          .map((rs) => rs.map((r, i) => ({ id: `rule-${i}`, ...r }))),
        fallthrough: serve(keys),
        salt: fc.constant(key),
        clientSide: fc.boolean(),
        version: fc.nat(1000),
      });
    });
  });
}

/** Valid rulesets: prerequisites only point at earlier flags, so there are no cycles. */
export const rulesetArb: fc.Arbitrary<Ruleset> = fc
  .tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 6 }))
  .chain(([segmentCount, flagCount]) => {
    const segmentKeys = Array.from({ length: segmentCount }, (_, i) => `segment-${i}`);
    const segments = fc.tuple(...segmentKeys.map(segmentArb));
    const flags = Array.from({ length: flagCount }, (_, i) => `flag-${i}`).reduce<
      fc.Arbitrary<Flag[]>
    >(
      (acc, key) =>
        acc.chain((built) => flagArb(key, built, segmentKeys).map((f) => [...built, f])),
      fc.constant([]),
    );
    return fc.tuple(segments, flags).map(([ss, fs]) => ({
      environment: 'production',
      version: 1,
      flags: Object.fromEntries(fs.map((f) => [f.key, f])),
      segments: Object.fromEntries(ss.map((s) => [s.key, s])),
    }));
  });

/** Contexts that hit the attributes, members and segment rules the arbitraries above use. */
export const contextArb: fc.Arbitrary<ContextAttributes> = fc.record(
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
      fc.integer({ min: Date.UTC(2026, 11, 30), max: Date.UTC(2027, 0, 3) }),
    ),
  },
  { requiredKeys: ['key'] },
);

/**
 * Flat contexts and multi-kind ones holding a user, an organization or both,
 * whose attributes and keys hit the same clauses and segment members.
 */
export const anyContextArb: fc.Arbitrary<Context> = fc.oneof(
  contextArb,
  fc
    .tuple(fc.option(contextArb, { nil: undefined }), contextArb)
    .map(([user, organization]) =>
      user === undefined
        ? { kind: 'multi' as const, organization }
        : { kind: 'multi' as const, user, organization },
    ),
  contextArb.map((user) => ({ kind: 'multi' as const, user })),
);
