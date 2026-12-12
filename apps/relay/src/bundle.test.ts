import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { flag, ruleset } from '../test/upstream.js';
import {
  BUNDLE_FORMAT,
  BundleError,
  bundleCli,
  generateBundleKeys,
  readBundle,
  signBundle,
  signingKey,
  verifyBundle,
  verifyingKey,
  type BundleContents,
} from './bundle.js';
import { keyId } from './keys.js';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const SERVER = `fss_${'a'.repeat(43)}`;
const CLIENT = `fsc_${'b'.repeat(43)}`;

const keys = generateBundleKeys();
const priv = signingKey(keys.signingKey);
const pub = verifyingKey(keys.publicKey);

function contents(extra: Partial<BundleContents> = {}): BundleContents {
  return {
    createdAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 3_600_000).toISOString(),
    environments: [
      {
        project: 'default',
        environment: 'production',
        protected: true,
        ruleset: ruleset(7, flag('checkout'), flag('banner')),
      },
    ],
    keys: [
      { keyId: keyId(SERVER), kind: 'server', project: 'default', environment: 'production' },
      { keyId: keyId(CLIENT), kind: 'client', project: 'default', environment: 'production' },
    ],
    ...extra,
  };
}

/** Re-signs a bundle after `edit` changes its decoded contents. */
function edited(edit: (c: Record<string, unknown>) => void): string {
  const c = JSON.parse(JSON.stringify(contents())) as Record<string, unknown>;
  edit(c);
  return signBundle(c as unknown as BundleContents, priv);
}

const fails = (text: string, message: RegExp, now = NOW) => {
  expect(() => verifyBundle(text, pub, now)).toThrow(BundleError);
  expect(() => verifyBundle(text, pub, now)).toThrow(message);
};

describe('offline bundles', () => {
  it('round-trips: what is signed is what verifies, with each key described', () => {
    const text = signBundle(contents(), priv);
    const file = JSON.parse(text) as Record<string, string>;
    expect(file.format).toBe(BUNDLE_FORMAT);
    // Only hashes of keys are in the bundle.
    expect(Buffer.from(file.payload ?? '', 'base64').toString()).not.toContain(SERVER);
    const b = verifyBundle(text, pub, NOW);
    expect(b.environments[0]?.ruleset.version).toBe(7);
    expect(b.details.get(keyId(CLIENT))).toEqual({
      kind: 'client',
      project: 'default',
      environment: 'production',
      environmentProtected: true,
    });
    expect(b.signer).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses a bundle whose bytes were changed after signing', () => {
    const file = JSON.parse(signBundle(contents(), priv)) as Record<string, string>;
    const payload = Buffer.from(file.payload ?? '', 'base64')
      .toString()
      .replace('"protected":true', '"protected":false');
    const tampered = JSON.stringify({ ...file, payload: Buffer.from(payload).toString('base64') });
    fails(tampered, /signature does not match/);
    const badSig = JSON.stringify({
      ...file,
      signature: Buffer.alloc(64, 1).toString('base64'),
    });
    fails(badSig, /signature does not match/);
  });

  it('refuses a bundle signed with another key, naming both', () => {
    const other = generateKeyPairSync('ed25519').privateKey;
    const text = signBundle(contents(), other);
    fails(text, /signed with key [0-9a-f]{16}, not with [0-9a-f]{16}/);
  });

  it('refuses bundles that expired, were made in the future or never lived', () => {
    const text = signBundle(contents(), priv);
    fails(text, /expired at/, NOW + 3_600_000);
    fails(
      signBundle(contents({ createdAt: new Date(NOW + 10 * 60_000).toISOString() }), priv),
      /made in the future/,
    );
    // A few minutes of clock skew are allowed.
    expect(() =>
      verifyBundle(
        signBundle(contents({ createdAt: new Date(NOW + 60_000).toISOString() }), priv),
        pub,
        NOW,
      ),
    ).not.toThrow();
    fails(
      signBundle(
        contents({
          createdAt: new Date(NOW).toISOString(),
          expiresAt: new Date(NOW - 1).toISOString(),
        }),
        priv,
      ),
      /expired/,
    );
    fails(
      signBundle(
        contents({
          createdAt: new Date(NOW + 120_000).toISOString(),
          expiresAt: new Date(NOW + 60_000).toISOString(),
        }),
        priv,
      ),
      /expires before it was made/,
    );
  });

  it('checks every ruleset and key like the relay checks the stream', () => {
    fails('not json', /not JSON/);
    fails(JSON.stringify({ format: 'other' }), /not a relay bundle/);
    fails(
      edited((c) => {
        const [e] = c.environments as { ruleset: { checksum?: string } }[];
        if (e) e.ruleset.checksum = '0'.repeat(64);
      }),
      /does not match its checksum/,
    );
    fails(
      edited((c) => {
        const [e] = c.environments as { ruleset: { checksum?: string } }[];
        if (e) delete e.ruleset.checksum;
      }),
      /has no checksum/,
    );
    fails(
      edited((c) => {
        const [e] = c.environments as { ruleset: { flags: unknown } }[];
        if (e) e.ruleset.flags = 'nope';
      }),
      /is not valid/,
    );
    fails(
      edited((c) => {
        const [e] = c.environments as { environment: string }[];
        if (e) e.environment = 'staging';
      }),
      /filed under default\/staging is for production/,
    );
    fails(
      edited((c) => {
        c.environments = [...(c.environments as unknown[]), ...(c.environments as unknown[])];
      }),
      /holds default\/production twice/,
    );
    fails(
      edited((c) => {
        c.keys = [
          { keyId: keyId(SERVER), kind: 'server', project: 'default', environment: 'staging' },
        ];
      }),
      /a key is for default\/staging, which the bundle does not hold/,
    );
    fails(
      edited((c) => {
        c.keys = [...(c.keys as unknown[]), ...(c.keys as unknown[])];
      }),
      /lists a key twice/,
    );
    fails(
      edited((c) => {
        c.extra = 1;
      }),
      /contents are not valid/,
    );
    const file = JSON.parse(signBundle(contents(), priv)) as Record<string, string>;
    const notJson = Buffer.from('{').toString('base64');
    fails(
      JSON.stringify({
        ...file,
        payload: notJson,
        signature: JSON.parse(signBundle(contents(), priv).replace(file.payload ?? '', notJson))
          .signature,
      }),
      /signature does not match/,
    );
  });

  it('refuses keys that are not 32 bytes of base64url', () => {
    expect(() => signingKey('short')).toThrow(/32 bytes in base64url/);
    expect(() => verifyingKey(`${keys.publicKey}A`)).toThrow(/32 bytes in base64url/);
    expect(createPublicKey(priv).export({ format: 'jwk' }).x).toBe(keys.publicKey);
  });

  describe('files and the command line', () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'flagship-bundle-'));
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const run = async (argv: string[], env: Record<string, string> = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await bundleCli(argv, env, {
        out: (t) => out.push(t),
        err: (t) => err.push(t),
        now: () => NOW,
      });
      return { code, out: out.join(''), err: err.join('') };
    };

    it('reads and verifies a bundle file, naming the file in errors', async () => {
      const file = path.join(dir, 'ok.json');
      await writeFile(file, signBundle(contents(), priv));
      expect((await readBundle(file, pub, NOW)).keys).toHaveLength(2);
      await expect(readBundle(path.join(dir, 'missing.json'), pub, NOW)).rejects.toThrow(
        /cannot read .*missing\.json/,
      );
      await writeFile(path.join(dir, 'bad.json'), '{}');
      await expect(readBundle(path.join(dir, 'bad.json'), pub, NOW)).rejects.toThrow(
        /bad\.json: it is not a relay bundle/,
      );
    });

    it('makes key pairs and verifies bundles', async () => {
      const gen = await run(['keygen']);
      expect(gen.code).toBe(0);
      const [, signing] = /SIGNING_KEY=(\S+)/.exec(gen.out) ?? [];
      const [, publicKey] = /PUBLIC_KEY=(\S+)/.exec(gen.out) ?? [];
      expect(createPublicKey(signingKey(signing ?? '')).export({ format: 'jwk' }).x).toBe(
        publicKey,
      );

      const file = path.join(dir, 'cli.json');
      await writeFile(file, signBundle(contents(), priv));
      const ok = await run(['verify', file], { FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY: keys.publicKey });
      expect(ok.code).toBe(0);
      expect(ok.out).toContain('default/production at version 7');
      expect(ok.out).toContain('2 keys');
      const wrong = await run(['verify', file], {
        FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY: publicKey ?? '',
      });
      expect(wrong.code).toBe(1);
      expect(wrong.err).toMatch(/signed with key/);
      expect((await run(['verify', file])).code).toBe(2);
      expect((await run(['frobnicate'])).err).toContain('usage:');
      const bad = await run(['create', file], { FLAGSHIP_RELAY_BUNDLE_KEYS: 'nope' });
      expect(bad.code).toBe(2);
      expect(bad.err).toMatch(/FLAGSHIP_UPSTREAM_URL/);
      expect(bad.err).toMatch(/must be SDK keys/);
      // The file it was pointed at is left alone.
      expect(await readFile(file, 'utf8')).toContain(BUNDLE_FORMAT);
    });
  });
});
