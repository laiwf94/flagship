import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';
import { openStream } from '../test/sse.js';
import { LATENCY_BUCKETS } from './metrics.js';

let t: TestApp;
let admin: Client;
let base: string;
let serverKey: string;
let clientKey: string;

const P = '/api/projects/default';

async function scrape(): Promise<string> {
  const res = await t.app.server.inject({ url: '/metrics', remoteAddress: '127.0.0.1' });
  expect(res.statusCode).toBe(200);
  return res.body;
}

/** Observations in one series of a histogram, from its `_count` line. */
function count(text: string, name: string, labels: string): number {
  const line = text.split('\n').find((l) => l.startsWith(`${name}_count{${labels}} `));
  return line === undefined ? 0 : Number(line.split(' ')[1]);
}

/** The cumulative bucket counts of one series, in bound order, ending with +Inf. */
function buckets(text: string, name: string, labels: string): number[] {
  return text
    .split('\n')
    .filter((l) => l.startsWith(`${name}_bucket{${labels},le="`))
    .map((l) => Number(l.split(' ')[1]));
}

const sdk = (url: string, key: string | undefined, payload: object) =>
  t.app.server.inject({
    method: 'POST',
    url,
    headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
    payload,
  });

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    eventsQueueLimit: 2,
    eventsFlushMs: 60_000,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  const keys = `${P}/environments/production/api-keys`;
  serverKey = (await admin.request('POST', keys, { kind: 'server', name: 'svc' })).json().secret;
  clientKey = (await admin.request('POST', keys, { kind: 'client', name: 'web' })).json().secret;
  const created = await admin.request('POST', `${P}/flags`, {
    key: 'timed',
    name: 'timed',
    type: 'boolean',
    clientSide: true,
  });
  expect(created.statusCode, created.body).toBe(201);
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
});
afterAll(() => t.close());

describe('latency histograms on /metrics', () => {
  it('times admin API calls by method and route', async () => {
    const name = 'flagship_admin_request_duration_seconds';
    const labels = 'method="GET",route="/api/projects/:project/flags/:flag"';
    const before = count(await scrape(), name, labels);
    for (let i = 0; i < 3; i++) {
      expect((await admin.request('GET', `${P}/flags/timed`)).statusCode).toBe(200);
    }
    const text = await scrape();
    expect(count(text, name, labels)).toBe(before + 3);
    const b = buckets(text, name, labels);
    expect(b).toHaveLength(LATENCY_BUCKETS.admin.length + 1);
    expect(b.at(-1)).toBe(before + 3);
    // Cumulative: never decreasing.
    for (let i = 1; i < b.length; i++) expect(b[i]).toBeGreaterThanOrEqual(b[i - 1] ?? 0);
    // Sign-in is an admin route too; SDK routes are not.
    expect(text).toContain(`${name}_count{method="POST",route="/api/session"} 1\n`);
    expect(text).not.toMatch(new RegExp(`^${name}_count\\{[^}]*/sdk/`, 'm'));
  });

  it('times evaluations by answer: full, delta and error', async () => {
    const name = 'flagship_evaluate_duration_seconds';
    const context = { context: { key: 'ada' } };
    const full = await sdk('/sdk/v1/evaluate', clientKey, context);
    expect(full.statusCode).toBe(200);
    const { version, checksum } = full.json<{ version: number; checksum: string }>();
    const delta = await sdk(
      `/sdk/v1/evaluate?since=${version}&base=${checksum}`,
      clientKey,
      context,
    );
    expect(delta.statusCode).toBe(200);
    expect(delta.json()).toMatchObject({ from: version, changed: {}, removed: [] });
    expect((await sdk('/sdk/v1/evaluate', undefined, context)).statusCode).toBe(401);
    expect((await sdk('/sdk/v1/evaluate', serverKey, { nope: 1 })).statusCode).toBe(400);
    const text = await scrape();
    expect(count(text, name, 'answer="full"')).toBe(1);
    expect(count(text, name, 'answer="delta"')).toBe(1);
    expect(count(text, name, 'answer="error"')).toBe(2);
    expect(buckets(text, name, 'answer="full"')).toHaveLength(LATENCY_BUCKETS.evaluate.length + 1);
  });

  it('times event ingestion by outcome, and each flush to Postgres', async () => {
    const name = 'flagship_ingest_duration_seconds';
    const at = Date.now();
    const accepted = await sdk('/sdk/v1/events', serverKey, {
      events: [{ flag: 'timed', variant: 'on', count: 3, at }],
    });
    expect(accepted.statusCode).toBe(202);
    // The queue holds two rows; three new ones don't fit and the batch is refused whole.
    const refused = await sdk('/sdk/v1/events', serverKey, {
      events: ['a', 'b', 'c'].map((variant) => ({ flag: 'timed', variant, count: 1, at })),
    });
    expect(refused.statusCode).toBe(429);
    expect((await sdk('/sdk/v1/events', serverKey, { events: [] })).statusCode).toBe(400);
    let text = await scrape();
    expect(count(text, name, 'result="accepted"')).toBe(1);
    expect(count(text, name, 'result="refused"')).toBe(1);
    expect(count(text, name, 'result="error"')).toBe(1);

    const flush = 'flagship_ingest_flush_duration_seconds';
    expect(count(text, flush, 'queue="exposures",result="ok"')).toBe(0);
    await t.app.exposures.flush();
    // An empty queue is not a flush.
    await t.app.experiments.flush();
    text = await scrape();
    expect(count(text, flush, 'queue="exposures",result="ok"')).toBe(1);
    expect(count(text, flush, 'queue="experiments",result="ok"')).toBe(0);
    const rows = await t.db.selectFrom('exposure_counts').select('count').execute();
    expect(rows.map((r) => r.count)).toEqual([3]);
  });

  it('times each fan-out from the change notification to the last stream write', async () => {
    const name = 'flagship_sse_fanout_duration_seconds';
    const s = await openStream(`${base}/sdk/v1/stream`, { authorization: `Bearer ${serverKey}` });
    try {
      await s.next((e) => e.event === 'put');
      const before = count(await scrape(), name, 'result="changes"');
      for (const enabled of [true, false]) {
        const res = await admin.request(
          'POST',
          `${P}/flags/timed/environments/production/kill-switch`,
          {
            enabled,
          },
        );
        expect(res.statusCode, res.body).toBe(200);
        await s.next((e) => e.event === 'patch');
      }
      // The patch is written before the histogram is updated.
      await vi.waitFor(async () => {
        expect(count(await scrape(), name, 'result="changes"')).toBe(before + 2);
      });
      const text = await scrape();
      const b = buckets(text, name, 'result="changes"');
      expect(b).toHaveLength(LATENCY_BUCKETS.fanOut.length + 1);
      // Two changes to one local stream land well inside the range.
      expect(b[LATENCY_BUCKETS.fanOut.indexOf(1)]).toBe(before + 2);
      // The stream itself is not a latency.
      expect(text).not.toMatch(/_bucket\{route="\/sdk\/v1\/stream"/);
    } finally {
      s.close();
    }
  });
});
