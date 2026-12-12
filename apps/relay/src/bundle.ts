import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RulesetDigest, validateRuleset, type Ruleset } from '@flagship/core';
import type { KeyKind } from '@flagship/streaming';
import { z } from 'zod';
import { keyId, upstreamLookup, type KeyDetails } from './keys.js';

/**
 * Signed offline bundles: what a relay needs to answer SDKs before it has
 * reached the server once. A bundle holds each environment's ruleset (with
 * its checksum) and the SHA-256 of every SDK key it should accept, never the
 * keys themselves. It is signed with Ed25519 by whoever made it; the relay
 * holds only the public key, so a bundle it starts from can't have been
 * edited or made up on the relay's own disk.
 */

export const BUNDLE_FORMAT = 'flagship-relay-bundle/1';

/** How far a bundle's creation time may be ahead of the relay's clock. */
const CLOCK_SKEW_MS = 5 * 60_000;

export class BundleError extends Error {}

export interface BundleEnvironment {
  project: string;
  environment: string;
  protected: boolean;
  ruleset: Ruleset;
}

export interface BundleKey {
  /** SHA-256 of the key, hex. */
  keyId: string;
  kind: KeyKind;
  project: string;
  environment: string;
}

export interface BundleContents {
  createdAt: string;
  expiresAt: string;
  environments: BundleEnvironment[];
  keys: BundleKey[];
}

/** A verified bundle, ready for a relay to start from. */
export interface Bundle extends BundleContents {
  /** Key details by key ID, as the server would describe each key. */
  details: Map<string, KeyDetails>;
  /** Who signed it: the first 16 hex digits of the SHA-256 of the public key. */
  signer: string;
}

const name = z.string().min(1).max(200);

const contentsSchema = z.strictObject({
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  environments: z
    .array(
      z.strictObject({
        project: name,
        environment: name,
        protected: z.boolean(),
        ruleset: z.unknown(),
      }),
    )
    .max(10_000),
  keys: z
    .array(
      z.strictObject({
        keyId: z.string().regex(/^[0-9a-f]{64}$/),
        kind: z.enum(['server', 'client']),
        project: name,
        environment: name,
      }),
    )
    .max(1_000_000),
});

const fileSchema = z.strictObject({
  format: z.literal(BUNDLE_FORMAT),
  signer: z.string().regex(/^[0-9a-f]{16}$/),
  payload: z.base64(),
  signature: z.base64(),
});

// The fixed DER prefixes of an Ed25519 private key (PKCS #8) and public key (SPKI).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const rawKey = (text: string, what: string): Buffer => {
  const bytes = Buffer.from(text.trim(), 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== text.trim().replace(/=+$/, '')) {
    throw new BundleError(`${what} must be 32 bytes in base64url`);
  }
  return bytes;
};

/** An Ed25519 private key from its 32-byte seed in base64url. */
export function signingKey(text: string): KeyObject {
  const seed = rawKey(text, 'the signing key');
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** An Ed25519 public key from its 32 bytes in base64url. */
export function verifyingKey(text: string): KeyObject {
  const bytes = rawKey(text, 'the public key');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
}

const publicBytes = (key: KeyObject): Buffer =>
  (key.type === 'private' ? createPublicKey(key) : key)
    .export({ format: 'der', type: 'spki' })
    .subarray(SPKI_PREFIX.length);

const signerOf = (key: KeyObject): string =>
  createHash('sha256').update(publicBytes(key)).digest('hex').slice(0, 16);

/** A new key pair, both halves as 32 bytes in base64url. */
export function generateBundleKeys(): { signingKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_PREFIX.length);
  return {
    signingKey: seed.toString('base64url'),
    publicKey: publicBytes(publicKey).toString('base64url'),
  };
}

/** The bundle file's text: the contents as signed bytes, and the signature over exactly them. */
export function signBundle(contents: BundleContents, key: KeyObject): string {
  const payload = Buffer.from(JSON.stringify(contents), 'utf8');
  const signature = sign(null, payload, key);
  return `${JSON.stringify(
    {
      format: BUNDLE_FORMAT,
      signer: signerOf(key),
      payload: payload.toString('base64'),
      signature: signature.toString('base64'),
    },
    null,
    2,
  )}\n`;
}

const sha256 = (text: string): Uint8Array => createHash('sha256').update(text, 'utf8').digest();

/**
 * Checks a bundle file: its signature with `publicKey`, then everything in
 * it the way the relay checks what the server streams. Nothing is used
 * unless all of it holds. Throws BundleError saying what is wrong.
 */
export function verifyBundle(text: string, publicKey: KeyObject, now = Date.now()): Bundle {
  let file: z.infer<typeof fileSchema>;
  try {
    const parsed = fileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new BundleError('it is not a relay bundle');
    file = parsed.data;
  } catch (err) {
    throw err instanceof BundleError ? err : new BundleError('it is not JSON');
  }
  const payload = Buffer.from(file.payload, 'base64');
  const expected = signerOf(publicKey);
  if (file.signer !== expected) {
    throw new BundleError(
      `it was signed with key ${file.signer}, not with ${expected} (FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY)`,
    );
  }
  if (!verify(null, payload, publicKey, Buffer.from(file.signature, 'base64'))) {
    throw new BundleError('its signature does not match its contents');
  }
  // Only signed bytes are parsed from here on.
  let contents: z.infer<typeof contentsSchema>;
  try {
    const parsed = contentsSchema.safeParse(JSON.parse(payload.toString('utf8')));
    if (!parsed.success) {
      throw new BundleError(
        `its contents are not valid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    contents = parsed.data;
  } catch (err) {
    throw err instanceof BundleError ? err : new BundleError('its contents are not JSON');
  }
  const created = Date.parse(contents.createdAt);
  const expires = Date.parse(contents.expiresAt);
  if (created > now + CLOCK_SKEW_MS) {
    throw new BundleError(`it was made in the future (${contents.createdAt})`);
  }
  if (expires <= now) throw new BundleError(`it expired at ${contents.expiresAt}`);
  if (expires <= created) throw new BundleError('it expires before it was made');

  const environments: BundleEnvironment[] = [];
  const protectedById = new Map<string, boolean>();
  for (const e of contents.environments) {
    const id = `${e.project}/${e.environment}`;
    if (protectedById.has(id)) throw new BundleError(`it holds ${id} twice`);
    const checked = validateRuleset(e.ruleset);
    if (!checked.ok) throw new BundleError(`the ruleset of ${id} is not valid`);
    const ruleset = e.ruleset as Ruleset;
    if (ruleset.environment !== e.environment) {
      throw new BundleError(`the ruleset filed under ${id} is for ${ruleset.environment}`);
    }
    if (ruleset.checksum === undefined) {
      throw new BundleError(`the ruleset of ${id} has no checksum`);
    }
    if (RulesetDigest.of(ruleset, sha256).checksum !== ruleset.checksum) {
      throw new BundleError(`the ruleset of ${id} does not match its checksum`);
    }
    protectedById.set(id, e.protected);
    environments.push({ ...e, ruleset });
  }
  const details = new Map<string, KeyDetails>();
  for (const k of contents.keys) {
    const id = `${k.project}/${k.environment}`;
    const isProtected = protectedById.get(id);
    if (isProtected === undefined) {
      throw new BundleError(`a key is for ${id}, which the bundle does not hold`);
    }
    if (details.has(k.keyId)) throw new BundleError('it lists a key twice');
    details.set(k.keyId, {
      kind: k.kind,
      project: k.project,
      environment: k.environment,
      environmentProtected: isProtected,
    });
  }
  return { ...contents, environments, details, signer: expected };
}

/** Reads and checks a bundle file; see verifyBundle. */
export async function readBundle(file: string, publicKey: KeyObject, now = Date.now()) {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new BundleError(`cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return verifyBundle(text, publicKey, now);
  } catch (err) {
    if (err instanceof BundleError) throw new BundleError(`${file}: ${err.message}`);
    throw err;
  }
}

export interface CreateOptions {
  upstream: string;
  /** Server and client keys to accept offline; every environment needs a server key. */
  keys: readonly string[];
  key: KeyObject;
  ttlMs: number;
  timeoutMs: number;
  now?: number;
}

/**
 * Makes a bundle from the server: each key is described by
 * `GET /sdk/v1/environment`, and each environment's ruleset is fetched with
 * one of its server keys and checked before it is signed.
 */
export async function createBundle(o: CreateOptions): Promise<string> {
  const lookup = upstreamLookup(o.upstream, o.timeoutMs);
  const keys: BundleKey[] = [];
  const serverKeys = new Map<string, string>();
  const protectedById = new Map<string, boolean>();
  const seen = new Set<string>();
  for (const raw of o.keys) {
    const id = keyId(raw);
    if (seen.has(id)) continue;
    seen.add(id);
    const answer = await lookup(raw);
    if ('rejected' in answer) {
      throw new BundleError(`the server refused key ${raw.slice(0, 8)}...`);
    }
    const environmentId = `${answer.project}/${answer.environment}`;
    protectedById.set(environmentId, answer.environmentProtected);
    if (answer.kind === 'server' && !serverKeys.has(environmentId)) {
      serverKeys.set(environmentId, raw);
    }
    keys.push({
      keyId: id,
      kind: answer.kind,
      project: answer.project,
      environment: answer.environment,
    });
  }
  const environments: BundleEnvironment[] = [];
  for (const [environmentId, isProtected] of protectedById) {
    const raw = serverKeys.get(environmentId);
    if (raw === undefined) {
      throw new BundleError(
        `${environmentId} has only client keys; add a server key so its ruleset can be fetched`,
      );
    }
    const res = await fetch(new URL('/sdk/v1/ruleset', o.upstream), {
      headers: { authorization: `Bearer ${raw}` },
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new BundleError(
        `the server answered ${res.status} for the ruleset of ${environmentId}`,
      );
    }
    const ruleset = (await res.json()) as Ruleset;
    const checked = validateRuleset(ruleset);
    if (!checked.ok || ruleset.checksum === undefined) {
      throw new BundleError(`the server sent a ruleset for ${environmentId} without a checksum`);
    }
    if (RulesetDigest.of(ruleset, sha256).checksum !== ruleset.checksum) {
      throw new BundleError(`the ruleset of ${environmentId} does not match its checksum`);
    }
    const [project = '', environment = ''] = environmentId.split('/');
    environments.push({ project, environment, protected: isProtected, ruleset });
  }
  const now = o.now ?? Date.now();
  return signBundle(
    {
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + o.ttlMs).toISOString(),
      environments,
      keys,
    },
    o.key,
  );
}

const USAGE = `usage:
  flagship-relay-bundle keygen
      Prints a new FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY and its FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY.
  flagship-relay-bundle create <file>
      Writes a signed bundle. Reads FLAGSHIP_UPSTREAM_URL, FLAGSHIP_RELAY_BUNDLE_KEYS
      (server and client keys, comma separated), FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY and
      FLAGSHIP_RELAY_BUNDLE_TTL_HOURS (168).
  flagship-relay-bundle verify <file>
      Checks a bundle with FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY and summarises it.
`;

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now?: () => number;
}

const cliEnv = z.object({
  FLAGSHIP_UPSTREAM_URL: z.url({ protocol: /^https?$/ }),
  FLAGSHIP_RELAY_BUNDLE_KEYS: z
    .string()
    .transform((s) =>
      s
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k !== ''),
    )
    .pipe(
      z
        .array(z.string().regex(/^fs[sc]_[A-Za-z0-9_-]{43}$/, 'must be SDK keys (fss_ or fsc_)'))
        .min(1),
    ),
  FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY: z.string().min(1),
  FLAGSHIP_RELAY_BUNDLE_TTL_HOURS: z.coerce.number().int().min(1).max(8760).default(168),
  FLAGSHIP_RELAY_UPSTREAM_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(300).default(10),
});

/** The bundle command line; resolves with the exit code. */
export async function bundleCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): Promise<number> {
  const now = io.now ?? Date.now;
  const [command, file] = argv;
  try {
    if (command === 'keygen' && file === undefined) {
      const keys = generateBundleKeys();
      io.out(
        `FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY=${keys.signingKey}\nFLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY=${keys.publicKey}\n`,
      );
      return 0;
    }
    if (command === 'create' && file !== undefined) {
      const parsed = cliEnv.safeParse(env);
      if (!parsed.success) {
        io.err(
          `${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n')}\n`,
        );
        return 2;
      }
      const c = parsed.data;
      const text = await createBundle({
        upstream: c.FLAGSHIP_UPSTREAM_URL,
        keys: c.FLAGSHIP_RELAY_BUNDLE_KEYS,
        key: signingKey(c.FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY),
        ttlMs: c.FLAGSHIP_RELAY_BUNDLE_TTL_HOURS * 3_600_000,
        timeoutMs: c.FLAGSHIP_RELAY_UPSTREAM_TIMEOUT_SECONDS * 1000,
        now: now(),
      });
      // Write next to the target and rename, so a relay never reads half a bundle.
      await mkdir(path.dirname(path.resolve(file)), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, file);
      const summary = verifyBundle(
        text,
        createPublicKey(signingKey(c.FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY)),
        now(),
      );
      io.out(
        `wrote ${file}: ${summary.environments.length} environments, ${summary.keys.length} keys, expires ${summary.expiresAt}\n`,
      );
      return 0;
    }
    if (command === 'verify' && file !== undefined) {
      const publicKey = env['FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY'];
      if (publicKey === undefined || publicKey === '') {
        io.err('FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY is required\n');
        return 2;
      }
      const bundle = await readBundle(file, verifyingKey(publicKey), now());
      const lines = bundle.environments.map(
        (e) => `  ${e.project}/${e.environment} at version ${e.ruleset.version}`,
      );
      io.out(
        `${file}: signed by ${bundle.signer}, made ${bundle.createdAt}, expires ${bundle.expiresAt}, ${bundle.keys.length} keys\n${lines.join('\n')}\n`,
      );
      return 0;
    }
    io.err(USAGE);
    return 2;
  } catch (err) {
    io.err(`${(err as Error).message}\n`);
    return 1;
  }
}
