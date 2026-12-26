import { randomBytes } from 'node:crypto';
import { auditEntryHash } from '@flagship/core';
import { parsePublicKey, verifyAuditExport, type AuditVerification } from '@flagship/cli';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, type Client } from '../../test/session.js';
import { buildApp, type App } from '../app.js';
import { createDatabase, type Db } from '../db/database.js';
import { createLogger } from '../log.js';
import { recordAudit } from './audit.js';
import {
  auditChainHead,
  auditCheckpointJob,
  listAuditCheckpoints,
  parseAuditSigningKey,
  readAuditChain,
} from './auditChain.js';

/**
 * The audit chain against someone who can write to the database: each test
 * changes, removes or reorders rows inside a transaction, exports the chain
 * from that transaction as `flagship audit export` does, verifies it, and
 * rolls back. Then many writers on two instances at once, and a transaction
 * that commits long after it wrote, still make one linear chain in commit
 * order.
 */

let t: TestApp;
let admin: Client;
const key = parseAuditSigningKey(randomBytes(32).toString('base64'));
const publicKey = parsePublicKey(key.publicKey);

const P = '/api/projects/default';
const DAY = '2027-01-02';
/** The chain's length after setup, and the entry the day's checkpoint signed. */
let length: number;
let signed: number;

async function flag(client: Client, name: string) {
  const res = await client.request('POST', `${P}/flags`, { key: name, name, type: 'boolean' });
  expect(res.statusCode, res.body).toBe(201);
}

/** Drains the buses until every entry is linked; other files' transactions can hold them back. */
async function linked(...apps: App[]): Promise<void> {
  const start = Date.now();
  for (;;) {
    await Promise.all([t.app, ...apps].map((a) => a.events.drain()));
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

/** The export `flagship audit export` writes, read through `db`: head and checkpoints, then pages. */
async function exportFrom(db: Db): Promise<string> {
  const head = await auditChainHead(db);
  const checkpoints = await listAuditCheckpoints(db);
  const lines: unknown[] = [
    {
      type: 'header',
      format: 'flagship-audit',
      version: 1,
      exportedAt: new Date().toISOString(),
      server: 'test',
      head,
      key: { keyId: key.keyId, publicKey: key.publicKey },
    },
  ];
  let after = 0;
  for (;;) {
    const page = await readAuditChain(db, after, 4);
    for (const e of page.entries) lines.push({ type: 'entry', ...e });
    if (page.next === null) break;
    after = page.next;
  }
  for (const { at: _, ...c } of checkpoints) lines.push({ type: 'checkpoint', ...c });
  return lines.map((l) => JSON.stringify(l)).join('\n');
}

/** Verifies the export after `change`, which is rolled back. */
async function tampered(change: (trx: Db) => Promise<void>): Promise<AuditVerification> {
  const trx = await t.db.startTransaction().execute();
  try {
    await change(trx);
    return verifyAuditExport(await exportFrom(trx), [publicKey]);
  } finally {
    await trx.rollback().execute();
  }
}

async function idAt(db: Db, seq: number): Promise<number> {
  const row = await db
    .selectFrom('audit_log')
    .select('id')
    .where('chain_seq', '=', seq)
    .executeTakeFirstOrThrow();
  return row.id;
}

/** What an attacker without the key can do: relink every entry from `seq` on, and move the head. */
async function relinkFrom(db: Db, seq: number): Promise<void> {
  const { entries } = await readAuditChain(db, seq - 1, 10_000);
  let prev = entries[0]?.prev ?? '';
  for (const e of entries) {
    const hash = auditEntryHash(prev, e);
    await sql`UPDATE audit_log SET chain_prev = ${prev}, chain_hash = ${hash} WHERE id = ${e.id}`.execute(
      db,
    );
    prev = hash;
  }
  await sql`UPDATE audit_chain SET hash = ${prev} WHERE id = 1`.execute(db);
}

beforeAll(async () => {
  // The key signs only when a test runs the job, so housekeeping can't add a checkpoint.
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  admin = await signIn(t.app.server, 'root@example.com');
  for (let i = 0; i < 8; i++) await flag(admin, `before-${i}`);
  await linked();
  const job = auditCheckpointJob({ db: t.db, key, logger: t.logger });
  expect(await job(new Date(`${DAY}T12:00:00Z`))).toBe(1);
  signed = (await auditChainHead(t.db)).seq;
  for (let i = 0; i < 4; i++) await flag(admin, `after-${i}`);
  await linked();
  length = (await auditChainHead(t.db)).seq;
});
afterAll(() => t.close());

describe('an export of a tampered database', () => {
  it('verifies while nothing is touched', async () => {
    expect(signed).toBeGreaterThanOrEqual(8);
    expect(length).toBe(signed + 4);
    expect(await tampered(async () => {})).toMatchObject({
      ok: true,
      entries: length,
      checkpoints: { verified: 1, unsigned: 0, expired: 0 },
    });
  });

  it('finds a changed entry, its time included', async () => {
    const changed = await tampered(async (db) => {
      await sql`UPDATE audit_log SET after = '{"on":true}' WHERE chain_seq = 2`.execute(db);
    });
    expect(changed.broken).toEqual({
      line: 3,
      seq: 2,
      id: await idAt(t.db, 2),
      message: 'entry 2 does not match its hash: it was changed',
    });
    const retimed = await tampered(async (db) => {
      await sql`UPDATE audit_log SET created_at = created_at - interval '1 microsecond'
        WHERE chain_seq = 4`.execute(db);
    });
    expect(retimed.broken?.message).toBe('entry 4 does not match its hash: it was changed');
  });

  it('finds removed entries', async () => {
    const v = await tampered(async (db) => {
      await sql`DELETE FROM audit_log WHERE chain_seq IN (5, 6)`.execute(db);
    });
    expect(v.broken).toMatchObject({
      line: 6,
      seq: 7,
      id: await idAt(t.db, 7),
      message: 'entry 7 follows entry 4: 2 removed',
    });
  });

  it('finds reordered entries, by position or by time', async () => {
    const swapped = await tampered(async (db) => {
      await sql`UPDATE audit_log SET chain_seq = -1 WHERE chain_seq = 5`.execute(db);
      await sql`UPDATE audit_log SET chain_seq = 5 WHERE chain_seq = 6`.execute(db);
      await sql`UPDATE audit_log SET chain_seq = 6 WHERE chain_seq = -1`.execute(db);
    });
    expect(swapped.broken).toMatchObject({
      line: 6,
      seq: 5,
      id: await idAt(t.db, 6),
      message: 'entry 5 does not link to entry 4: the chain was changed at or before entry 4',
    });
    // Swapping two entries' times reorders them in the history, not in the chain.
    const times = await tampered(async (db) => {
      await sql`UPDATE audit_log AS a SET created_at = b.created_at
        FROM audit_log AS b
        WHERE (a.chain_seq, b.chain_seq) IN ((3, 9), (9, 3))`.execute(db);
    });
    expect(times.broken?.message).toBe('entry 3 does not match its hash: it was changed');
  });

  it('finds entries cut from the end, with the head moved back to hide it, by the checkpoint', async () => {
    const v = await tampered(async (db) => {
      await sql`DELETE FROM audit_log WHERE chain_seq > ${signed - 2}`.execute(db);
      await sql`UPDATE audit_chain SET seq = c.chain_seq, hash = c.chain_hash
        FROM audit_log AS c WHERE audit_chain.id = 1 AND c.chain_seq = ${signed - 2}`.execute(db);
    });
    expect(v.broken).toMatchObject({
      seq: signed,
      message: `the checkpoint of ${DAY} (entry ${signed}) is past the last entry, ${signed - 2}: entries were removed from the end`,
    });
  });

  it('finds entries cut from after the checkpoint by the head', async () => {
    const v = await tampered(async (db) => {
      await sql`DELETE FROM audit_log WHERE chain_seq > ${length - 2}`.execute(db);
    });
    expect(v.broken?.message).toBe(
      `the export ends at entry ${length - 2}, before the head ${length} it started at: entries were removed from the end`,
    );
  });

  it('finds the newest entry changed and rehashed in place by the head', async () => {
    const v = await tampered(async (db) => {
      await sql`UPDATE audit_log SET actor_name = 'mallory' WHERE chain_seq = ${length}`.execute(
        db,
      );
      const { entries } = await readAuditChain(db, length - 1, 1);
      const [e] = entries;
      if (e === undefined) throw new Error('no newest entry');
      await sql`UPDATE audit_log SET chain_hash = ${auditEntryHash(e.prev, e)}
        WHERE chain_seq = ${length}`.execute(db);
    });
    expect(v.broken).toMatchObject({
      line: length + 1,
      seq: length,
      message: `entry ${length} does not match the head the export started at: it was changed and rehashed`,
    });
  });

  it('finds a relinked chain that a checkpoint signed, however the checkpoint is changed to match', async () => {
    const relinked = await tampered(async (db) => {
      await sql`UPDATE audit_log SET reason = 'nothing to see' WHERE chain_seq = 3`.execute(db);
      await relinkFrom(db, 3);
    });
    expect(relinked.broken).toMatchObject({
      seq: signed,
      message: `the checkpoint of ${DAY} (entry ${signed}) does not match the entry's hash`,
    });
    const forged = await tampered(async (db) => {
      await sql`UPDATE audit_log SET reason = 'nothing to see' WHERE chain_seq = 3`.execute(db);
      await relinkFrom(db, 3);
      await sql`UPDATE audit_checkpoints SET hash = c.chain_hash
        FROM audit_log AS c WHERE c.chain_seq = audit_checkpoints.seq`.execute(db);
    });
    expect(forged.broken?.message).toBe(
      `the checkpoint of ${DAY} (entry ${signed}) has a bad signature`,
    );
  });

  it('cannot tell a chain relinked after the last checkpoint: that is what the next one is for', async () => {
    const v = await tampered(async (db) => {
      await sql`UPDATE audit_log SET reason = 'nothing to see' WHERE chain_seq = ${signed + 1}`.execute(
        db,
      );
      await relinkFrom(db, signed + 1);
    });
    expect(v.ok).toBe(true);
  });
});

describe('concurrent writers', () => {
  it('make one linear chain in commit order from two instances linking at once', async () => {
    const { db } = createDatabase({ url: t.url, maxConnections: 10 });
    const other = await buildApp({ config: t.config, db, logger: createLogger('silent') });
    try {
      const second = await signIn(other.server, 'root@example.com');
      const before = (await auditChainHead(t.db)).seq;
      const writing = { on: true };
      // Both instances drain their buses throughout, so their linkers race.
      const draining = (async () => {
        while (writing.on) await Promise.all([t.app.events.drain(), other.events.drain()]);
      })();
      await Promise.all(
        Array.from({ length: 40 }, (_, i) => flag(i % 2 === 0 ? admin : second, `burst-${i}`)),
      );
      writing.on = false;
      await draining;
      await linked(other);

      const rows = await t.db
        .selectFrom('audit_log')
        .select(['id', 'chain_seq', 'chain_prev', 'chain_hash'])
        .orderBy('chain_seq')
        .execute();
      expect(rows.length - before).toBeGreaterThanOrEqual(40);
      expect(rows.map((r) => r.chain_seq)).toEqual(rows.map((_, i) => i + 1));
      for (const [i, r] of rows.entries()) {
        if (i > 0) expect(r.chain_prev).toBe(rows[i - 1]?.chain_hash);
      }
      // The chain's order is the bus's: transaction id, then entry id.
      const busOrder = await t.db
        .selectFrom('audit_log')
        .select('id')
        .orderBy('tx')
        .orderBy('id')
        .execute();
      expect(rows.map((r) => r.id)).toEqual(busOrder.map((r) => r.id));
      expect((await auditChainHead(t.db)).hash).toBe(rows.at(-1)?.chain_hash);
      expect(verifyAuditExport(await exportFrom(t.db), [publicKey])).toMatchObject({
        ok: true,
        entries: rows.length,
      });
    } finally {
      await other.close();
      await db.destroy();
    }
  });

  it('link a transaction that commits late before the ones that started after it, its entries together', async () => {
    const actor = { id: null, name: 'slow job' };
    const slow = await t.db.startTransaction().execute();
    const slowIds: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        await recordAudit(slow, {
          projectId: null,
          actor,
          action: 'test.slow',
          targetType: 'job',
          targetKey: `slow-${i}`,
        });
      }
      const mine = await slow
        .selectFrom('audit_log')
        .select('id')
        .where('action', '=', 'test.slow')
        .orderBy('id')
        .execute();
      slowIds.push(...mine.map((r) => r.id));
      const before = (await auditChainHead(t.db)).seq;
      for (let i = 0; i < 5; i++) await flag(admin, `while-slow-${i}`);
      await t.app.events.drain();
      // Committed after the slow transaction began, so held back behind it.
      const held = await t.db
        .selectFrom('audit_log')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('target_key', 'like', 'while-slow-%')
        .where('chain_seq', 'is not', null)
        .executeTakeFirstOrThrow();
      expect(held.n).toBe(0);
      expect((await auditChainHead(t.db)).seq).toBe(before);
      await slow.commit().execute();
    } catch (err) {
      await slow.rollback().execute();
      throw err;
    }
    await linked();

    const rows = await t.db
      .selectFrom('audit_log')
      .select(['id', 'chain_seq', 'target_key'])
      .where((eb) =>
        eb.or([eb('action', '=', 'test.slow'), eb('target_key', 'like', 'while-slow-%')]),
      )
      .orderBy('chain_seq')
      .execute();
    expect(rows.map((r) => r.id).slice(0, 3)).toEqual(slowIds);
    const seqs = rows.map((r) => r.chain_seq ?? 0);
    expect(seqs[2]).toBe((seqs[0] ?? 0) + 2);
    expect(rows.slice(3).every((r) => r.target_key.startsWith('while-slow-'))).toBe(true);
    expect(verifyAuditExport(await exportFrom(t.db), [publicKey]).ok).toBe(true);
  });
});
