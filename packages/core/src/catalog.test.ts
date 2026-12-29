import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CATALOG_LIMITS,
  ContextCatalog,
  isPrivateAttribute,
  type CatalogReport,
} from './catalog.js';
import { catalogReportSchema } from './catalogSchema.js';

/** Takes the next report and marks it sent, as an SDK does when the server answers 202. */
function deliver(catalog: ContextCatalog): CatalogReport | undefined {
  const pending = catalog.report();
  pending?.sent();
  return pending?.report;
}

describe('isPrivateAttribute', () => {
  const attrs = { key: 'u1', email: 'a@example.com', plan: 'pro', privateAttributes: ['email'] };

  it('reads the kind’s own list, the SDK-wide list and allAttributesPrivate', () => {
    expect(isPrivateAttribute(attrs, 'email')).toBe(true);
    expect(isPrivateAttribute(attrs, 'plan')).toBe(false);
    expect(isPrivateAttribute(attrs, 'plan', { privateAttributes: ['plan'] })).toBe(true);
    expect(isPrivateAttribute(attrs, 'plan', { allAttributesPrivate: true })).toBe(true);
  });

  it('never makes key private', () => {
    const own = { key: 'u1', privateAttributes: ['key'] };
    expect(isPrivateAttribute(own, 'key')).toBe(false);
    expect(isPrivateAttribute(own, 'key', { privateAttributes: ['key'] })).toBe(false);
    expect(isPrivateAttribute(own, 'key', { allAttributesPrivate: true })).toBe(false);
  });

  it('ignores a privateAttributes value that is not a list', () => {
    expect(isPrivateAttribute({ key: 'u1', privateAttributes: 'email' }, 'email')).toBe(false);
  });
});

describe('ContextCatalog', () => {
  it('reports the kinds, attribute types and samples of flat and multi-kind contexts', () => {
    const catalog = new ContextCatalog();
    catalog.observe({ key: 'u1', plan: 'pro', seats: 3, beta: true, groups: ['a', 'b'] });
    catalog.observe({
      kind: 'multi',
      user: { key: 'u2', plan: 'free' },
      organization: { key: 'acme', tier: 'enterprise' },
    });
    const report = deliver(catalog);
    expect(report).toEqual({
      kinds: [
        {
          kind: 'user',
          attributes: [
            { name: 'key', types: ['string'] },
            { name: 'plan', types: ['string'], samples: ['pro', 'free'] },
            { name: 'seats', types: ['number'], samples: [3] },
            { name: 'beta', types: ['boolean'], samples: [true] },
            { name: 'groups', types: ['list'], samples: ['a', 'b'] },
          ],
        },
        {
          kind: 'organization',
          attributes: [
            { name: 'key', types: ['string'] },
            { name: 'tier', types: ['string'], samples: ['enterprise'] },
          ],
        },
      ],
    });
    expect(catalogReportSchema.safeParse(report).success).toBe(true);
  });

  it('sends a private attribute’s name and type but never a value', () => {
    const catalog = new ContextCatalog({ privateAttributes: ['phone'] });
    catalog.observe({
      kind: 'multi',
      user: { key: 'u1', email: 'a@example.com', phone: '555', privateAttributes: ['email'] },
      device: { key: 'd1', phone: '555', os: 'ios' },
    });
    const report = deliver(catalog);
    expect(report?.kinds).toEqual([
      {
        kind: 'user',
        attributes: [
          { name: 'key', types: ['string'] },
          { name: 'email', types: ['string'], private: true },
          { name: 'phone', types: ['string'], private: true },
        ],
      },
      {
        kind: 'device',
        attributes: [
          { name: 'key', types: ['string'] },
          { name: 'phone', types: ['string'], private: true },
          { name: 'os', types: ['string'], samples: ['ios'] },
        ],
      },
    ]);
    expect(JSON.stringify(report)).not.toContain('a@example.com');
    expect(JSON.stringify(report)).not.toContain('555');
  });

  it('with allAttributesPrivate sends names and types only', () => {
    const catalog = new ContextCatalog({ allAttributesPrivate: true });
    catalog.observe({ key: 'u1', plan: 'pro', seats: 2 });
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'key', types: ['string'] },
      { name: 'plan', types: ['string'], private: true },
      { name: 'seats', types: ['number'], private: true },
    ]);
  });

  it('drops samples it held once any context marks the attribute private, and takes no more', () => {
    const catalog = new ContextCatalog();
    catalog.observe({ key: 'u1', email: 'a@example.com' });
    expect(deliver(catalog)?.kinds[0]?.attributes[1]).toEqual({
      name: 'email',
      types: ['string'],
      samples: ['a@example.com'],
    });
    catalog.observe({ key: 'u2', email: 'b@example.com', privateAttributes: ['email'] });
    catalog.observe({ key: 'u3', email: 'c@example.com' });
    const next = deliver(catalog);
    expect(next?.kinds[0]?.attributes).toEqual([
      { name: 'email', types: ['string'], private: true },
    ]);
    expect(JSON.stringify(next)).not.toMatch(/[bc]@example/);
    catalog.resend();
    expect(JSON.stringify(deliver(catalog))).not.toContain('@example');
  });

  it('reports only what is new, and again after resend()', () => {
    const catalog = new ContextCatalog();
    catalog.observe({ key: 'u1', plan: 'pro' });
    deliver(catalog);
    catalog.observe({ key: 'u2', plan: 'pro' });
    expect(catalog.report()).toBeUndefined();
    catalog.observe({ key: 'u3', plan: 'free', seats: 1 });
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'plan', types: ['string'], samples: ['free'] },
      { name: 'seats', types: ['number'], samples: [1] },
    ]);
    catalog.observe({ key: 'u4', plan: 7 });
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'plan', types: ['string', 'number'], samples: [7] },
    ]);
    catalog.resend();
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'key', types: ['string'] },
      { name: 'plan', types: ['string', 'number'], samples: ['pro', 'free', 7] },
      { name: 'seats', types: ['number'], samples: [1] },
    ]);
  });

  it('offers a report again until it is marked sent, with anything observed meanwhile', () => {
    const catalog = new ContextCatalog();
    catalog.observe({ key: 'u1', plan: 'pro' });
    const first = catalog.report();
    catalog.observe({ key: 'u2', plan: 'free' });
    expect(catalog.report()?.report.kinds[0]?.attributes).toEqual([
      { name: 'key', types: ['string'] },
      { name: 'plan', types: ['string'], samples: ['pro', 'free'] },
    ]);
    // The first answer lands late: only what it carried counts as sent.
    first?.sent();
    expect(catalog.report()?.report.kinds[0]?.attributes).toEqual([
      { name: 'plan', types: ['string'], samples: ['free'] },
    ]);
  });

  it('does not count samples as sent when the attribute turned private before the answer', () => {
    const catalog = new ContextCatalog();
    catalog.observe({ key: 'u1', email: 'a@example.com' });
    const pending = catalog.report();
    catalog.observe({ key: 'u2', email: 'b@example.com', privateAttributes: ['email'] });
    pending?.sent();
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'email', types: ['string'], private: true },
    ]);
  });

  it('samples neither keys, long strings, empty strings nor non-finite numbers', () => {
    const catalog = new ContextCatalog();
    catalog.observe({
      key: 'u1',
      long: 'x'.repeat(CATALOG_LIMITS.sampleLength + 1),
      exact: 'y'.repeat(CATALOG_LIMITS.sampleLength),
      empty: '',
      inf: Number.POSITIVE_INFINITY,
      none: null,
    });
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'key', types: ['string'] },
      { name: 'long', types: ['string'] },
      { name: 'exact', types: ['string'], samples: ['y'.repeat(CATALOG_LIMITS.sampleLength)] },
      { name: 'empty', types: ['string'] },
    ]);
  });

  it('keeps samples of different types apart and at most samplesPerAttribute', () => {
    const catalog = new ContextCatalog({ maxContexts: 100 });
    catalog.observe({ key: 'u0', v: '1' });
    for (let i = 1; i < 10; i++) catalog.observe({ key: `u${i}`, v: i % 3 });
    expect(deliver(catalog)?.kinds[0]?.attributes[1]).toEqual({
      name: 'v',
      types: ['string', 'number'],
      samples: ['1', 1, 2, 0],
    });
    for (let i = 0; i < 10; i++) catalog.observe({ key: `w${i}`, v: `s${i}` });
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([
      { name: 'v', types: ['string', 'number'], samples: ['s0'] },
    ]);
  });

  it('ignores contexts evaluation refuses', () => {
    const catalog = new ContextCatalog();
    for (const bad of [null, 'u1', { plan: 'pro' }, { key: '' }, { kind: 'multi' }]) {
      catalog.observe(bad);
    }
    expect(catalog.report()).toBeUndefined();
    expect(catalog.size).toBe(0);
  });

  it('reads at most maxContexts contexts between two reports', () => {
    const catalog = new ContextCatalog({ maxContexts: 2 });
    catalog.observe({ key: 'u1', a: 1 });
    catalog.observe({ key: 'u2', b: 1 });
    catalog.observe({ key: 'u3', c: 1 });
    expect(deliver(catalog)?.kinds[0]?.attributes.map((a) => a.name)).toEqual(['key', 'a', 'b']);
    catalog.observe({ key: 'u3', c: 1 });
    expect(deliver(catalog)?.kinds[0]?.attributes.map((a) => a.name)).toEqual(['c']);
  });

  it('bounds kinds and attributes, counting what it leaves out', () => {
    const catalog = new ContextCatalog({ maxContexts: 1000 });
    for (let i = 0; i < CATALOG_LIMITS.kinds + 3; i++) {
      catalog.observe({ kind: 'multi', [`k${i}`]: { key: 'x' } });
    }
    expect(catalog.dropped).toBe(3);
    const wide: Record<string, string> = { key: 'u1' };
    for (let i = 0; i < 99; i++) wide[`a${i}`] = 'v';
    catalog.observe({ kind: 'multi', k0: wide });
    const more: Record<string, string> = { key: 'u2' };
    for (let i = 99; i < 110; i++) more[`a${i}`] = 'v';
    catalog.observe({ kind: 'multi', k0: more });
    expect(catalog.size).toBe(CATALOG_LIMITS.kinds + CATALOG_LIMITS.attributesPerKind - 1);
    expect(catalog.dropped).toBe(3 + 11);
  });

  it('splits what it holds into reports of at most attributesPerReport attributes', () => {
    const catalog = new ContextCatalog({ maxContexts: 1000 });
    for (let k = 0; k < 5; k++) {
      const attrs: Record<string, string> = { key: 'x' };
      for (let i = 0; i < 99; i++) attrs[`a${i}`] = `v${i}`;
      catalog.observe({ kind: 'multi', [`k${k}`]: attrs });
    }
    const sizes: number[] = [];
    for (let report = deliver(catalog); report !== undefined; report = deliver(catalog)) {
      expect(catalogReportSchema.safeParse(report).success).toBe(true);
      sizes.push(report.kinds.reduce((n, k) => n + k.attributes.length, 0));
    }
    expect(sizes).toEqual([250, 250]);
  });

  it('keeps each report under reportBytes however many escapes or 4-byte characters it holds', () => {
    const catalog = new ContextCatalog({ maxContexts: 10_000 });
    const fills = ['\u0001', '😀', 'ü', '"'];
    let expected = 0;
    for (let k = 0; k < 5; k++) {
      for (let round = 0; round < 5; round++) {
        const attrs: Record<string, string> = { key: 'x' };
        for (let i = 0; i < 99; i++) {
          const fill = fills[(i + round) % fills.length] ?? 'x';
          // 64 UTF-16 code units, the longest string sampled.
          attrs[`a${i}`] = `${round}${fill.repeat(64)}`.slice(0, 64);
        }
        catalog.observe({ kind: 'multi', [`k${k}`]: attrs });
      }
      expected += 100;
    }
    let delivered = 0;
    let reports = 0;
    for (let report = deliver(catalog); report !== undefined; report = deliver(catalog)) {
      reports++;
      expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(
        CATALOG_LIMITS.reportBytes,
      );
      expect(catalogReportSchema.safeParse(report).success).toBe(true);
      for (const kind of report.kinds) {
        expect(kind.attributes.length).toBeGreaterThan(0);
        delivered += kind.attributes.length;
      }
    }
    expect(delivered).toBe(expected);
    // 500 attributes would fit two reports by count; bytes are what split them.
    expect(reports).toBeGreaterThan(2);
  });

  it('never reports the privateAttributes list itself, nor a name evaluation could not read', () => {
    const catalog = new ContextCatalog();
    catalog.observe({ key: 'u1', privateAttributes: ['x'], ['n'.repeat(65)]: 'v' });
    expect(deliver(catalog)?.kinds[0]?.attributes).toEqual([{ name: 'key', types: ['string'] }]);
  });

  it('only ever builds reports the server takes, and never sends a private value', () => {
    const scalar = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc.double(),
      fc.boolean(),
      fc.constant(null),
    );
    const value = fc.oneof(scalar, fc.array(fc.oneof(fc.string(), fc.integer()), { maxLength: 4 }));
    const names = fc.constantFrom('plan', 'email', 'seats', 'tags', 'key2', 'country');
    const attrs = fc
      .tuple(
        fc.string({ minLength: 1, maxLength: 8 }),
        fc.dictionary(names, value),
        fc.subarray(['email', 'plan']),
      )
      .map(([key, rest, priv]) => ({
        ...rest,
        key,
        ...(priv.length > 0 ? { privateAttributes: priv } : {}),
      }));
    const context = fc.oneof(
      attrs,
      fc
        .dictionary(fc.constantFrom('user', 'organization', 'device'), attrs, {
          minKeys: 1,
        })
        .map((kinds) => ({ kind: 'multi', ...kinds })),
    );
    fc.assert(
      fc.property(
        fc.array(context, { maxLength: 30 }),
        fc.subarray(['seats', 'country']),
        (contexts, sdkPrivate) => {
          const catalog = new ContextCatalog({ privateAttributes: sdkPrivate, maxContexts: 50 });
          const privateValues = new Set<unknown>();
          for (const c of contexts) {
            catalog.observe(c);
            const kinds = 'kind' in c && c.kind === 'multi' ? Object.values(c).slice(1) : [c];
            for (const k of kinds as Record<string, unknown>[]) {
              const listed = (k.privateAttributes as string[] | undefined) ?? [];
              for (const name of [...listed, ...sdkPrivate]) {
                if (name in k && name !== 'key') privateValues.add(JSON.stringify(k[name]));
              }
            }
          }
          for (let report = deliver(catalog); report !== undefined; report = deliver(catalog)) {
            expect(catalogReportSchema.safeParse(report).success).toBe(true);
            for (const kind of report.kinds) {
              for (const a of kind.attributes) {
                if (a.private === true) expect(a.samples).toBeUndefined();
                if (['email', 'plan', ...sdkPrivate].includes(a.name) && a.samples) {
                  // Only attributes no context marked private may carry values.
                  for (const s of a.samples) {
                    expect(privateValues.has(JSON.stringify(s)) && a.private).toBeFalsy();
                  }
                }
              }
            }
          }
        },
      ),
    );
  });
});

describe('catalogReportSchema', () => {
  const ok = { kinds: [{ kind: 'user', attributes: [{ name: 'plan', types: ['string'] }] }] };

  it('takes a report and refuses one that breaks the rules', () => {
    expect(catalogReportSchema.safeParse(ok).success).toBe(true);
    const bad: unknown[] = [
      { kinds: [] },
      { kinds: [{ kind: 'multi', attributes: [{ name: 'a', types: ['string'] }] }] },
      { kinds: [{ kind: 'user', attributes: [] }] },
      { kinds: [{ kind: 'user', attributes: [{ name: 'a', types: [] }] }] },
      { kinds: [{ kind: 'user', attributes: [{ name: 'a', types: ['date'] }] }] },
      { kinds: [{ kind: 'user', attributes: [{ name: 'a', types: ['string', 'string'] }] }] },
      {
        kinds: [
          {
            kind: 'user',
            attributes: [{ name: 'a', types: ['string'], samples: ['x'], private: true }],
          },
        ],
      },
      {
        kinds: [{ kind: 'user', attributes: [{ name: 'key', types: ['string'], samples: ['u'] }] }],
      },
      {
        kinds: [{ kind: 'user', attributes: [{ name: 'privateAttributes', types: ['list'] }] }],
      },
      {
        kinds: [{ kind: 'user', attributes: [{ name: 'a', types: ['string'], samples: [''] }] }],
      },
      {
        kinds: [
          {
            kind: 'user',
            attributes: [
              { name: 'a', types: ['string'] },
              { name: 'a', types: ['number'] },
            ],
          },
        ],
      },
      { kinds: [ok.kinds[0], ok.kinds[0]] },
      { ...ok, extra: true },
      {
        kinds: Array.from({ length: 3 }, (_, k) => ({
          kind: `k${k}`,
          attributes: Array.from({ length: 100 }, (_, i) => ({ name: `a${i}`, types: ['string'] })),
        })),
      },
    ];
    for (const b of bad) expect(catalogReportSchema.safeParse(b).success).toBe(false);
  });
});
