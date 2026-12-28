import { loadCases, mismatch, type Observed } from '@flagship/conformance';
import { evaluationChecksum } from '@flagship/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, type Client } from '../../test/session.js';
import { seedRuleset } from '../../test/seed.js';

let t: TestApp;
let admin: Client;
let clientKey: string;
let serverKey: string;

const P = '/api/projects/default';

const evaluate = (key: string, body: unknown) =>
  t.app.server.inject({
    method: 'POST',
    url: '/sdk/v1/evaluate',
    headers: { authorization: `Bearer ${key}` },
    payload: body as object,
  });

async function keysFor(project: string, env: string) {
  const url = `/api/projects/${project}/environments/${env}/api-keys`;
  const client = (await admin.request('POST', url, { kind: 'client', name: 'web' })).json().secret;
  const server = (await admin.request('POST', url, { kind: 'server', name: 'svc' })).json().secret;
  return { client, server };
}

beforeAll(async () => {
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  admin = await signIn(t.app.server, 'root@example.com');
  ({ client: clientKey, server: serverKey } = await keysFor('default', 'production'));

  for (const [key, clientSide] of [
    ['web-banner', true],
    ['internal-tool', false],
  ] as const) {
    await admin.request('POST', `${P}/flags`, { key, name: key, type: 'boolean', clientSide });
  }
  await admin.request('POST', `${P}/environments/production/segments`, {
    key: 'secret-vip-list',
    name: 'VIPs',
    included: ['alice-the-vip'],
    excluded: [],
    rules: [],
  });
  const flag = (await admin.request('GET', `${P}/flags/web-banner`)).json();
  const res = await admin.request('PUT', `${P}/flags/web-banner/environments/production`, {
    version: flag.environments.production.version,
    enabled: true,
    offVariant: 'off',
    prerequisites: [],
    rules: [
      {
        id: 'vip-rule-id',
        clauses: [{ operator: 'inSegment', segments: ['secret-vip-list'] }],
        serve: { variant: 'on' },
      },
      {
        id: 'employees',
        clauses: [
          { attribute: 'email', operator: 'endsWith', values: ['@internal-domain.example'] },
        ],
        serve: { variant: 'on' },
      },
    ],
    fallthrough: { variant: 'off' },
  });
  expect(res.statusCode, res.body).toBe(200);
});
afterAll(() => t.close());

describe('POST /sdk/v1/evaluate', () => {
  it('returns values for client-side flags only, with nothing that reveals the rules', async () => {
    const res = await evaluate(clientKey, { context: { key: 'bob', email: 'bob@shop.example' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const body = res.json();
    const flags = { 'web-banner': { value: false, variant: 'off', reason: 'DEFAULT' } };
    expect(body).toEqual({
      version: expect.any(Number),
      protected: false,
      flags,
      checksum: evaluationChecksum(flags),
    });
    for (const secret of [
      'alice-the-vip',
      'secret-vip-list',
      'vip-rule-id',
      'employees',
      'internal-domain',
      'internal-tool',
      'clauses',
      'rollout',
    ]) {
      expect(res.body).not.toContain(secret);
    }
  });

  it('gives a member of a hidden segment the targeted value without saying why beyond the reason', async () => {
    const res = await evaluate(clientKey, { context: { key: 'alice-the-vip' } });
    expect(res.json().flags['web-banner']).toEqual({
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
    });
    expect(res.body.match(/alice-the-vip/g)).toBeNull();
  });

  it('lets server keys see every flag', async () => {
    const res = await evaluate(serverKey, { context: { key: 'bob' } });
    expect(Object.keys(res.json().flags).sort()).toEqual(['internal-tool', 'web-banner']);
  });

  it('validates the context', async () => {
    for (const body of [
      {},
      { context: {} },
      { context: { key: '' } },
      { context: { key: 'a', nested: { x: 1 } } },
      { context: { key: 'a', long: 'x'.repeat(2000) } },
      { context: { key: 'a' }, extra: true },
    ]) {
      expect((await evaluate(clientKey, body)).statusCode).toBe(400);
    }
    const huge = await evaluate(clientKey, { context: { key: 'a', blob: 'x'.repeat(70_000) } });
    expect(huge.statusCode).toBe(413);
    const anon = await t.app.server.inject({
      method: 'POST',
      url: '/sdk/v1/evaluate',
      payload: { context: { key: 'a' } },
    });
    expect(anon.statusCode).toBe(401);
  });

  it('validates multi-kind contexts and says which kind is wrong', async () => {
    const ok = await evaluate(clientKey, {
      context: { kind: 'multi', user: { key: 'bob' }, organization: { key: 'acme', seats: 40 } },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(Object.keys(ok.json().flags)).toEqual(['web-banner']);
    const details = async (context: unknown) => {
      const res = await evaluate(clientKey, { context });
      expect(res.statusCode).toBe(400);
      return res.json<{ error: { details: { path: string; message: string }[] } }>().error.details;
    };
    expect(
      await details({ kind: 'multi', user: { key: 'bob' }, organization: { seats: 4 } }),
    ).toEqual([
      {
        path: 'context.organization.key',
        message: 'key is required and must be a non-empty string',
      },
    ]);
    expect(await details({ kind: 'multi' })).toEqual([
      { path: 'context', message: 'a multi-kind context holds 1 to 10 kinds' },
    ]);
    expect(await details({ kind: 'multi', Org: { key: 'acme' } })).toMatchObject([
      { path: 'context.Org' },
    ]);
    expect(await details({ kind: 'multi', user: { key: 'bob', nested: { x: 1 } } })).toMatchObject([
      { path: 'context.user.nested' },
    ]);
  });

  it('never logs a multi-kind context', async () => {
    await evaluate(clientKey, {
      context: {
        kind: 'multi',
        user: { key: 'dana-private-id' },
        organization: { key: 'org-private' },
      },
    });
    const logs = t.logs.join('');
    expect(logs).not.toContain('dana-private-id');
    expect(logs).not.toContain('org-private');
  });

  it('never logs the context', async () => {
    await evaluate(clientKey, {
      context: { key: 'carol-private-id', email: 'carol@private.example' },
    });
    const logs = t.logs.join('');
    expect(logs).not.toContain('carol-private-id');
    expect(logs).not.toContain('carol@private.example');
  });
});

const cases = loadCases();

describe.each(cases)('conformance through HTTP: $name', ({ name, ruleset, tests }) => {
  let key: string;
  beforeAll(async () => {
    await seedRuleset(t.db, `conf-${name}`, ruleset, { clientSide: true });
    key = (await keysFor(`conf-${name}`, ruleset.environment)).client;
  });

  it.each(tests)('$name', async ({ flag, context, expect: expected }) => {
    const res = await evaluate(key, { context });
    expect(res.statusCode, res.body).toBe(200);
    const got = res.json().flags[flag] as Observed | undefined;
    const observed: Observed = got ?? { reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' };
    expect(mismatch(expected, observed)).toBeUndefined();
  });
});

describe('POST /sdk/v1/evaluate?since=&base= (answer deltas)', () => {
  const D = '/api/projects/deltas';
  let client: string;
  let server: string;
  let environmentId: string;

  type Answered = Record<string, { value?: unknown; variant?: string; reason: string }>;
  interface Full {
    version: number;
    flags: Answered;
    checksum: string;
  }
  interface DeltaBody {
    version: number;
    from: number;
    protected: boolean;
    changed: Answered;
    removed: string[];
    checksum: string;
  }

  /**
   * Waits until the server's snapshot cache holds the environment's committed
   * head. Admin writes reach the cache through LISTEN/NOTIFY after they
   * commit, so a request sent right after one can still be answered from the
   * version before it, which is fine for SDKs but not for these tests.
   */
  async function caughtUp(): Promise<void> {
    const { ruleset_version: head } = await t.db
      .selectFrom('environments')
      .select('ruleset_version')
      .where('id', '=', environmentId)
      .executeTakeFirstOrThrow();
    await vi.waitFor(async () => {
      expect((await t.app.cache.get(environmentId)).version).toBe(head);
    });
  }

  const ask = async (key: string, context: object, held?: Full) => {
    await caughtUp();
    return t.app.server.inject({
      method: 'POST',
      url: `/sdk/v1/evaluate${held === undefined ? '' : `?since=${held.version}&base=${held.checksum}`}`,
      headers: { authorization: `Bearer ${key}` },
      payload: { context },
    });
  };

  async function full(key: string, context: object): Promise<Full> {
    const res = await ask(key, context);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<Full>();
  }

  /** Asks for a delta from `held`, checks it rebuilds the full answer exactly, and returns it. */
  async function delta(key: string, context: object, held: Full): Promise<DeltaBody> {
    const res = await ask(key, context, held);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<DeltaBody>();
    expect(body.from, res.body).toBe(held.version);
    const merged = { ...held.flags, ...body.changed };
    for (const k of body.removed) Reflect.deleteProperty(merged, k);
    const now = await full(key, context);
    expect(evaluationChecksum(merged)).toBe(body.checksum);
    expect(body.checksum).toBe(now.checksum);
    expect(merged).toEqual(now.flags);
    expect(body.version).toBe(now.version);
    return body;
  }

  async function configure(flag: string, config: object): Promise<void> {
    const current = (await admin.request('GET', `${D}/flags/${flag}`)).json();
    const res = await admin.request('PUT', `${D}/flags/${flag}/environments/production`, {
      version: current.environments.production.version,
      enabled: true,
      offVariant: 'off',
      prerequisites: [],
      rules: [],
      fallthrough: { variant: 'off' },
      ...config,
    });
    expect(res.statusCode, res.body).toBe(200);
  }

  async function setClientSide(flag: string, clientSide: boolean): Promise<void> {
    const current = (await admin.request('GET', `${D}/flags/${flag}`)).json();
    const res = await admin.request('PUT', `${D}/flags/${flag}`, {
      version: current.version,
      clientSide,
    });
    expect(res.statusCode, res.body).toBe(200);
  }

  const answers = (kind: 'delta' | 'full') => t.app.metrics.evaluationAnswers.get({ kind });

  beforeAll(async () => {
    const project = await admin.request('POST', '/api/projects', {
      key: 'deltas',
      name: 'Deltas',
      environments: [{ key: 'production', name: 'Production' }],
    });
    expect(project.statusCode, project.body).toBe(201);
    ({ client, server } = await keysFor('deltas', 'production'));
    for (const [key, clientSide] of [
      ['base', true],
      ['dependent', true],
      ['beta-only', true],
      ['steady', true],
      ['hidden', false],
    ] as const) {
      const res = await admin.request('POST', `${D}/flags`, {
        key,
        name: key,
        type: 'boolean',
        clientSide,
      });
      expect(res.statusCode, res.body).toBe(201);
    }
    const seg = await admin.request('POST', `${D}/environments/production/segments`, {
      key: 'beta',
      name: 'Beta',
      included: ['ann'],
      excluded: [],
      rules: [],
    });
    expect(seg.statusCode, seg.body).toBe(201);
    await configure('dependent', {
      prerequisites: [{ flag: 'base', variant: 'on' }],
      fallthrough: { variant: 'on' },
    });
    await configure('beta-only', {
      rules: [
        {
          id: 'beta',
          clauses: [{ operator: 'inSegment', segments: ['beta'] }],
          serve: { variant: 'on' },
        },
      ],
    });
    environmentId = (
      await t.db
        .selectFrom('environments')
        .innerJoin('projects', 'projects.id', 'environments.project_id')
        .select('environments.id')
        .where('projects.key', '=', 'deltas')
        .executeTakeFirstOrThrow()
    ).id;
  });

  it('answers with an empty delta when nothing changed for this context', async () => {
    const held = await full(client, { key: 'bob' });
    const before = answers('delta');
    const body = await delta(client, { key: 'bob' }, held);
    expect(body).toEqual({
      version: held.version,
      from: held.version,
      protected: false,
      changed: {},
      removed: [],
      checksum: held.checksum,
    });
    expect(answers('delta')).toBe(before + 1);
  });

  it('sends only the flags whose answer changed, prerequisites followed', async () => {
    const held = await full(client, { key: 'bob' });
    await configure('base', { fallthrough: { variant: 'on' } });
    const body = await delta(client, { key: 'bob' }, held);
    expect(body.version).toBe(held.version + 1);
    expect(body.changed).toEqual({
      base: { value: true, variant: 'on', reason: 'DEFAULT' },
      dependent: { value: true, variant: 'on', reason: 'DEFAULT' },
    });
    expect(body.removed).toEqual([]);
  });

  it('sends nothing for a change that leaves this context answered the same', async () => {
    const held = await full(client, { key: 'bob' });
    await configure('base', {
      fallthrough: { variant: 'on' },
      rules: [
        {
          id: 'someone-else',
          clauses: [{ attribute: 'key', operator: 'equals', values: ['zoe'] }],
          serve: { variant: 'off' },
        },
      ],
    });
    const body = await delta(client, { key: 'bob' }, held);
    expect(body.version).toBe(held.version + 1);
    expect(body.changed).toEqual({});
  });

  it('follows segment changes to the flags that target them, for members only', async () => {
    const carol = await full(client, { key: 'carol' });
    const dave = await full(client, { key: 'dave' });
    const seg = (await admin.request('GET', `${D}/environments/production/segments/beta`)).json();
    const res = await admin.request('PUT', `${D}/environments/production/segments/beta`, {
      version: seg.version,
      name: 'Beta',
      included: ['ann', 'carol'],
      excluded: [],
      rules: [],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await delta(client, { key: 'carol' }, carol)).changed).toEqual({
      'beta-only': { value: true, variant: 'on', reason: 'TARGETING_MATCH' },
    });
    expect((await delta(client, { key: 'dave' }, dave)).changed).toEqual({});
  });

  it('adds and removes flags as client visibility changes, across several versions', async () => {
    const held = await full(client, { key: 'bob' });
    expect(Object.keys(held.flags)).not.toContain('hidden');
    await setClientSide('hidden', true);
    await setClientSide('steady', false);
    const body = await delta(client, { key: 'bob' }, held);
    expect(body.version).toBe(held.version + 2);
    expect(body.changed).toEqual({ hidden: { value: false, variant: 'off', reason: 'DISABLED' } });
    expect(body.removed).toEqual(['steady']);

    // A server key saw `steady` all along: nothing changed for it there.
    const asServer = await full(server, { key: 'bob' });
    await setClientSide('steady', true);
    expect(await delta(server, { key: 'bob' }, asServer)).toMatchObject({
      changed: {},
      removed: [],
    });
  });

  it('removes an archived flag', async () => {
    const held = await full(server, { key: 'bob' });
    const lone = await admin.request('POST', `${D}/flags`, {
      key: 'short-lived',
      name: 'short-lived',
      type: 'boolean',
      clientSide: true,
    });
    expect(lone.statusCode, lone.body).toBe(201);
    const added = await delta(server, { key: 'bob' }, held);
    expect(Object.keys(added.changed)).toEqual(['short-lived']);
    const withIt = await full(server, { key: 'bob' });
    const archived = await admin.request('POST', `${D}/flags/short-lived/archive`, {
      version: lone.json().version,
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(await delta(server, { key: 'bob' }, withIt)).toMatchObject({
      changed: {},
      removed: ['short-lived'],
    });
  });

  it('answers in full when the held answer is not what this server gave for this context', async () => {
    const bob = await full(client, { key: 'bob' });
    const ann = await full(client, { key: 'ann' });
    expect(ann.checksum).not.toBe(bob.checksum);
    await configure('steady', { fallthrough: { variant: 'on' } });
    const fullBefore = answers('full');
    // Bob's answer offered for Ann, and a made-up checksum.
    for (const [context, held] of [
      [{ key: 'ann' }, bob],
      [{ key: 'bob' }, { ...bob, checksum: 'f'.repeat(64) }],
    ] as const) {
      const res = await ask(client, context, held);
      expect(res.statusCode).toBe(200);
      const body = res.json<Full & { from?: number }>();
      expect(body.from).toBeUndefined();
      expect(evaluationChecksum(body.flags)).toBe(body.checksum);
    }
    expect(answers('full')).toBe(fullBefore + 2);
  });

  it('answers in full when the old version is ahead, or no longer stored', async () => {
    const held = await full(client, { key: 'bob' });
    const ahead = await ask(
      client,
      { key: 'bob' },
      { ...held, version: held.version + 5, checksum: 'a'.repeat(64) },
    );
    expect(ahead.json()).toHaveProperty('flags');
    // Ahead with the same answer is still nothing to send.
    const same = await ask(client, { key: 'bob' }, { ...held, version: held.version + 5 });
    expect(same.json()).toMatchObject({ from: held.version + 5, changed: {}, removed: [] });

    // Bob's answer changes, so only the stored old version could tell what.
    await configure('base', { fallthrough: { variant: 'off' } });
    await t.db
      .deleteFrom('ruleset_snapshots')
      .where('environment_id', '=', environmentId)
      .where('version', '=', held.version)
      .execute();
    const pruned = await ask(client, { key: 'bob' }, held);
    expect(pruned.statusCode).toBe(200);
    expect(pruned.json(), pruned.body).toHaveProperty('flags');
    expect(pruned.json().version).toBe(held.version + 1);
  });

  it('refuses a malformed query', async () => {
    const held = await full(client, { key: 'bob' });
    for (const query of [
      `since=${held.version}`,
      `base=${held.checksum}`,
      `since=x&base=${held.checksum}`,
      `since=${held.version}&base=${held.checksum.toUpperCase()}`,
      `since=${held.version}&base=abc`,
      `since=${held.version}&base=${held.checksum}&extra=1`,
    ]) {
      const res = await t.app.server.inject({
        method: 'POST',
        url: `/sdk/v1/evaluate?${query}`,
        headers: { authorization: `Bearer ${client}` },
        payload: { context: { key: 'bob' } },
      });
      expect(res.statusCode, query).toBe(400);
    }
  });
});
