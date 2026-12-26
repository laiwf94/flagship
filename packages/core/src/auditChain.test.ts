import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS,
  auditCheckpointText,
  auditEntryHash,
  auditEntryText,
  type ChainedAuditEntry,
} from './auditChain.js';
import type { Sha256Text } from './checksum.js';

const native: Sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest();

const entry: ChainedAuditEntry = {
  seq: 1,
  id: 41,
  at: '2026-12-26T10:15:00.123456Z',
  projectId: '00000000-0000-4000-8000-000000000001',
  environmentId: null,
  actorId: null,
  actor: 'alice',
  action: 'flag.create',
  targetType: 'flag',
  targetKey: 'checkout',
  reason: 'INC-7 ✓',
  link: null,
  snapshot: 'flag',
  before: null,
  after: { name: 'Checkout', variants: [true, false], b: 1, a: { z: 1, y: [2] } },
};

describe('audit entry hashes', () => {
  it('hash a version line, the previous hash and the fields as canonical JSON', () => {
    const text = auditEntryText(AUDIT_GENESIS, entry);
    const [version, prev, json] = text.split('\n');
    expect(version).toBe('flagship-audit-entry-v1');
    expect(prev).toBe(AUDIT_GENESIS);
    // Keys sorted at every level, so the order JSONB or a parser kept doesn't matter.
    expect(json).toBe(
      '{"action":"flag.create","actor":"alice","actorId":null,' +
        '"after":{"a":{"y":[2],"z":1},"b":1,"name":"Checkout","variants":[true,false]},' +
        '"at":"2026-12-26T10:15:00.123456Z","before":null,"environmentId":null,"id":41,' +
        '"link":null,"projectId":"00000000-0000-4000-8000-000000000001","reason":"INC-7 ✓",' +
        '"seq":1,"snapshot":"flag","targetKey":"checkout","targetType":"flag"}',
    );
    expect(auditEntryHash(AUDIT_GENESIS, entry)).toBe(
      createHash('sha256').update(text, 'utf8').digest('hex'),
    );
    expect(auditEntryHash(AUDIT_GENESIS, entry, native)).toBe(auditEntryHash(AUDIT_GENESIS, entry));
  });

  it('ignore key order and extra fields, but not any hashed byte', () => {
    const reordered = JSON.parse(
      JSON.stringify({
        ...entry,
        after: { b: 1, a: { y: [2], z: 1 }, variants: [true, false], name: 'Checkout' },
      }),
    ) as ChainedAuditEntry;
    const base = auditEntryHash(AUDIT_GENESIS, entry);
    expect(auditEntryHash(AUDIT_GENESIS, reordered)).toBe(base);
    expect(
      auditEntryHash(AUDIT_GENESIS, { ...entry, hash: 'x', type: 'entry' } as ChainedAuditEntry),
    ).toBe(base);
    // A missing field counts as null, as the server writes absent values.
    const { link: _, ...noLink } = entry;
    expect(auditEntryHash(AUDIT_GENESIS, noLink as ChainedAuditEntry)).toBe(base);

    const changes: Partial<ChainedAuditEntry>[] = [
      { seq: 2 },
      { id: 42 },
      { at: '2026-12-26T10:15:00.123457Z' },
      { actor: 'mallory' },
      { reason: 'INC-8 ✓' },
      { after: { ...(entry.after as object), b: 2 } },
      { before: {} },
      { snapshot: null },
    ];
    for (const c of changes) {
      expect(auditEntryHash(AUDIT_GENESIS, { ...entry, ...c }), JSON.stringify(c)).not.toBe(base);
    }
    expect(auditEntryHash(base, entry)).not.toBe(base);
  });
});

describe('checkpoints', () => {
  it('sign the day, the sequence number and the hash', () => {
    expect(auditCheckpointText({ day: '2026-12-26', seq: 1200, hash: AUDIT_GENESIS })).toBe(
      `flagship-audit-checkpoint-v1\n2026-12-26\n1200\n${AUDIT_GENESIS}`,
    );
  });
});
