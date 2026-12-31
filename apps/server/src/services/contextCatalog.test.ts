import type { CatalogReport } from '@flagship/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, type Client } from '../../test/session.js';
import { createLogger } from '../log.js';
import { createMetrics } from '../metrics.js';
import {
  CATALOG_SAMPLES,
  ContextCatalogQueue,
  contextCatalogWriter,
  pruneContextCatalog,
  type CatalogRow,
  type ContextCatalogView,
} from './contextCatalog.js';

let t: TestApp;
let admin: Client;
let serverKey: string;
let clientKey: string;
let developmentKey: string;
let offset = 0;
const now = () => new Date(Date.now() + offset);

const P = '/api/projects/default';
const CATALOG = `${P}/environments/production/context-catalog`;
const QUEUE_LIMIT = 8;

const send = (body: unknown, key = serverKey, query = '') =>
  t.app.server.inject({
    method: 'POST',
    url: `/sdk/v1/contexts${query}`,
    headers: query === '' ? { authorization: `Bearer ${key}` } : {},
    payload: body as Record<string, unknown>,
  });

async function catalog(url = CATALOG): Promise<ContextCatalogView> {
  const res = await admin.request('GET', url);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/** The catalog without the timestamps, which depend on the clock. */
async function shape(url = CATALOG) {
  return (await catalog(url)).kinds.map((k) => ({
    kind: k.kind,
    attributes: k.attributes.map(({ firstSeenAt: _f, lastSeenAt: _l, ...a }) => a),
  }));
}

async function counted(result: string): Promise<number> {
  const res = await t.app.server.inject({ url: '/metrics', remoteAddress: '127.0.0.1' });
  const m = new RegExp(
    `flagship_context_catalog_attributes_total\\{result="${result}"\\} (\\d+)`,
  ).exec(res.body);
  return m === null ? 0 : Number(m[1]);
}

async function environmentId(key: string): Promise<string> {
  const env = await t.db
    .selectFrom('environments')
    .select('id')
    .where('key', '=', key)
    .executeTakeFirstOrThrow();
  return env.id;
}

const report = (kinds: CatalogReport['kinds']): CatalogReport => ({ kinds });

beforeAll(async () => {
  t = await testApp(
    {
      bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
      eventsQueueLimit: QUEUE_LIMIT,
      eventsFlushMs: 3_600_000,
    },
    { now },
  );
  admin = await signIn(t.app.server, 'root@example.com');
  const keys = `${P}/environments/production/api-keys`;
  serverKey = (await admin.request('POST', keys, { kind: 'server', name: 'svc' })).json().secret;
  clientKey = (await admin.request('POST', keys, { kind: 'client', name: 'web' })).json().secret;
  developmentKey = (
    await admin.request('POST', `${P}/environments/development/api-keys`, {
      kind: 'server',
      name: 'stg',
    })
  ).json().secret;
});
afterAll(() => t.close());

beforeEach(async () => {
  offset = 0;
  await t.app.contexts.flush();
  await t.db.deleteFrom('context_attributes').execute();
});

describe('POST /sdk/v1/contexts', () => {
  it('takes a report from a server key, or a client key in the query, and lists it at once', async () => {
    const accepted = await counted('accepted');
    const res = await send(
      report([
        {
          kind: 'user',
          attributes: [
            { name: 'key', types: ['string'] },
            { name: 'plan', types: ['string'], samples: ['pro', 'free'] },
            { name: 'email', types: ['string'], private: true },
          ],
        },
      ]),
    );
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ accepted: 3 });
    const beacon = await send(
      report([
        {
          kind: 'organization',
          attributes: [{ name: 'seats', types: ['number'], samples: [250] }],
        },
      ]),
      clientKey,
      `?key=${clientKey}`,
    );
    expect(beacon.statusCode, beacon.body).toBe(202);
    expect(await counted('accepted')).toBe(accepted + 4);

    const expected = [
      {
        kind: 'user',
        attributes: [
          { name: 'key', types: ['string'], samples: [], private: false },
          { name: 'email', types: ['string'], samples: [], private: true },
          { name: 'plan', types: ['string'], samples: ['pro', 'free'], private: false },
        ],
      },
      {
        kind: 'organization',
        attributes: [{ name: 'seats', types: ['number'], samples: [250], private: false }],
      },
    ];
    // Held, not written yet.
    expect(await t.db.selectFrom('context_attributes').selectAll().execute()).toEqual([]);
    expect(await shape()).toEqual(expected);
    await t.app.contexts.flush();
    expect(t.app.contexts.size).toBe(0);
    expect(await shape()).toEqual(expected);
    const view = await catalog();
    expect(Date.parse(view.kinds[0]?.attributes[0]?.lastSeenAt ?? '')).toBeGreaterThan(0);
  });

  it('refuses requests without a valid key, and bodies that are not reports', async () => {
    const ok = report([{ kind: 'user', attributes: [{ name: 'plan', types: ['string'] }] }]);
    expect((await send(ok, 'fss_nope')).statusCode).toBe(401);
    for (const bad of [
      {},
      { kinds: [] },
      report([{ kind: 'multi', attributes: [{ name: 'a', types: ['string'] }] }]),
      report([
        {
          kind: 'user',
          attributes: [{ name: 'a', types: ['string'], samples: ['x'], private: true }],
        },
      ]),
      report([
        { kind: 'user', attributes: [{ name: 'key', types: ['string'], samples: ['u-1'] }] },
      ]),
    ]) {
      const res = await send(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.code).toBe('invalid_argument');
    }
    expect(t.app.contexts.size).toBe(0);
  });

  it('keeps each environment’s catalog apart', async () => {
    await send(report([{ kind: 'user', attributes: [{ name: 'prod', types: ['boolean'] }] }]));
    await send(
      report([{ kind: 'user', attributes: [{ name: 'dev', types: ['boolean'] }] }]),
      developmentKey,
    );
    await t.app.contexts.flush();
    expect((await shape()).flatMap((k) => k.attributes.map((a) => a.name))).toEqual(['prod']);
    const dev = await shape(`${P}/environments/development/context-catalog`);
    expect(dev.flatMap((k) => k.attributes.map((a) => a.name))).toEqual(['dev']);
  });

  it('refuses a whole report that would overfill the queue, with Retry-After', async () => {
    const attrs = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}`, types: ['string' as const] }));
    expect((await send(report([{ kind: 'user', attributes: attrs('a', 6) }]))).statusCode).toBe(
      202,
    );
    const refused = await counted('refused');
    const full = await send(report([{ kind: 'user', attributes: attrs('b', 3) }]));
    expect(full.statusCode).toBe(429);
    expect(full.headers['retry-after']).toBe('5');
    expect(await counted('refused')).toBe(refused + 3);
    // Attributes already held take no more room.
    expect((await send(report([{ kind: 'user', attributes: attrs('a', 6) }]))).statusCode).toBe(
      202,
    );
    expect(t.app.contexts.size).toBe(6);
    await t.app.contexts.flush();
    expect((await send(report([{ kind: 'user', attributes: attrs('b', 3) }]))).statusCode).toBe(
      202,
    );
  });
});

describe('the stored catalog', () => {
  it('unions types, keeps the oldest ten distinct samples, and only moves last seen forward', async () => {
    const samples = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => `v${from + i}`);
    await send(
      report([
        { kind: 'user', attributes: [{ name: 'plan', types: ['string'], samples: samples(0, 5) }] },
      ]),
    );
    await t.app.contexts.flush();
    offset = 60_000;
    await send(
      report([
        {
          kind: 'user',
          attributes: [
            { name: 'plan', types: ['number'], samples: [...samples(3, 2), 1, '1', true] },
          ],
        },
      ]),
    );
    await t.app.contexts.flush();
    await send(
      report([
        {
          kind: 'user',
          attributes: [{ name: 'plan', types: ['string'], samples: samples(20, 5) }],
        },
      ]),
    );
    await t.app.contexts.flush();
    const [row] = await t.db.selectFrom('context_attributes').selectAll().execute();
    expect(row?.types).toEqual(['number', 'string']);
    expect(row?.samples).toEqual([...samples(0, 5), 1, '1', true, 'v20', 'v21']);
    expect(row?.samples).toHaveLength(CATALOG_SAMPLES);
    expect(row && row.last_seen_at.getTime() - row.first_seen_at.getTime()).toBeGreaterThanOrEqual(
      60_000,
    );
    const view = await catalog();
    expect(view.kinds[0]?.attributes[0]?.types).toEqual(['string', 'number']);

    // A late flush from a server with an older report doesn't move last seen back.
    const write = contextCatalogWriter(t.db);
    await write([
      {
        environmentId: await environmentId('production'),
        kind: 'user',
        name: 'plan',
        types: new Set(['boolean']),
        samples: new Map(),
        private: false,
        seenAt: new Date(Date.now() - 86_400_000),
      },
    ]);
    const [after] = await t.db.selectFrom('context_attributes').selectAll().execute();
    expect(after?.last_seen_at).toEqual(row?.last_seen_at);
    expect(after?.types).toEqual(['boolean', 'number', 'string']);
  });

  it('forgets every sample of an attribute once any SDK reports it private, and takes no more', async () => {
    await send(
      report([
        {
          kind: 'user',
          attributes: [{ name: 'email', types: ['string'], samples: ['a@example.com'] }],
        },
      ]),
    );
    await t.app.contexts.flush();
    expect((await shape())[0]?.attributes[0]?.samples).toEqual(['a@example.com']);
    await send(
      report([{ kind: 'user', attributes: [{ name: 'email', types: ['string'], private: true }] }]),
    );
    // Merged with what is held, before and after the flush.
    expect((await shape())[0]?.attributes[0]).toEqual({
      name: 'email',
      types: ['string'],
      samples: [],
      private: true,
    });
    await t.app.contexts.flush();
    await send(
      report([
        {
          kind: 'user',
          attributes: [{ name: 'email', types: ['string'], samples: ['b@example.com'] }],
        },
      ]),
    );
    expect((await shape())[0]?.attributes[0]?.samples).toEqual([]);
    await t.app.contexts.flush();
    const rows = await t.db.selectFrom('context_attributes').selectAll().execute();
    expect(rows.map((r) => [r.private, r.samples])).toEqual([[true, []]]);
    expect(JSON.stringify(await catalog())).not.toContain('@example.com');
  });

  it('holds at most the bound of attributes per environment, still updating those it has', async () => {
    const env = await environmentId('production');
    const write = contextCatalogWriter(t.db, 3);
    const row = (name: string, sample: string): CatalogRow => ({
      environmentId: env,
      kind: 'user',
      name,
      types: new Set(['string']),
      samples: new Map([[`string:${sample}`, sample]]),
      private: false,
      seenAt: new Date(),
    });
    expect(await write([row('a', '1'), row('b', '1')])).toBe(0);
    expect(await write([row('a', '2'), row('c', '1'), row('d', '1'), row('e', '1')])).toBe(2);
    expect(await write([row('f', '1')])).toBe(1);
    const rows = await t.db
      .selectFrom('context_attributes')
      .select(['name', 'samples'])
      .orderBy('name')
      .execute();
    expect(rows).toEqual([
      { name: 'a', samples: ['1', '2'] },
      { name: 'b', samples: ['1'] },
      { name: 'c', samples: ['1'] },
    ]);
  });

  it('counts the attributes left out past the bound', async () => {
    const metrics = createMetrics();
    const q = new ContextCatalogQueue({
      write: async () => 4,
      limit: 10,
      flushMs: 60_000,
      metrics,
      logger: createLogger('fatal'),
      now: () => new Date(),
    });
    q.offer('env', report([{ kind: 'user', attributes: [{ name: 'a', types: ['string'] }] }]));
    await q.flush();
    expect(metrics.registry.render()).toContain(
      'flagship_context_catalog_attributes_total{result="dropped"} 4',
    );
  });

  it('prunes attributes nobody has reported within the retention', async () => {
    await send(report([{ kind: 'user', attributes: [{ name: 'old', types: ['string'] }] }]));
    await t.app.contexts.flush();
    const [row] = await t.db.selectFrom('context_attributes').selectAll().execute();
    const seen = row?.last_seen_at.getTime() ?? 0;
    const prune = pruneContextCatalog(t.db);
    expect(await prune(new Date(seen + 30 * 86_400_000 - 1000))).toBe(0);
    expect(await prune(new Date(seen + 30 * 86_400_000 + 1000))).toBe(1);
    expect(await shape()).toEqual([]);
  });

  it('needs a known project and environment', async () => {
    expect(
      (await admin.request('GET', `${P}/environments/nowhere/context-catalog`)).statusCode,
    ).toBe(404);
  });
});

describe('ContextCatalogQueue', () => {
  it('merges rows back after a failed write with anything reported meanwhile', async () => {
    const written: CatalogRow[][] = [];
    let fail = true;
    let release: () => void = () => undefined;
    const q = new ContextCatalogQueue({
      write: async (rows) => {
        if (fail) {
          await new Promise<void>((r) => {
            release = r;
          });
          throw new Error('down');
        }
        written.push(rows);
        return 0;
      },
      limit: 10,
      flushMs: 60_000,
      metrics: createMetrics(),
      logger: createLogger('fatal'),
      now: () => new Date('2030-01-01T00:00:00Z'),
    });
    q.offer(
      'env',
      report([
        {
          kind: 'user',
          attributes: [
            { name: 'plan', types: ['string'], samples: ['pro'] },
            { name: 'email', types: ['string'], samples: ['a@example.com'] },
            { name: 'seats', types: ['number'], samples: [1] },
          ],
        },
      ]),
    );
    const flushing = q.flush();
    await new Promise((r) => setTimeout(r, 0));
    q.offer(
      'env',
      report([
        {
          kind: 'user',
          attributes: [
            { name: 'plan', types: ['number'], samples: [3] },
            { name: 'email', types: ['string'], private: true },
          ],
        },
      ]),
    );
    release();
    await flushing;
    const held = new Map(q.pendingFor('env').map((r) => [r.name, r]));
    expect([...(held.get('plan')?.types ?? [])].sort()).toEqual(['number', 'string']);
    expect([...(held.get('plan')?.samples.values() ?? [])]).toEqual(['pro', 3]);
    expect(held.get('email')?.private).toBe(true);
    expect(held.get('email')?.samples.size).toBe(0);
    expect([...(held.get('seats')?.samples.values() ?? [])]).toEqual([1]);
    expect(q.pendingFor('other')).toEqual([]);

    // A private row that failed to write keeps the newer row private too.
    fail = true;
    const again = q.flush();
    await new Promise((r) => setTimeout(r, 0));
    q.offer(
      'env',
      report([
        { kind: 'user', attributes: [{ name: 'email', types: ['string'], samples: ['b@x.io'] }] },
      ]),
    );
    release();
    await again;
    const email = q.pendingFor('env').find((r) => r.name === 'email');
    expect(email?.private).toBe(true);
    expect(email?.samples.size).toBe(0);

    fail = false;
    await q.stop();
    expect(q.size).toBe(0);
    expect(
      written
        .flat()
        .map((r) => r.name)
        .sort(),
    ).toEqual(['email', 'plan', 'seats']);
  });

  it('keeps showing rows while a flush writes them', async () => {
    let release: () => void = () => undefined;
    const q = new ContextCatalogQueue({
      write: () =>
        new Promise<number>((r) => {
          release = () => {
            r(0);
          };
        }),
      limit: 10,
      flushMs: 60_000,
      metrics: createMetrics(),
      logger: createLogger('fatal'),
      now: () => new Date('2030-01-01T00:00:00Z'),
    });
    q.offer(
      'env',
      report([
        { kind: 'user', attributes: [{ name: 'plan', types: ['string'], samples: ['pro'] }] },
      ]),
    );
    const flushing = q.flush();
    await new Promise((r) => setTimeout(r, 0));
    // The write has the batch, and the table doesn't have it yet.
    expect(q.size).toBe(0);
    q.offer(
      'env',
      report([{ kind: 'user', attributes: [{ name: 'plan', types: ['number'], samples: [3] }] }]),
    );
    const held = () => q.pendingFor('env').map((r) => [r.name, [...r.types]]);
    // Both rows for the attribute: the listing merges them.
    expect(held()).toEqual([
      ['plan', ['string']],
      ['plan', ['number']],
    ]);
    expect(q.pendingFor('other')).toEqual([]);
    release();
    await flushing;
    expect(held()).toEqual([['plan', ['number']]]);
  });
});
