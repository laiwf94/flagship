import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AUDIT_GENESIS } from '@flagship/core';
import { parsePublicKey, verifyAuditExport } from '@flagship/cli';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, userWithRole, type Client } from '../../test/session.js';
import { loadConfig } from '../config.js';
import {
  auditChainHead,
  auditCheckpointJob,
  parseAuditSigningKey,
  type AuditSigningKey,
} from './auditChain.js';

let t: TestApp;
let admin: Client;
let viewer: Client;
let key: AuditSigningKey;

const P = '/api/projects/default';

async function flag(key: string) {
  const res = await admin.request('POST', `${P}/flags`, { key, name: key, type: 'boolean' });
  expect(res.statusCode, res.body).toBe(201);
}

/**
 * Drains the bus until every entry is linked. Other test files share the
 * Postgres server, and their running transactions can hold back the horizon
 * below which the bus reads.
 */
async function linked(): Promise<void> {
  const start = Date.now();
  for (;;) {
    await t.app.events.drain();
    const left = await t.db
      .selectFrom('audit_log')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('chain_seq', 'is', null)
      .executeTakeFirstOrThrow();
    if (left.n === 0) return;
    if (Date.now() - start > 10_000) throw new Error(`${left.n} entries not linked in time`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Every entry, in chain order. */
async function chainRows() {
  const rows = await t.db
    .selectFrom('audit_log')
    .select(['id', 'chain_seq', 'chain_prev', 'chain_hash'])
    .orderBy('chain_seq')
    .execute();
  return rows;
}

/** An export as `flagship audit export` writes it, read through the routes in small pages. */
async function exportText(client = admin): Promise<string> {
  const cps = await client.request('GET', '/api/audit/checkpoints');
  expect(cps.statusCode, cps.body).toBe(200);
  const c = cps.json<{
    head: { seq: number; hash: string };
    key: unknown;
    checkpoints: Record<string, unknown>[];
  }>();
  const lines: unknown[] = [
    {
      type: 'header',
      format: 'flagship-audit',
      version: 1,
      exportedAt: new Date().toISOString(),
      server: 'test',
      head: c.head,
      key: c.key,
    },
  ];
  let after = 0;
  for (;;) {
    const res = await client.request('GET', `/api/audit/chain?after=${after}&limit=3`);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json<{ entries: Record<string, unknown>[]; next: number | null }>();
    for (const e of page.entries) lines.push({ type: 'entry', ...e });
    if (page.next === null) break;
    after = page.next;
  }
  for (const cp of c.checkpoints) {
    const { at: _, ...rest } = cp;
    lines.push({ type: 'checkpoint', ...rest });
  }
  return lines.map((l) => JSON.stringify(l)).join('\n');
}

beforeAll(async () => {
  key = parseAuditSigningKey(randomBytes(32).toString('base64'));
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    auditSigningKey: key,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  viewer = await userWithRole(t.app.server, t.db, 'vera@example.com', 'viewer');
});
afterAll(() => t.close());

describe('linking', () => {
  it('links every entry after commit, gapless from 1, each to the one before', async () => {
    await flag('one');
    await flag('two');
    await linked();
    const rows = await chainRows();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    let prev = AUDIT_GENESIS;
    for (const [i, r] of rows.entries()) {
      expect(r.chain_seq).toBe(i + 1);
      expect(r.chain_prev).toBe(prev);
      expect(r.chain_hash).toMatch(/^[0-9a-f]{64}$/);
      prev = r.chain_hash as string;
    }
    expect(await auditChainHead(t.db)).toEqual({ seq: rows.length, hash: prev });
  });

  it('keeps the chain linear when many changes commit at once', async () => {
    const before = (await auditChainHead(t.db)).seq;
    await Promise.all(Array.from({ length: 24 }, (_, i) => flag(`burst-${i}`)));
    await linked();
    const rows = await chainRows();
    expect(rows.map((r) => r.chain_seq)).toEqual(rows.map((_, i) => i + 1));
    expect(rows.length - before).toBeGreaterThanOrEqual(24);
    expect(new Set(rows.map((r) => r.chain_prev)).size).toBe(rows.length);
    expect(verifyAuditExport(await exportText()).ok).toBe(true);
  });
});

describe('checkpoints', () => {
  it('sign the head once per UTC day, on whichever instance gets there first', async () => {
    await linked();
    const job = auditCheckpointJob({ db: t.db, key, logger: t.logger });
    const day = new Date('2027-01-02T10:00:00Z');
    const results = await Promise.all([job(day), job(day), job(day)]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await job(new Date('2027-01-02T23:59:59Z'))).toBe(0);
    await flag('after-first-checkpoint');
    await linked();
    expect(await job(new Date('2027-01-03T00:00:01Z'))).toBe(1);

    const res = await admin.request('GET', '/api/audit/checkpoints');
    const body = res.json<{
      head: { seq: number };
      key: { keyId: string; publicKey: string };
      checkpoints: { day: string; seq: number; keyId: string }[];
    }>();
    expect(body.key).toEqual({ keyId: key.keyId, publicKey: key.publicKey });
    const days = body.checkpoints.map((c) => c.day);
    expect(days.slice(-2)).toEqual(['2027-01-02', '2027-01-03']);
    const [first, second] = body.checkpoints.slice(-2);
    expect(second?.seq).toBeGreaterThan(first?.seq ?? Infinity);
    expect(second?.seq).toBe(body.head.seq);

    const v = verifyAuditExport(await exportText(), [parsePublicKey(key.publicKey)]);
    expect(v.broken).toBeNull();
    expect(v.checkpoints.verified).toBe(body.checkpoints.length);
  });

  it('makes nothing while the chain is empty', async () => {
    const empty = await testApp();
    try {
      await sql`UPDATE audit_chain SET seq = 0`.execute(empty.db);
      const job = auditCheckpointJob({ db: empty.db, key, logger: empty.logger });
      expect(await job(new Date('2027-01-02T10:00:00Z'))).toBe(0);
    } finally {
      await empty.close();
    }
  });
});

describe('the export routes', () => {
  it('are for admins everywhere only', async () => {
    expect((await viewer.request('GET', '/api/audit/chain')).statusCode).toBe(403);
    expect((await viewer.request('GET', '/api/audit/checkpoints')).statusCode).toBe(403);
    expect((await admin.request('GET', '/api/audit/chain?limit=0')).statusCode).toBe(400);
  });

  it('show a changed entry to the verifier as the first broken link', async () => {
    await linked();
    const victim = await t.db
      .selectFrom('audit_log')
      .select(['id', 'chain_seq'])
      .where('chain_seq', '=', 3)
      .executeTakeFirstOrThrow();
    await sql`UPDATE audit_log SET actor_name = 'mallory' WHERE id = ${victim.id}`.execute(t.db);
    const v = verifyAuditExport(await exportText());
    expect(v.broken).toMatchObject({
      seq: 3,
      id: victim.id,
      message: 'entry 3 does not match its hash: it was changed',
    });
  });
});

describe('FLAGSHIP_AUDIT_SIGNING_KEY', () => {
  const url = 'postgres://u:p@localhost:5432/flagship';

  it('takes a base64 seed or a PEM private key, and names the key by its public half', () => {
    const seed = randomBytes(32).toString('base64');
    const fromSeed = loadConfig({ FLAGSHIP_DATABASE_URL: url, FLAGSHIP_AUDIT_SIGNING_KEY: seed });
    expect(fromSeed.auditSigningKey?.keyId).toMatch(/^[0-9a-f]{16}$/);
    const pair = generateKeyPairSync('ed25519');
    const pem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const fromPem = parseAuditSigningKey(pem.replace(/\n/g, '\\n'));
    expect(fromPem.publicKey).toBe(
      pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
    );
    expect(loadConfig({ FLAGSHIP_DATABASE_URL: url }).auditSigningKey).toBeUndefined();
    expect(
      loadConfig({ FLAGSHIP_DATABASE_URL: url, FLAGSHIP_AUDIT_SIGNING_KEY: '' }).auditSigningKey,
    ).toBeUndefined();
  });

  it('refuses anything else', () => {
    const load = (v: string) =>
      loadConfig({ FLAGSHIP_DATABASE_URL: url, FLAGSHIP_AUDIT_SIGNING_KEY: v });
    expect(() => load('c2hvcnQ=')).toThrow(/FLAGSHIP_AUDIT_SIGNING_KEY: must be a base64 32-byte/);
    expect(() => load('-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----')).toThrow(
      /is not a private key/,
    );
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
    expect(() => load(rsa.export({ format: 'pem', type: 'pkcs8' }).toString())).toThrow(
      /must be an Ed25519 key, not rsa/,
    );
  });
});
