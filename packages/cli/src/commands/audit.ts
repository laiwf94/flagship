import { createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  AUDIT_EXPORT_FORMAT,
  AUDIT_EXPORT_VERSION,
  parsePublicKey,
  PublicKeyError,
  publicKeyId,
  verifyAuditExport,
  type AuditExportCheckpoint,
  type AuditExportEntry,
  type AuditExportHeader,
} from '../auditVerify.js';
import { int, str, strs, type Command, type Context } from '../command.js';
import { UsageError } from '../errors.js';

/** The exit status of `audit verify` when the export does not verify. */
export const BROKEN_STATUS = 1;

interface ChainPage {
  entries: Omit<AuditExportEntry, 'type'>[];
  next: number | null;
}

interface Checkpoints {
  head: { seq: number; hash: string };
  key: { keyId: string; publicKey: string } | null;
  checkpoints: (Omit<AuditExportCheckpoint, 'type'> & { at?: string })[];
}

/** The export's lines: header, every linked entry in chain order, then the checkpoints. */
async function exportLines(ctx: Context, pageSize: number): Promise<unknown[]> {
  // Checkpoints and head first: every entry they name is linked already, so
  // paging the chain afterwards reaches all of them.
  const cps = await ctx.call<Checkpoints>((c) => c.listAuditCheckpoints());
  const header: AuditExportHeader = {
    type: 'header',
    format: AUDIT_EXPORT_FORMAT,
    version: AUDIT_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    server: ctx.server(),
    head: cps.head,
    key: cps.key,
  };
  const lines: unknown[] = [header];
  let after = 0;
  for (;;) {
    const page = await ctx.call<ChainPage>((c) =>
      c.readAuditChain({ query: { after, limit: pageSize } }),
    );
    for (const e of page.entries) lines.push({ type: 'entry', ...e });
    if (page.next === null) break;
    after = page.next;
  }
  for (const c of cps.checkpoints) {
    lines.push({
      type: 'checkpoint',
      day: c.day,
      seq: c.seq,
      hash: c.hash,
      keyId: c.keyId,
      signature: c.signature,
    } satisfies AuditExportCheckpoint);
  }
  return lines;
}

const exportCommand: Command = {
  path: ['audit', 'export'],
  summary: 'Export the whole audit chain as JSON lines, for flagship audit verify',
  details: [
    'Needs an admin. Writes a header line, every linked audit entry of every project in',
    'chain order, then the signed daily checkpoints. Entries written in the last moment',
    'may not be linked yet and come in the next export.',
  ].join('\n'),
  options: {
    out: { type: 'string', value: 'PATH', description: 'Write it to this file instead of stdout' },
    'page-size': {
      type: 'string',
      value: 'N',
      description: 'Entries fetched per request (default 1000, at most 5000)',
    },
  },
  async run(ctx, values) {
    const lines = await exportLines(ctx, int(values, 'page-size', { min: 1, max: 5000 }) ?? 1000);
    const text = lines.map((l) => JSON.stringify(l)).join('\n');
    const out = str(values, 'out');
    if (out === undefined) return { json: lines, text };
    const path = resolve(ctx.io.cwd, out);
    await writeFile(path, `${text}\n`);
    const entries = lines.filter((l) => (l as { type: string }).type === 'entry').length;
    const checkpoints = lines.length - 1 - entries;
    return {
      json: { file: path, entries, checkpoints },
      text: `Exported ${entries} audit entries and ${checkpoints} checkpoints to ${out}.`,
    };
  },
};

async function readKeys(ctx: Context, paths: readonly string[]): Promise<KeyObject[]> {
  const keys: KeyObject[] = [];
  for (const p of paths) {
    let text: string;
    try {
      text = await readFile(resolve(ctx.io.cwd, p), 'utf8');
    } catch (e) {
      throw new UsageError(`can't read public key ${p}: ${(e as Error).message}`);
    }
    try {
      keys.push(parsePublicKey(text));
    } catch (e) {
      if (e instanceof PublicKeyError) throw new UsageError(`public key ${p} ${e.message}`);
      throw e;
    }
  }
  return keys;
}

const verifyCommand: Command = {
  path: ['audit', 'verify'],
  summary: 'Check an audit export: every entry linked and unchanged, every checkpoint signed',
  args: '<file>',
  arity: [1, 1],
  details: [
    'Reads an export from flagship audit export (a path, or - for stdin) and recomputes',
    'the chain. Stops at the first broken link: an entry changed, removed or out of order,',
    'or a checkpoint that does not match or is not signed by a given key. With no',
    `--public-key the checkpoints' signatures are not checked. Exit status ${BROKEN_STATUS} when broken.`,
  ].join('\n'),
  options: {
    'public-key': {
      type: 'string',
      multiple: true,
      value: 'FILE',
      description:
        'Ed25519 public key that signs checkpoints: PEM, or raw base64 (repeat after a rotation)',
    },
  },
  async run(ctx, values, args) {
    const keys = await readKeys(ctx, strs(values, 'public-key'));
    const source = args[0] as string;
    let text: string;
    if (source === '-') {
      text = await ctx.io.readStdin();
    } else {
      try {
        text = await readFile(resolve(ctx.io.cwd, source), 'utf8');
      } catch (e) {
        throw new UsageError(`can't read ${source}: ${(e as Error).message}`);
      }
    }
    const v = verifyAuditExport(text, keys);
    const range =
      v.firstSeq === null ? 'no entries' : `${v.entries} entries (${v.firstSeq} to ${v.lastSeq})`;
    if (v.broken !== null) {
      const b = v.broken;
      const at = b.id === null ? `line ${b.line}` : `line ${b.line} (audit entry ${b.id})`;
      return { json: v, text: `Broken at ${at}: ${b.message}.`, status: BROKEN_STATUS };
    }
    const cp = v.checkpoints;
    const notes = [
      keys.length === 0
        ? `${cp.unsigned} checkpoints match; signatures not checked (no --public-key)`
        : `${cp.verified} signed checkpoints verified`,
    ];
    if (cp.expired > 0) notes.push(`${cp.expired} older than the export's first entry`);
    if (v.firstSeq !== null && v.firstSeq > 1) {
      notes.push(`entries before ${v.firstSeq} have expired`);
    }
    return { json: v, text: `Intact: ${range}; ${notes.join('; ')}.` };
  },
};

const keygenCommand: Command = {
  path: ['audit', 'keygen'],
  summary: 'Make an Ed25519 key pair for signing audit checkpoints',
  details: [
    'Prints FLAGSHIP_AUDIT_SIGNING_KEY for the server (keep it secret) and the public key',
    'that flagship audit verify --public-key checks checkpoints with. --out also writes',
    'the public key as PEM.',
  ].join('\n'),
  options: {
    out: { type: 'string', value: 'PATH', description: 'Write the public key PEM to this file' },
  },
  async run(ctx, values) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    // The PKCS #8 encoding ends with the 32-byte seed.
    const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const keyId = publicKeyId(createPublicKey(privateKey));
    const out = str(values, 'out');
    if (out !== undefined) await writeFile(resolve(ctx.io.cwd, out), pem);
    const json = {
      signingKey: seed.toString('base64'),
      publicKey: raw.toString('base64'),
      publicKeyPem: pem,
      keyId,
    };
    return {
      json,
      text: [
        `FLAGSHIP_AUDIT_SIGNING_KEY=${json.signingKey}`,
        `# Public key ${keyId}${out === undefined ? '' : `, written to ${out}`}:`,
        pem.trimEnd(),
      ].join('\n'),
    };
  },
};

export const auditCommands: Command[] = [exportCommand, verifyCommand, keygenCommand];
