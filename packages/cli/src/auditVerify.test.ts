import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUDIT_GENESIS,
  auditCheckpointText,
  auditEntryHash,
  type ChainedAuditEntry,
} from '@flagship/core';
import { describe, expect, it } from 'vitest';
import { harness } from '../test/memory-io.js';
import { parsePublicKey, publicKeyId, verifyAuditExport } from './auditVerify.js';

const signer = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

type Line = Record<string, unknown>;

function entry(seq: number): ChainedAuditEntry {
  return {
    seq,
    id: 100 + seq,
    at: `2026-12-${String(10 + (seq % 18)).padStart(2, '0')}T08:00:00.${String(seq).padStart(6, '0')}Z`,
    projectId: '00000000-0000-4000-8000-000000000001',
    environmentId: seq % 2 === 0 ? '00000000-0000-4000-8000-000000000002' : null,
    actorId: null,
    actor: 'alice',
    action: 'flag.config.update',
    targetType: 'flag',
    targetKey: `flag-${seq}`,
    reason: seq === 3 ? 'INC-7' : null,
    link: null,
    snapshot: 'targeting',
    before: { on: false, rules: [] },
    after: { on: true, rules: [{ id: seq }] },
  };
}

/** An export of entries `from` to `to`, with checkpoints at `cps` signed by `key`. */
function exportOf(
  o: { from?: number; to?: number; cps?: number[]; key?: KeyObject; keyId?: string } = {},
): Line[] {
  const from = o.from ?? 1;
  const to = o.to ?? 10;
  const key = o.key ?? signer.privateKey;
  const keyId = o.keyId ?? publicKeyId(signer.publicKey);
  const lines: Line[] = [
    {
      type: 'header',
      format: 'flagship-audit',
      version: 1,
      exportedAt: '2026-12-26T00:00:00.000Z',
      server: 'http://flags.test',
      head: { seq: to, hash: AUDIT_GENESIS },
      key: null,
    },
  ];
  const hashes = new Map<number, string>();
  let prev = AUDIT_GENESIS;
  for (let seq = 1; seq <= to; seq++) {
    const e = entry(seq);
    const hash = auditEntryHash(prev, e);
    hashes.set(seq, hash);
    if (seq >= from) lines.push({ type: 'entry', ...e, prev, hash });
    prev = hash;
  }
  (lines[0] as { head: { hash: string } }).head.hash = prev;
  for (const [i, seq] of (o.cps ?? [4, 8]).entries()) {
    const day = `2026-12-${String(20 + i).padStart(2, '0')}`;
    const hash = hashes.get(seq) ?? AUDIT_GENESIS;
    const signature = sign(
      null,
      Buffer.from(auditCheckpointText({ day, seq, hash })),
      key,
    ).toString('base64');
    lines.push({ type: 'checkpoint', day, seq, hash, keyId, signature });
  }
  return lines;
}

const text = (lines: Line[]) => `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;

describe('verifyAuditExport', () => {
  it('accepts an intact export and checks every checkpoint signature', () => {
    const v = verifyAuditExport(text(exportOf()), [signer.publicKey]);
    expect(v).toEqual({
      ok: true,
      entries: 10,
      firstSeq: 1,
      lastSeq: 10,
      checkpoints: { verified: 2, unsigned: 0, expired: 0 },
      broken: null,
    });
    // Without keys the chain is still checked, and the checkpoints matched to it.
    expect(verifyAuditExport(text(exportOf())).checkpoints).toEqual({
      verified: 0,
      unsigned: 2,
      expired: 0,
    });
  });

  it('accepts an export that starts after retention dropped the oldest entries', () => {
    const v = verifyAuditExport(text(exportOf({ from: 6 })), [signer.publicKey]);
    expect(v).toMatchObject({ ok: true, entries: 5, firstSeq: 6, lastSeq: 10 });
    expect(v.checkpoints).toEqual({ verified: 1, unsigned: 0, expired: 1 });
  });

  it('finds a changed entry, even with its hash recomputed', () => {
    const lines = exportOf();
    const changed = lines[3] as Line;
    changed.actor = 'mallory';
    expect(verifyAuditExport(text(lines)).broken).toEqual({
      line: 4,
      seq: 3,
      id: 103,
      message: 'entry 3 does not match its hash: it was changed',
    });
    // Rehashing the changed entry breaks the next link instead.
    changed.hash = auditEntryHash(changed.prev as string, changed as unknown as ChainedAuditEntry);
    expect(verifyAuditExport(text(lines)).broken).toMatchObject({
      line: 5,
      seq: 4,
      message: 'entry 4 does not link to entry 3: the chain was changed at or before entry 3',
    });
  });

  it('finds the last entry changed and rehashed by the head the export started at', () => {
    const lines = exportOf({ cps: [] });
    const last = lines[10] as Line;
    last.after = { on: false };
    last.hash = auditEntryHash(last.prev as string, last as unknown as ChainedAuditEntry);
    expect(verifyAuditExport(text(lines)).broken).toEqual({
      line: 11,
      seq: 10,
      id: 110,
      message:
        'entry 10 does not match the head the export started at: it was changed and rehashed',
    });
    // A head behind the last entry, from an export that raced new entries, names an earlier one.
    const raced = exportOf({ cps: [] });
    const header = raced[0] as { head: { seq: number; hash: string } };
    header.head = { seq: 9, hash: (raced[9] as Line).hash as string };
    expect(verifyAuditExport(text(raced)).ok).toBe(true);
    header.head.hash = (raced[8] as Line).hash as string;
    expect(verifyAuditExport(text(raced)).broken).toMatchObject({ line: 10, seq: 9, id: 109 });
  });

  it('finds removed and reordered entries', () => {
    const removed = exportOf();
    removed.splice(5, 2);
    expect(verifyAuditExport(text(removed)).broken).toMatchObject({
      line: 6,
      seq: 7,
      message: 'entry 7 follows entry 4: 2 removed',
    });
    const swapped = exportOf();
    [swapped[3], swapped[4]] = [swapped[4] as Line, swapped[3] as Line];
    expect(verifyAuditExport(text(swapped)).broken).toMatchObject({
      line: 4,
      seq: 4,
      message: 'entry 4 follows entry 2: 1 removed',
    });
    expect(verifyAuditExport(text(swapped)).ok).toBe(false);
    const back = exportOf();
    back.splice(4, 0, back[2] as Line);
    expect(verifyAuditExport(text(back)).broken?.message).toBe(
      'entry 2 follows entry 3: out of order',
    );
  });

  it('finds a first entry that claims to start the chain but does not', () => {
    const lines = exportOf();
    (lines[1] as Line).prev = 'f'.repeat(64);
    expect(verifyAuditExport(text(lines)).broken?.message).toBe(
      'the first entry does not start from the genesis hash',
    );
  });

  it('finds entries cut from the end, by the checkpoints and by the header', () => {
    const cut = exportOf({ cps: [8] });
    cut.splice(8, 3);
    expect(verifyAuditExport(text(cut)).broken).toMatchObject({
      seq: 8,
      message:
        'the checkpoint of 2026-12-20 (entry 8) is past the last entry, 7: entries were removed from the end',
    });
    const noCheckpoints = exportOf({ cps: [] });
    noCheckpoints.splice(9, 2);
    expect(verifyAuditExport(text(noCheckpoints)).broken?.message).toBe(
      'the export ends at entry 8, before the head 10 it started at: entries were removed from the end',
    );
  });

  it('rejects a rewritten chain that a checkpoint signed before', () => {
    // Every hash recomputed from entry 2 on: the chain is consistent, but the checkpoint isn't.
    const lines = exportOf({ cps: [4] });
    let prev = (lines[1] as Line).hash as string;
    for (let i = 2; i <= 10; i++) {
      const l = lines[i] as Line;
      if (i === 2) l.reason = 'rewritten';
      l.prev = prev;
      l.hash = auditEntryHash(prev, l as unknown as ChainedAuditEntry);
      prev = l.hash as string;
    }
    expect(verifyAuditExport(text(lines)).broken?.message).toBe(
      "the checkpoint of 2026-12-20 (entry 4) does not match the entry's hash",
    );
  });

  it('rejects bad signatures and keys it was not given', () => {
    const forged = exportOf({ key: other.privateKey });
    expect(verifyAuditExport(text(forged), [signer.publicKey]).broken?.message).toBe(
      'the checkpoint of 2026-12-20 (entry 4) has a bad signature',
    );
    const unknown = exportOf({ key: other.privateKey, keyId: publicKeyId(other.publicKey) });
    expect(verifyAuditExport(text(unknown), [signer.publicKey]).broken?.message).toBe(
      `the checkpoint of 2026-12-20 (entry 4) is signed by key ${publicKeyId(other.publicKey)}, which was not given`,
    );
    // Both keys given, as after a rotation.
    expect(verifyAuditExport(text(unknown), [signer.publicKey, other.publicKey]).ok).toBe(true);
  });

  it('rejects malformed exports', () => {
    expect(verifyAuditExport('').broken?.message).toMatch(/header/);
    expect(verifyAuditExport('{"type":"entry"}').broken?.message).toMatch(/header/);
    const lines = exportOf();
    expect(verifyAuditExport(`${text(lines)}not json`).broken).toMatchObject({
      line: 14,
      message: 'is not JSON',
    });
    expect(verifyAuditExport(`${text(lines)}[1]`).broken?.message).toBe('is not a JSON object');
    expect(verifyAuditExport(`${text(lines)}{"type":"note"}`).broken?.message).toBe(
      'has unknown type "note"',
    );
    const late = exportOf();
    late.push(late[2] as Line);
    expect(verifyAuditExport(text(late)).broken?.message).toBe(
      'entry 2 comes after the checkpoints',
    );
    const noHash = exportOf();
    delete (noHash[2] as Line).hash;
    expect(verifyAuditExport(text(noHash)).broken?.message).toBe('entry has no valid hash');
    const noField = exportOf();
    delete (noField[2] as Line).targetKey;
    expect(verifyAuditExport(text(noField)).broken?.message).toBe('entry has no targetKey');
    const badCp = exportOf();
    (badCp[11] as Line).day = 'yesterday';
    expect(verifyAuditExport(text(badCp)).broken?.message).toBe('checkpoint has no valid day');
  });
});

describe('public keys', () => {
  it('read PEM and raw base64, and refuse anything else', () => {
    const pem = signer.publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const raw = signer.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const id = publicKeyId(signer.publicKey);
    expect(publicKeyId(parsePublicKey(pem))).toBe(id);
    expect(publicKeyId(parsePublicKey(`${raw.toString('base64')}\n`))).toBe(id);
    expect(() => parsePublicKey('c2hvcnQ=')).toThrow(/base64 32-byte/);
    expect(() =>
      parsePublicKey('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'),
    ).toThrow(/is not a public key/);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
    expect(() => parsePublicKey(rsa.export({ format: 'pem', type: 'spki' }).toString())).toThrow(
      /must be an Ed25519 key, not rsa/,
    );
  });
});

describe('flagship audit verify and keygen', () => {
  it('verify a file or stdin, with exit status 1 when broken', async () => {
    const { cli, dir } = harness();
    const pemFile = join(dir, 'audit.pub');
    writeFileSync(pemFile, signer.publicKey.export({ format: 'pem', type: 'spki' }).toString());
    writeFileSync(join(dir, 'audit.jsonl'), text(exportOf({ from: 3 })));
    const ok = await cli(['audit', 'verify', 'audit.jsonl', '--public-key', 'audit.pub']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe(
      'Intact: 8 entries (3 to 10); 2 signed checkpoints verified; entries before 3 have expired.',
    );
    const unsigned = await cli(['audit', 'verify', '-'], { stdin: text(exportOf()) });
    expect(unsigned.stdout).toBe(
      'Intact: 10 entries (1 to 10); 2 checkpoints match; signatures not checked (no --public-key).',
    );
    const lines = exportOf();
    (lines[5] as Line).after = { on: false };
    const broken = await cli(['audit', 'verify', '-', '--json'], { stdin: text(lines) });
    expect(broken.status).toBe(1);
    expect(broken.json()).toMatchObject({
      ok: false,
      broken: {
        line: 6,
        seq: 5,
        id: 105,
        message: 'entry 5 does not match its hash: it was changed',
      },
    });
    const brokenText = await cli(['audit', 'verify', '-'], { stdin: text(lines) });
    expect(brokenText.stdout).toBe(
      'Broken at line 6 (audit entry 105): entry 5 does not match its hash: it was changed.',
    );
    expect((await cli(['audit', 'verify', 'missing.jsonl'])).stderr).toMatch(/can't read missing/);
    writeFileSync(join(dir, 'bad.pub'), 'nope');
    expect(
      (await cli(['audit', 'verify', 'audit.jsonl', '--public-key', 'bad.pub'])).stderr,
    ).toMatch(/public key bad.pub must be a PEM/);
    expect(
      (await cli(['audit', 'verify', 'audit.jsonl', '--public-key', 'none.pub'])).stderr,
    ).toMatch(/can't read public key none.pub/);
  });

  it('keygen makes a signing key whose checkpoints verify with the public key it prints', async () => {
    const { cli, dir } = harness();
    const r = await cli(['audit', 'keygen', '--out', 'audit.pub', '--json']);
    expect(r.status, r.stderr).toBe(0);
    const k = r.json() as { signingKey: string; publicKey: string; keyId: string };
    expect(Buffer.from(k.signingKey, 'base64')).toHaveLength(32);
    const printed = await cli(['audit', 'keygen']);
    expect(printed.stdout).toMatch(
      /^FLAGSHIP_AUDIT_SIGNING_KEY=[A-Za-z0-9+/]{43}=\n# Public key [0-9a-f]{16}:\n-----BEGIN PUBLIC KEY-----/,
    );
    const privateKey = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.from(k.signingKey, 'base64'),
      ]),
      format: 'der',
      type: 'pkcs8',
    });
    const lines = exportOf({ key: privateKey, keyId: k.keyId });
    writeFileSync(join(dir, 'audit.jsonl'), text(lines));
    const ok = await cli(['audit', 'verify', 'audit.jsonl', '--public-key', 'audit.pub']);
    expect(ok.stdout).toMatch(/2 signed checkpoints verified/);
  });
});
