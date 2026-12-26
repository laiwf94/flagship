import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import {
  AUDIT_GENESIS,
  auditCheckpointText,
  auditEntryHash,
  type AuditCheckpoint,
  type ChainedAuditEntry,
  type Sha256Text,
} from '@flagship/core';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import type { Db } from '../db/database.js';
import type { DurableHandler } from '../events.js';

/**
 * The tamper-evident audit chain.
 *
 * Entries are written as before, inside the transaction that makes the
 * change. The `audit.chain` bus consumer then links them, in the order the
 * bus delivers events (commit order, see events.ts): each gets the next
 * sequence number and SHA-256 over the previous hash and its own fields
 * (`auditEntryHash` in @flagship/core). Linking after commit means no writer
 * waits on a chain-wide lock, and the consumer's row lock makes the chain
 * linear across any number of instances. An entry is linked within one bus
 * round of its commit.
 *
 * Once a day, when a signing key is set, a housekeeping turn signs the head
 * with Ed25519. Anyone who can write to the database can still rewrite the
 * entries after the last checkpoint and relink them, but not the ones before
 * it without the private key, which never goes to the database.
 */

export const AUDIT_CHAIN_CONSUMER = 'audit.chain';

const nodeSha256: Sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest();

/** An entry's exact time, microseconds included, as the chain hashes it. */
const EXACT_AT = sql<string>`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface EntryRow {
  id: number;
  exact_at: string;
  project_id: string | null;
  environment_id: string | null;
  actor_id: string | null;
  actor_name: string;
  action: string;
  target_type: string;
  target_key: string;
  reason: string | null;
  link: string | null;
  snapshot: string | null;
  before: unknown;
  after: unknown;
}

function chained(r: EntryRow, seq: number): ChainedAuditEntry {
  return {
    seq,
    id: r.id,
    at: r.exact_at,
    projectId: r.project_id,
    environmentId: r.environment_id,
    actorId: r.actor_id,
    actor: r.actor_name,
    action: r.action,
    targetType: r.target_type,
    targetKey: r.target_key,
    reason: r.reason,
    link: r.link,
    snapshot: r.snapshot,
    before: r.before ?? null,
    after: r.after ?? null,
  };
}

function entryColumns() {
  return [
    'id',
    EXACT_AT.as('exact_at'),
    'project_id',
    'environment_id',
    'actor_id',
    'actor_name',
    'action',
    'target_type',
    'target_key',
    'reason',
    'link',
    'snapshot',
    'before',
    'after',
  ] as const;
}

/**
 * The `audit.chain` consumer: links a batch of committed entries to the
 * head, in the order given, and moves the head, all in the transaction that
 * advances the consumer.
 */
export function auditChainLinker(): DurableHandler {
  return async (trx, events) => {
    const head = await trx
      .selectFrom('audit_chain')
      .select(['seq', 'hash'])
      .where('id', '=', 1)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const rows = await trx
      .selectFrom('audit_log')
      .select(entryColumns())
      .where(
        'id',
        'in',
        events.map((e) => e.id),
      )
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r as EntryRow]));
    let { seq, hash } = head;
    const ids: number[] = [];
    const seqs: number[] = [];
    const prevs: string[] = [];
    const hashes: string[] = [];
    for (const e of events) {
      // Gone only if retention dropped its month in the meantime: nothing to link.
      const row = byId.get(e.id);
      if (row === undefined) continue;
      seq += 1;
      prevs.push(hash);
      hash = auditEntryHash(hash, chained(row, seq), nodeSha256);
      ids.push(e.id);
      seqs.push(seq);
      hashes.push(hash);
    }
    if (ids.length === 0) return;
    await sql`
      UPDATE audit_log AS a SET chain_seq = v.seq, chain_prev = v.prev, chain_hash = v.hash
      FROM unnest(${ids}::bigint[], ${seqs}::bigint[], ${prevs}::text[], ${hashes}::text[])
        AS v (id, seq, prev, hash)
      WHERE a.id = v.id`.execute(trx);
    await trx
      .updateTable('audit_chain')
      .set({ seq, hash, updated_at: new Date() })
      .where('id', '=', 1)
      .execute();
  };
}

/** The chain's head: the last linked entry's sequence number and hash (0 and zeros when empty). */
export async function auditChainHead(db: Db): Promise<{ seq: number; hash: string }> {
  const head = await db
    .selectFrom('audit_chain')
    .select(['seq', 'hash'])
    .where('id', '=', 1)
    .executeTakeFirst();
  return head ?? { seq: 0, hash: AUDIT_GENESIS };
}

export interface ChainPage {
  entries: (ChainedAuditEntry & { prev: string; hash: string })[];
  /** Pass as `after` for the next page; null when this page reached the head. */
  next: number | null;
}

/**
 * Linked entries after sequence number `after`, in chain order. Entries not
 * linked yet are left out; they come once the consumer reaches them.
 */
export async function readAuditChain(db: Db, after: number, limit: number): Promise<ChainPage> {
  const rows = await db
    .selectFrom('audit_log')
    .select([...entryColumns(), 'chain_seq', 'chain_prev', 'chain_hash'])
    .where('chain_seq', 'is not', null)
    .where('chain_seq', '>', after)
    .orderBy('chain_seq')
    .limit(limit + 1)
    .execute();
  const page = rows.slice(0, limit);
  return {
    entries: page.map((r) => ({
      ...chained(r as EntryRow, r.chain_seq ?? 0),
      prev: r.chain_prev ?? '',
      hash: r.chain_hash ?? '',
    })),
    next: rows.length > limit ? (page.at(-1)?.chain_seq ?? null) : null,
  };
}

/** Every checkpoint, oldest first. */
export async function listAuditCheckpoints(db: Db): Promise<(AuditCheckpoint & { at: string })[]> {
  const rows = await db
    .selectFrom('audit_checkpoints')
    .select([
      sql<string>`to_char(day, 'YYYY-MM-DD')`.as('day'),
      'seq',
      'hash',
      'key_id',
      'signature',
      'created_at',
    ])
    .orderBy('day')
    .execute();
  return rows.map((r) => ({
    day: r.day,
    seq: r.seq,
    hash: r.hash,
    keyId: r.key_id,
    signature: r.signature,
    at: r.created_at.toISOString(),
  }));
}

/** An Ed25519 key that signs checkpoints, with the id checkpoints name it by. */
export interface AuditSigningKey {
  privateKey: KeyObject;
  /** The raw 32-byte public key, base64. */
  publicKey: string;
  keyId: string;
}

export class AuditKeyError extends Error {}

/** DER prefix of a PKCS #8 Ed25519 private key; the 32-byte seed follows it. */
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The raw public key from an Ed25519 public key's SPKI encoding (its last 32 bytes). */
export function rawPublicKey(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' }).subarray(-32);
}

/** First 16 hex digits of SHA-256 over the raw public key. */
export function auditKeyId(raw: Uint8Array): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * Reads FLAGSHIP_AUDIT_SIGNING_KEY: a base64 32-byte Ed25519 seed (what
 * `flagship audit keygen` prints) or a PKCS #8 PEM private key.
 */
export function parseAuditSigningKey(value: string): AuditSigningKey {
  let privateKey: KeyObject;
  try {
    if (value.includes('-----BEGIN')) {
      privateKey = createPrivateKey(value.replace(/\\n/g, '\n'));
    } else {
      const seed = Buffer.from(value.trim(), 'base64');
      if (seed.length !== 32 || seed.toString('base64') !== value.trim()) {
        throw new AuditKeyError(
          'must be a base64 32-byte Ed25519 seed (flagship audit keygen makes one) or a PEM private key',
        );
      }
      privateKey = createPrivateKey({
        key: Buffer.concat([PKCS8_ED25519, seed]),
        format: 'der',
        type: 'pkcs8',
      });
    }
  } catch (err) {
    if (err instanceof AuditKeyError) throw err;
    throw new AuditKeyError(`is not a private key: ${(err as Error).message}`);
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new AuditKeyError(`must be an Ed25519 key, not ${privateKey.asymmetricKeyType}`);
  }
  const raw = rawPublicKey(createPublicKey(privateKey));
  return { privateKey, publicKey: raw.toString('base64'), keyId: auditKeyId(raw) };
}

/** The UTC day of `at`, YYYY-MM-DD. */
function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Housekeeping: signs the chain's head once per UTC day. Every instance may
 * run it; the day's primary key lets the first one through. Returns 1 when
 * it made the day's checkpoint.
 */
export function auditCheckpointJob(o: {
  db: Db;
  key: AuditSigningKey;
  logger: Logger;
}): (now: Date) => Promise<number> {
  return async (now) => {
    const day = utcDay(now);
    const done = await o.db
      .selectFrom('audit_checkpoints')
      .select('seq')
      .where(sql<boolean>`day = ${day}::date`)
      .executeTakeFirst();
    if (done !== undefined) return 0;
    const head = await auditChainHead(o.db);
    if (head.seq === 0) return 0;
    const signature = sign(
      null,
      Buffer.from(auditCheckpointText({ day, seq: head.seq, hash: head.hash }), 'utf8'),
      o.key.privateKey,
    ).toString('base64');
    const inserted = await o.db
      .insertInto('audit_checkpoints')
      .values({ day, seq: head.seq, hash: head.hash, key_id: o.key.keyId, signature })
      .onConflict((oc) => oc.column('day').doNothing())
      .executeTakeFirst();
    const made = Number(inserted.numInsertedOrUpdatedRows ?? 0);
    if (made > 0) {
      o.logger.info({ day, seq: head.seq, keyId: o.key.keyId }, 'audit checkpoint signed');
    }
    return made;
  };
}
