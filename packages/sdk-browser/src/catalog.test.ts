import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
// The browser SDK repeats ContextCatalog to stay free of dependencies; this
// keeps the copy making exactly the reports the original makes.
import { ContextCatalog as CoreCatalog } from '../../core/src/catalog.js';
import { ContextCatalog } from './catalog.js';

const scalar = fc.oneof(
  { weight: 1, arbitrary: fc.string({ maxLength: 70 }) },
  { weight: 1, arbitrary: fc.double() },
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 9 }) },
  { weight: 1, arbitrary: fc.boolean() },
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constant({ nested: true }) },
);
const value = fc.oneof(
  scalar,
  fc.array(fc.oneof(fc.string({ maxLength: 3 }), fc.integer({ min: 0, max: 3 })), {
    maxLength: 4,
  }),
);
const names = fc.constantFrom('plan', 'email', 'seats', 'tags', 'country', 'n'.repeat(65), 'key');
const attrs = fc
  .tuple(
    fc.oneof(fc.string({ maxLength: 4 }), fc.constant(7)),
    fc.dictionary(names, value, { maxKeys: 5 }),
    fc.subarray(['email', 'plan', 'key']),
  )
  .map(([key, rest, priv]) => ({
    ...rest,
    key,
    ...(priv.length > 0 ? { privateAttributes: priv } : {}),
  }));
const kindName = fc.constantFrom(
  'user',
  'organization',
  'device',
  'Bad',
  'key',
  'multi',
  'k'.repeat(65),
);
const context = fc.oneof(
  attrs,
  fc
    .dictionary(kindName, fc.oneof(attrs, fc.constant(null)), { maxKeys: 4 })
    .map((kinds) => ({ kind: 'multi', ...kinds })),
  fc.constantFrom(null, 'u1', [], { kind: 'multi', key: 'k' }),
);
type Step =
  { op: 'observe'; context: unknown } | { op: 'report'; deliver: boolean } | { op: 'resend' };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: context.map((c) => ({ op: 'observe' as const, context: c })) },
  { weight: 2, arbitrary: fc.boolean().map((deliver) => ({ op: 'report' as const, deliver })) },
  { weight: 1, arbitrary: fc.constant({ op: 'resend' as const }) },
);

describe('the browser ContextCatalog', () => {
  it('makes the same reports as ContextCatalog in @flagship/core', () => {
    fc.assert(
      fc.property(
        fc.array(step, { maxLength: 40 }),
        fc.subarray(['seats', 'country', 'key']),
        fc.boolean(),
        fc.integer({ min: 1, max: 8 }),
        (steps, privateAttributes, allAttributesPrivate, maxContexts) => {
          const options = { privateAttributes, allAttributesPrivate, maxContexts };
          const mine = new ContextCatalog(options);
          const core = new CoreCatalog(options);
          for (const s of steps) {
            if (s.op === 'observe') {
              mine.observe(s.context);
              core.observe(s.context);
            } else if (s.op === 'resend') {
              mine.resend();
              core.resend();
            } else {
              const a = mine.report();
              const b = core.report();
              expect(a?.report).toEqual(b?.report);
              if (s.deliver) {
                a?.sent();
                b?.sent();
              }
            }
            expect(mine.size).toBe(core.size);
            expect(mine.dropped).toBe(core.dropped);
          }
          expect(mine.report()?.report).toEqual(core.report()?.report);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('holds to the same bounds', () => {
    const mine = new ContextCatalog({ maxContexts: 1000 });
    const core = new CoreCatalog({ maxContexts: 1000 });
    const many = Object.fromEntries(
      Array.from({ length: 130 }, (_, i) => [`a${i}`, 'x'.repeat(60) + String(i)]),
    );
    for (let i = 0; i < 8; i++) {
      for (const c of [mine, core]) c.observe({ key: `u${i}`, plan: `p${i}`, tags: [i, `t${i}`] });
    }
    for (let k = 0; k < 25; k++) {
      const c = { kind: 'multi', [`k${k}`]: { key: 'x', ...many } };
      mine.observe(c);
      core.observe(c);
    }
    expect(mine.size).toBe(core.size);
    expect(mine.dropped).toBe(core.dropped);
    for (let i = 0; i < 12; i++) {
      const a = mine.report();
      const b = core.report();
      expect(a?.report).toEqual(b?.report);
      a?.sent();
      b?.sent();
    }
    expect(mine.report()).toBeUndefined();
  });
});
