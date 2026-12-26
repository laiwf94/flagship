import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import {
  AUDIT_ENTRY_FIELDS,
  AUDIT_GENESIS,
  auditCheckpointText,
  auditEntryHash,
  type AuditCheckpoint,
  type ChainedAuditEntry,
  type Sha256Text,
} from '@flagship/core';

/**
 * Verifies an audit export: JSON lines written by `flagship audit export`.
 *
 * The first line is a header. Entry lines follow in chain order, then the
 * signed checkpoints. Each entry must follow the one before it (the next
 * sequence number, and the previous entry's hash as its `prev`) and hash to
 * its `hash`; each checkpoint must match the entry it names and, given the
 * public keys, carry a valid Ed25519 signature. Verification stops at the
 * first broken link and says where it is.
 */

export const AUDIT_EXPORT_FORMAT = 'flagship-audit';
export const AUDIT_EXPORT_VERSION = 1;

export interface AuditExportHeader {
  type: 'header';
  format: typeof AUDIT_EXPORT_FORMAT;
  version: typeof AUDIT_EXPORT_VERSION;
  exportedAt: string;
  server: string;
  /** The chain's head when the export started; the export reaches at least this far. */
  head: { seq: number; hash: string };
  /** The server's current signing key, for information; trust only a key you pinned. */
  key: { keyId: string; publicKey: string } | null;
}

export type AuditExportEntry = { type: 'entry' } & ChainedAuditEntry & {
    prev: string;
    hash: string;
  };
export type AuditExportCheckpoint = { type: 'checkpoint' } & AuditCheckpoint;

/** Where the chain broke: the first line that doesn't hold up. */
export interface BrokenLink {
  line: number;
  /** The entry's sequence number, or the checkpoint's. */
  seq: number | null;
  /** The audit entry's id, when the line is an entry. */
  id: number | null;
  message: string;
}

export interface AuditVerification {
  ok: boolean;
  entries: number;
  /** First and last sequence numbers in the export; null when it has no entries. */
  firstSeq: number | null;
  lastSeq: number | null;
  checkpoints: {
    /** Matched an entry, with a signature checked against a given key. */
    verified: number;
    /** Matched an entry; no key was given to check the signature. */
    unsigned: number;
    /** Name an entry older than the export's first, which retention has dropped. */
    expired: number;
  };
  broken: BrokenLink | null;
}

export class PublicKeyError extends Error {}

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32-byte key follows it. */
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

/** An Ed25519 public key from a PEM file's text, or the raw 32 bytes in base64. */
export function parsePublicKey(text: string): KeyObject {
  const value = text.trim();
  let key: KeyObject;
  try {
    if (value.includes('-----BEGIN')) {
      key = createPublicKey(value);
    } else {
      const raw = Buffer.from(value, 'base64');
      if (raw.length !== 32 || raw.toString('base64') !== value) {
        throw new PublicKeyError('must be a PEM public key or a base64 32-byte Ed25519 key');
      }
      key = createPublicKey({
        key: Buffer.concat([SPKI_ED25519, raw]),
        format: 'der',
        type: 'spki',
      });
    }
  } catch (err) {
    if (err instanceof PublicKeyError) throw err;
    throw new PublicKeyError(`is not a public key: ${(err as Error).message}`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new PublicKeyError(`must be an Ed25519 key, not ${key.asymmetricKeyType}`);
  }
  return key;
}

/** First 16 hex digits of SHA-256 over the raw public key, as checkpoints name it. */
export function publicKeyId(key: KeyObject): string {
  const raw = key.export({ format: 'der', type: 'spki' }).subarray(-32);
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

const nodeSha256: Sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest();

const HEX64 = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isSeq(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

/** Why an entry line isn't shaped like one, or null. */
function entryShapeError(v: Record<string, unknown>): string | null {
  if (!isSeq(v.seq)) return 'has no valid seq';
  if (typeof v.hash !== 'string' || !HEX64.test(v.hash)) return 'has no valid hash';
  if (typeof v.prev !== 'string' || !HEX64.test(v.prev)) return 'has no valid prev';
  for (const f of AUDIT_ENTRY_FIELDS) {
    if (!Object.hasOwn(v, f)) return `has no ${f}`;
  }
  return null;
}

function checkpointShapeError(v: Record<string, unknown>): string | null {
  if (typeof v.day !== 'string' || !DAY.test(v.day)) return 'has no valid day';
  if (!isSeq(v.seq)) return 'has no valid seq';
  if (typeof v.hash !== 'string' || !HEX64.test(v.hash)) return 'has no valid hash';
  if (typeof v.keyId !== 'string') return 'has no keyId';
  if (typeof v.signature !== 'string') return 'has no signature';
  return null;
}

export function verifyAuditExport(
  text: string,
  publicKeys: readonly KeyObject[] = [],
): AuditVerification {
  const keys = new Map(publicKeys.map((k) => [publicKeyId(k), k]));
  const result: AuditVerification = {
    ok: false,
    entries: 0,
    firstSeq: null,
    lastSeq: null,
    checkpoints: { verified: 0, unsigned: 0, expired: 0 },
    broken: null,
  };
  const fail = (line: number, seq: number | null, id: number | null, message: string) => {
    result.broken = { line, seq, id, message };
    return result;
  };

  const lines = text.split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  const parsed: Record<string, unknown>[] = [];
  for (const [i, raw] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return fail(i + 1, null, null, 'is not JSON');
    }
    if (!isRecord(value)) return fail(i + 1, null, null, 'is not a JSON object');
    parsed.push(value);
  }

  const header = parsed[0];
  if (
    header?.type !== 'header' ||
    header.format !== AUDIT_EXPORT_FORMAT ||
    header.version !== AUDIT_EXPORT_VERSION
  ) {
    return fail(
      1,
      null,
      null,
      `is not a ${AUDIT_EXPORT_FORMAT} version ${AUDIT_EXPORT_VERSION} header`,
    );
  }

  /** Hash of each entry by sequence number, for the checkpoints. */
  const hashes = new Map<number, string>();
  /** Line and audit entry id of each entry by sequence number, to name the head's entry. */
  const lineOf = new Map<number, number>();
  const idOf = new Map<number, number | null>();
  let last: { seq: number; hash: string } | null = null;
  let seenCheckpoint = false;
  for (let i = 1; i < parsed.length; i++) {
    const line = i + 1;
    const v = parsed[i] as Record<string, unknown>;
    if (v.type === 'entry') {
      const id = typeof v.id === 'number' ? v.id : null;
      const shape = entryShapeError(v);
      if (shape !== null) return fail(line, isSeq(v.seq) ? v.seq : null, id, `entry ${shape}`);
      const e = v as unknown as AuditExportEntry;
      if (seenCheckpoint) {
        return fail(line, e.seq, id, `entry ${e.seq} comes after the checkpoints`);
      }
      if (last === null) {
        if (e.seq === 1 && e.prev !== AUDIT_GENESIS) {
          return fail(line, e.seq, id, 'the first entry does not start from the genesis hash');
        }
      } else {
        if (e.seq !== last.seq + 1) {
          return fail(
            line,
            e.seq,
            id,
            e.seq > last.seq + 1
              ? `entry ${e.seq} follows entry ${last.seq}: ${e.seq - last.seq - 1} removed`
              : `entry ${e.seq} follows entry ${last.seq}: out of order`,
          );
        }
        if (e.prev !== last.hash) {
          return fail(
            line,
            e.seq,
            id,
            `entry ${e.seq} does not link to entry ${last.seq}: the chain was changed at or before entry ${last.seq}`,
          );
        }
      }
      if (auditEntryHash(e.prev, e, nodeSha256) !== e.hash) {
        return fail(line, e.seq, id, `entry ${e.seq} does not match its hash: it was changed`);
      }
      hashes.set(e.seq, e.hash);
      lineOf.set(e.seq, line);
      idOf.set(e.seq, id);
      result.entries += 1;
      result.firstSeq ??= e.seq;
      result.lastSeq = e.seq;
      last = { seq: e.seq, hash: e.hash };
    } else if (v.type === 'checkpoint') {
      seenCheckpoint = true;
      const shape = checkpointShapeError(v);
      if (shape !== null) {
        return fail(line, isSeq(v.seq) ? v.seq : null, null, `checkpoint ${shape}`);
      }
      const c = v as unknown as AuditExportCheckpoint;
      const what = `the checkpoint of ${c.day} (entry ${c.seq})`;
      if (result.firstSeq === null || c.seq < result.firstSeq) {
        result.checkpoints.expired += 1;
        continue;
      }
      if (result.lastSeq === null || c.seq > result.lastSeq) {
        return fail(
          line,
          c.seq,
          null,
          `${what} is past the last entry, ${result.lastSeq ?? 'none'}: entries were removed from the end`,
        );
      }
      if (hashes.get(c.seq) !== c.hash) {
        return fail(line, c.seq, null, `${what} does not match the entry's hash`);
      }
      if (keys.size === 0) {
        result.checkpoints.unsigned += 1;
        continue;
      }
      const key = keys.get(c.keyId);
      if (key === undefined) {
        return fail(line, c.seq, null, `${what} is signed by key ${c.keyId}, which was not given`);
      }
      const signed = verify(
        null,
        Buffer.from(auditCheckpointText(c), 'utf8'),
        key,
        Buffer.from(c.signature, 'base64'),
      );
      if (!signed) return fail(line, c.seq, null, `${what} has a bad signature`);
      result.checkpoints.verified += 1;
    } else {
      return fail(line, null, null, `has unknown type ${JSON.stringify(v.type)}`);
    }
  }
  const head = header.head;
  if (isRecord(head) && typeof head.seq === 'number' && head.seq > (result.lastSeq ?? 0)) {
    return fail(
      parsed.length,
      result.lastSeq,
      null,
      `the export ends at entry ${result.lastSeq ?? 'none'}, before the head ${head.seq} it started at: entries were removed from the end`,
    );
  }
  // The head is read in the transaction that last moved it, apart from the
  // entries: an entry changed and rehashed in place, with nothing after it to
  // link to it, still disagrees with the head.
  if (isRecord(head) && typeof head.seq === 'number' && typeof head.hash === 'string') {
    const at = hashes.get(head.seq);
    if (HEX64.test(head.hash) && at !== undefined && at !== head.hash) {
      return fail(
        lineOf.get(head.seq) ?? parsed.length,
        head.seq,
        idOf.get(head.seq) ?? null,
        `entry ${head.seq} does not match the head the export started at: it was changed and rehashed`,
      );
    }
  }
  result.ok = true;
  return result;
}
