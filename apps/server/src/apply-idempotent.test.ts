import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminClient } from '@flagship/admin-client';
import { run, type Io } from '@flagship/cli';
import { stringifyYaml, type YamlValue } from '@flagship/core';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD } from '../test/session.js';

// Property: whatever the file says and whatever state an earlier file left
// behind, one apply makes the server match it, and applying the same file
// again writes nothing at all: no new versions and no audit entries.

let t: TestApp;
let root: AdminClient;
let env: Record<string, string>;
const dir = mkdtempSync(join(tmpdir(), 'flagship-idempotent-'));

async function cli(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    readStdin: async () => '',
    env: { FLAGSHIP_CONFIG: join(dir, 'config.json'), ...env },
    cwd: dir,
  };
  const status = await run(argv, io);
  return { status, stdout: out.join('\n'), stderr: err.join('\n') };
}

async function ok(argv: string[], doc: string) {
  const r = await cli(argv);
  if (r.status !== 0 || r.stderr !== '') {
    throw new Error(`flagship ${argv.join(' ')} exited ${r.status}: ${r.stderr}\n${doc}`);
  }
  return r;
}

async function auditCount(): Promise<number> {
  const r = await t.db
    .selectFrom('audit_log')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/** Every flag's metadata and targeting versions, to show a no-op apply wrote nothing. */
async function versions(): Promise<string> {
  const rows = await t.db
    .selectFrom('flags')
    .innerJoin('projects', 'projects.id', 'flags.project_id')
    .where('projects.key', '=', 'idem')
    .select(['flags.key'])
    .orderBy('flags.key')
    .execute();
  const out: unknown[] = [];
  for (const { key } of rows) {
    const f = (await root.getFlag({ path: { project: 'idem', flag: key } })) as {
      version: number;
      archived: boolean;
      environments: Record<string, { version: number }>;
    };
    out.push([
      key,
      f.version,
      f.archived,
      Object.entries(f.environments)
        .map(([e, x]) => `${e}@${x.version}`)
        .sort(),
    ]);
  }
  return JSON.stringify(out);
}

/** A flag's type can't change, so each key keeps one across the files. */
const TYPES = { alpha: 'boolean', beta: 'string', gamma: 'number', delta: 'json' } as const;
const KEYS = Object.keys(TYPES) as (keyof typeof TYPES)[];
const ENVIRONMENTS = ['development', 'production'] as const;

/** A rollout over `variants` whose weights add up to 100%. */
function rollout(variants: readonly string[]) {
  return fc
    .array(fc.integer({ min: 0, max: 100_000 }), {
      minLength: variants.length - 1,
      maxLength: variants.length - 1,
    })
    .map((cuts) => {
      const points = [0, ...cuts.sort((a, b) => a - b), 100_000];
      return {
        rollout: {
          variants: variants.map((variant, i) => ({
            variant,
            weight: (points[i + 1] ?? 0) - (points[i] ?? 0),
          })),
        },
      };
    });
}

function serve(variants: readonly string[]): fc.Arbitrary<YamlValue> {
  return fc.oneof(fc.constantFrom(...variants), rollout(variants));
}

const clause = fc.oneof(
  fc.record({
    attribute: fc.constantFrom('country', 'plan', 'email'),
    operator: fc.constantFrom('in', 'startsWith', 'endsWith', 'contains'),
    values: fc.uniqueArray(fc.constantFrom('gb', 'ie', 'pro', '@acme.com', 'x y', 'café'), {
      minLength: 1,
      maxLength: 3,
    }),
  }),
  fc.record({
    attribute: fc.constantFrom('country', 'plan'),
    operator: fc.constant('equals'),
    values: fc.tuple(fc.constantFrom('gb', 'pro', '')),
  }),
  fc.record({
    attribute: fc.constantFrom('age', 'seats'),
    operator: fc.constantFrom('lt', 'gte'),
    values: fc.tuple(fc.integer({ min: 0, max: 120 })),
  }),
  fc.record(
    {
      attribute: fc.constant('appVersion'),
      operator: fc.constantFrom('semverLt', 'semverGt'),
      values: fc.tuple(fc.constantFrom('1.2.3', '2.0.0')),
      negate: fc.boolean(),
    },
    { requiredKeys: ['attribute', 'operator', 'values'] },
  ),
);

function targeting(variants: readonly string[]): fc.Arbitrary<YamlValue> {
  return (
    fc
      .record(
        {
          enabled: fc.boolean(),
          offVariant: fc.constantFrom(...variants),
          rules: fc
            .array(
              fc.record({
                clauses: fc.array(clause, { minLength: 1, maxLength: 2 }),
                serve: serve(variants),
              }),
              { maxLength: 3 },
            )
            .map((rules) => rules.map((r, i) => ({ id: `r${i}`, ...r }))),
          fallthrough: serve(variants),
        },
        { requiredKeys: [] },
      )
      // The file refuses an enabled flag without a fallthrough.
      .map((x) =>
        x.enabled === true && x.fallthrough === undefined ? { ...x, fallthrough: variants[0] } : x,
      ) as fc.Arbitrary<YamlValue>
  );
}

const variantSets: Record<string, fc.Arbitrary<{ type: string; variants?: YamlValue[] }>> = {
  boolean: fc.constant({ type: 'boolean' }),
  string: fc
    .uniqueArray(fc.constantFrom('red', 'green', 'blue', 'amber'), { minLength: 2, maxLength: 4 })
    .map((keys) => ({ type: 'string', variants: keys.map((k) => ({ key: k, value: k })) })),
  number: fc
    .uniqueArray(fc.integer({ min: -5, max: 50 }), { minLength: 2, maxLength: 3 })
    .map((ns) => ({ type: 'number', variants: ns.map((n, i) => ({ key: `v${i}`, value: n })) })),
  json: fc.constant({
    type: 'json',
    variants: [
      { key: 'small', value: { limit: 10, tags: ['a'] } },
      { key: 'large', value: { limit: 1000, tags: [] } },
    ],
  }),
};

const flagEntry = (key: keyof typeof TYPES): fc.Arbitrary<YamlValue> =>
  variantSets[TYPES[key]]!.chain(({ type, variants }) => {
    const keys = variants ? variants.map((v) => (v as { key: string }).key) : ['on', 'off'];
    return fc
      .record(
        {
          name: fc.constantFrom('Checkout', 'Theme picker', 'Rate limit'),
          description: fc.constantFrom('', 'Managed in the repository', 'Ünïcode: ✓'),
          clientSide: fc.boolean(),
          // Both, since variants may change and an environment left alone
          // would still serve the old ones (apply rightly refuses that).
          environments: fc.record(
            Object.fromEntries(ENVIRONMENTS.map((e) => [e, targeting(keys)])),
          ),
        },
        { requiredKeys: ['environments'] },
      )
      .map((rest) => ({ ...rest, type, ...(variants ? { variants } : {}) }));
  });

const document = fc
  .uniqueArray(fc.constantFrom(...KEYS), { minLength: 1, maxLength: KEYS.length })
  .chain((keys) => fc.tuple(...keys.map((k) => flagEntry(k).map((f) => [k, f] as const))))
  .map((entries) =>
    stringifyYaml({ version: 1, project: 'idem', flags: Object.fromEntries(entries) }),
  );

beforeAll(async () => {
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  await t.app.server.listen({ host: '127.0.0.1', port: 0 });
  const { port } = t.app.server.server.address() as AddressInfo;
  const server = `http://127.0.0.1:${port}`;
  root = await AdminClient.login({ baseUrl: server }, 'root@example.com', PASSWORD);
  await root.createProject({ body: { key: 'idem', name: 'Idempotence' } });
  const token = (await root.createApiToken({
    body: {
      name: 'idempotence',
      scopes: ['flags:read', 'flags:write', 'projects:read', 'change-requests:read'],
      project: 'idem',
      expiresInDays: 1,
    },
  })) as { secret: string };
  env = { FLAGSHIP_SERVER: server, FLAGSHIP_TOKEN: token.secret };
});
afterAll(() => t.close());

describe('flagship apply is idempotent', () => {
  it('settles any sequence of generated files in one apply each, and a second apply writes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(document, { minLength: 1, maxLength: 3 }), async (docs) => {
        for (const doc of docs) {
          writeFileSync(join(dir, 'flags.yaml'), doc);
          await ok(['apply', '--prune'], doc);
          const settled = await ok(['plan', '--check', '--prune'], doc);
          expect(settled.stdout, doc).toContain('No changes.');
          const before = [await auditCount(), await versions()];
          const again = await ok(['apply', '--prune'], doc);
          expect(again.stdout, doc).toBe('Nothing to apply.');
          expect([await auditCount(), await versions()], doc).toEqual(before);
        }
      }),
      { numRuns: 12, seed: 20261130, endOnFailure: true },
    );
  });
});
