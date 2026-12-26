import { canonicalJson, sha256Text, toHex, type Sha256Text } from './checksum.js';

/**
 * The audit chain's format, shared by the server that links entries and the
 * command line that verifies an export.
 *
 * Every audit entry gets a sequence number and a hash: SHA-256 of a version
 * line, the previous entry's hash and the entry's fields as canonical JSON
 * (RFC 8785, as the ruleset checksum uses).
 * Changing, removing or reordering any entry changes every hash after it.
 * A daily checkpoint signs one sequence number and its hash with Ed25519, so
 * the chain up to that point can't be rewritten without the signing key.
 */

/** The hash before the first entry. */
export const AUDIT_GENESIS = '0'.repeat(64);

const ENTRY_VERSION = 'flagship-audit-entry-v1';
const CHECKPOINT_VERSION = 'flagship-audit-checkpoint-v1';

/** One linked audit entry, as the export carries it. Every field is part of its hash. */
export interface ChainedAuditEntry {
  /** Position in the chain, from 1, without gaps. */
  seq: number;
  /** The entry's id in the audit log. */
  id: number;
  /** When it was written: UTC, microsecond precision, as Postgres stores it. */
  at: string;
  projectId: string | null;
  environmentId: string | null;
  actorId: string | null;
  actor: string;
  action: string;
  targetType: string;
  targetKey: string;
  reason: string | null;
  link: string | null;
  snapshot: string | null;
  before: unknown;
  after: unknown;
}

/** The fields that are hashed, in the order the export writes them. */
export const AUDIT_ENTRY_FIELDS = [
  'seq',
  'id',
  'at',
  'projectId',
  'environmentId',
  'actorId',
  'actor',
  'action',
  'targetType',
  'targetKey',
  'reason',
  'link',
  'snapshot',
  'before',
  'after',
] as const satisfies readonly (keyof ChainedAuditEntry)[];

/** A signed statement that the chain had `hash` at `seq` on `day`. */
export interface AuditCheckpoint {
  /** The UTC day it was made for, YYYY-MM-DD. */
  day: string;
  seq: number;
  hash: string;
  /** Which signing key: the first 16 hex digits of SHA-256 over its raw public key. */
  keyId: string;
  /** Ed25519 signature over `auditCheckpointText`, base64. */
  signature: string;
}

/** The text an entry's hash is taken over: version, previous hash, then the entry's fields. */
export function auditEntryText(prev: string, entry: ChainedAuditEntry): string {
  const fields: Record<string, unknown> = {};
  for (const f of AUDIT_ENTRY_FIELDS) fields[f] = entry[f] ?? null;
  return `${ENTRY_VERSION}\n${prev}\n${canonicalJson(fields)}`;
}

/** The entry's hash as 64 lowercase hex digits. Node callers pass `node:crypto` as `hash`. */
export function auditEntryHash(
  prev: string,
  entry: ChainedAuditEntry,
  hash: Sha256Text = sha256Text,
): string {
  return toHex(hash(auditEntryText(prev, entry)));
}

/** The text a checkpoint signs. */
export function auditCheckpointText(c: Pick<AuditCheckpoint, 'day' | 'seq' | 'hash'>): string {
  return `${CHECKPOINT_VERSION}\n${c.day}\n${c.seq}\n${c.hash}`;
}
