import { generateKeyPairSync, sign } from 'node:crypto';
import {
  AUDIT_ENTRY_FIELDS,
  AUDIT_GENESIS,
  auditCheckpointText,
  auditEntryHash,
  canonicalJson,
  type ChainedAuditEntry,
} from '@flagship/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { publicKeyId, verifyAuditExport } from './auditVerify.js';

/**
 * Properties of `flagship audit verify` over random chains and random
 * tampering: every change, removal and reordering is found, at the first line
 * it affects and never before it, and a chain relinked from some entry on
 * passes only when no checkpoint covers that entry.
 */

const signer = generateKeyPairSync('ed25519');
const keyId = publicKeyId(signer.publicKey);

type Entry = ChainedAuditEntry & { type: 'entry'; prev: string; hash: string };

/** Hashed fields other than seq; moving and removing cover seq. */
const FIELDS = AUDIT_ENTRY_FIELDS.filter((f) => f !== 'seq');

const fieldValue = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.dictionary(fc.string({ maxLength: 4 }), fc.oneof(fc.string({ maxLength: 4 }), fc.integer()), {
    maxKeys: 3,
  }),
);

const entryBody = fc.record({
  projectId: fc.option(fc.uuid(), { nil: null }),
  environmentId: fc.option(fc.uuid(), { nil: null }),
  actorId: fc.option(fc.uuid(), { nil: null }),
  actor: fc.string({ minLength: 1, maxLength: 10 }),
  action: fc.constantFrom('flag.create', 'flag.config.update', 'segment.update', 'user.update'),
  targetType: fc.constantFrom('flag', 'segment', 'user'),
  targetKey: fc.string({ minLength: 1, maxLength: 10 }),
  reason: fc.option(fc.string({ maxLength: 10 }), { nil: null }),
  link: fc.option(fc.webUrl(), { nil: null }),
  snapshot: fc.option(fc.constantFrom('targeting', 'flag'), { nil: null }),
  before: fc.option(fieldValue, { nil: null }),
  after: fc.option(fieldValue, { nil: null }),
});

interface Checkpoint {
  type: 'checkpoint';
  day: string;
  seq: number;
  hash: string;
  keyId: string;
  signature: string;
}

interface Chain {
  entries: Entry[];
  /** Signed over the chain as written, before any tampering; ascending. */
  cps: Checkpoint[];
}

/** Links entries from `from` (an index) on to the one before, as the server does. */
function relink(entries: Entry[], from: number): void {
  let prev = from === 0 ? AUDIT_GENESIS : (entries[from - 1] as Entry).hash;
  for (let i = from; i < entries.length; i++) {
    const e = entries[i] as Entry;
    e.prev = prev;
    e.hash = auditEntryHash(prev, e);
    prev = e.hash;
  }
}

const chain = fc
  .array(entryBody, { minLength: 3, maxLength: 24 })
  .chain((bodies) =>
    fc.record({
      bodies: fc.constant(bodies),
      cps: fc.uniqueArray(fc.integer({ min: 1, max: bodies.length }), { maxLength: 3 }),
    }),
  )
  .map(({ bodies, cps }): Chain => {
    const entries = bodies.map((b, i): Entry => ({
      type: 'entry',
      seq: i + 1,
      id: 1000 + i * 3,
      at: `2026-12-${String(1 + (i % 28)).padStart(2, '0')}T08:00:00.${String(i).padStart(6, '0')}Z`,
      ...b,
      prev: '',
      hash: '',
    }));
    relink(entries, 0);
    const signed = [...cps]
      .sort((a, b) => a - b)
      .map((seq, i): Checkpoint => {
        const day = `2027-01-${String(1 + i).padStart(2, '0')}`;
        const hash = (entries[seq - 1] as Entry).hash;
        const signature = sign(
          null,
          Buffer.from(auditCheckpointText({ day, seq, hash })),
          signer.privateKey,
        ).toString('base64');
        return { type: 'checkpoint', day, seq, hash, keyId, signature };
      });
    return { entries, cps: signed };
  });

/** The export's text; the header's head is the last entry unless given. */
function exportText(c: Chain, head?: { seq: number; hash: string }): string {
  const last = c.entries.at(-1) as Entry;
  const lines: unknown[] = [
    {
      type: 'header',
      format: 'flagship-audit',
      version: 1,
      exportedAt: '2026-12-31T00:00:00.000Z',
      server: 'http://flags.test',
      head: head ?? { seq: last.seq, hash: last.hash },
      key: null,
    },
    ...c.entries,
    ...c.cps,
  ];
  return lines.map((l) => JSON.stringify(l)).join('\n');
}

function copy(c: Chain): Chain {
  return { entries: c.entries.map((e) => structuredClone(e)), cps: c.cps };
}

const verifyWithKey = (text: string) => verifyAuditExport(text, [signer.publicKey]);

/** An index into the chain and a fraction to pick a second index with. */
const position = fc.record({ at: fc.nat(), to: fc.nat(), n: fc.integer({ min: 1, max: 5 }) });

describe('verifying a random export', () => {
  it('accepts every chain as written', () => {
    fc.assert(
      fc.property(chain, (c) => {
        const v = verifyWithKey(exportText(c));
        expect(v.broken).toBeNull();
        expect(v.entries).toBe(c.entries.length);
        expect(v.checkpoints.verified).toBe(c.cps.length);
      }),
    );
  });

  it('finds any changed field of any entry, at that entry', () => {
    fc.assert(
      fc.property(
        chain,
        fc.nat(),
        fc.constantFrom(...FIELDS),
        fieldValue,
        (original, at, field, value) => {
          const c = copy(original);
          const i = at % c.entries.length;
          const e = c.entries[i] as Entry & Record<string, unknown>;
          fc.pre(canonicalJson(e[field] ?? null) !== canonicalJson(value));
          (e as Record<string, unknown>)[field] = value;
          expect(verifyWithKey(exportText(c, headOf(original))).broken).toEqual({
            line: i + 2,
            seq: i + 1,
            id: typeof e.id === 'number' ? e.id : null,
            message: `entry ${i + 1} does not match its hash: it was changed`,
          });
        },
      ),
    );
  });

  it('finds an entry changed and rehashed at the entry after it, or at the head', () => {
    fc.assert(
      fc.property(chain, fc.nat(), fc.string({ maxLength: 8 }), (original, at, reason) => {
        const c = copy(original);
        const i = at % c.entries.length;
        const e = c.entries[i] as Entry;
        fc.pre(e.reason !== reason);
        e.reason = reason;
        e.hash = auditEntryHash(e.prev, e);
        const { broken } = verifyAuditExport(exportText(c, headOf(original)));
        const n = c.entries.length;
        if (i < n - 1) {
          expect(broken).toMatchObject({
            line: i + 3,
            seq: i + 2,
            message: `entry ${i + 2} does not link to entry ${i + 1}: the chain was changed at or before entry ${i + 1}`,
          });
        } else if (c.cps.some((cp) => cp.seq === n)) {
          // A checkpoint signed the last entry: it no longer matches.
          expect(broken).toMatchObject({ seq: n, message: /does not match the entry's hash$/ });
        } else {
          expect(broken).toMatchObject({
            line: i + 2,
            seq: i + 1,
            message: `entry ${i + 1} does not match the head the export started at: it was changed and rehashed`,
          });
        }
      }),
    );
  });

  it('finds removed entries where the gap is, or at the end', () => {
    fc.assert(
      fc.property(chain, position, (original, { at, n }) => {
        const c = copy(original);
        // Not from the very start: that is what retention does, and is allowed.
        const i = 1 + (at % (c.entries.length - 1));
        const k = Math.min(n, c.entries.length - i);
        c.entries.splice(i, k);
        const { broken } = verifyAuditExport(exportText(c, headOf(original)));
        if (i < c.entries.length) {
          // A gap in the middle shows before any checkpoint is read.
          expect(broken).toMatchObject({
            line: i + 2,
            seq: i + k + 1,
            message: `entry ${i + k + 1} follows entry ${i}: ${k} removed`,
          });
        } else if (c.cps.some((cp) => cp.seq > i)) {
          expect(broken?.message).toMatch(
            new RegExp(`is past the last entry, ${i}: entries were removed from the end$`),
          );
        } else {
          expect(broken?.message).toBe(
            `the export ends at entry ${i}, before the head ${original.entries.length} it started at: entries were removed from the end`,
          );
        }
      }),
    );
  });

  it('finds an entry moved anywhere, never before the first line that moved', () => {
    fc.assert(
      fc.property(chain, position, (original, { at, to }) => {
        const c = copy(original);
        const i = at % c.entries.length;
        const j = to % c.entries.length;
        fc.pre(i !== j);
        const [moved] = c.entries.splice(i, 1);
        c.entries.splice(j, 0, moved as Entry);
        const { ok, broken } = verifyAuditExport(exportText(c, headOf(original)));
        expect(ok).toBe(false);
        const first = Math.min(i, j) + 2;
        expect(broken?.line).toBeGreaterThanOrEqual(first);
        expect(broken?.line).toBeLessThanOrEqual(Math.max(i, j) + 2);
        expect(broken?.message).toMatch(/out of order|removed/);
      }),
    );
  });

  it('passes a chain relinked from an entry on only when no checkpoint covers that entry', () => {
    fc.assert(
      fc.property(chain, fc.nat(), (original, at) => {
        const c = copy(original);
        const i = at % c.entries.length;
        const e = c.entries[i] as Entry;
        e.actor = `${e.actor}!`;
        // Everything from the changed entry on, and the head, made to agree again.
        relink(c.entries, i);
        const v = verifyWithKey(exportText(c));
        const covered = c.cps.find((cp) => cp.seq >= i + 1)?.seq;
        if (covered === undefined) {
          expect(v.ok).toBe(true);
        } else {
          expect(v.broken?.seq).toBe(covered);
          expect(v.broken?.message).toMatch(
            /^the checkpoint of .* does not match the entry's hash$/,
          );
        }
      }),
    );
  });
});

/** The untouched chain's head, as the server read it before anything was changed. */
function headOf(c: Chain): { seq: number; hash: string } {
  const last = c.entries.at(-1) as Entry;
  return { seq: last.seq, hash: last.hash };
}
