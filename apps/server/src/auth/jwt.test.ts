import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { makeKey, signJwt, type TestKey } from '../../test/oidc-provider.js';
import {
  decodeJwt,
  importJwk,
  importJwks,
  JwtError,
  verifyIdToken,
  type KeySource,
  type VerifyingKey,
} from './jwt.js';

const ISSUER = 'https://idp.example.com';
const CLIENT = 'flagship';
const NONCE = 'n-0S6_WzA2Mj';
const NOW = new Date('2030-01-01T00:00:00Z');
const T = NOW.getTime() / 1000;

const rsa = makeKey('RS256', 'rsa-1');
const ec = makeKey('ES256', 'ec-1');

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { iss: ISSUER, aud: CLIENT, sub: 'u1', iat: T, exp: T + 300, nonce: NONCE, ...extra };
}

/** A key source over fixed JWKS lists: the first answer, then each refresh. */
function source(...answers: TestKey[][]): KeySource & { refreshes: number } {
  const lists = answers.map((keys) => importJwks({ keys: keys.map((k) => k.jwk) }));
  let at = 0;
  return {
    refreshes: 0,
    keys: async () => lists[at] ?? [],
    async refresh(): Promise<VerifyingKey[]> {
      this.refreshes++;
      at = Math.min(at + 1, lists.length - 1);
      return lists[at] ?? [];
    },
  };
}

const expected = { issuer: ISSUER, clientId: CLIENT, nonce: NONCE, now: NOW };

async function rejects(token: string, message: RegExp, keys = source([rsa, ec])): Promise<void> {
  const err = await verifyIdToken(token, keys, expected).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(JwtError);
  expect((err as Error).message).toMatch(message);
}

describe('importJwk', () => {
  it('imports RSA and P-256 signing keys with their algorithm and kid', () => {
    expect(importJwk(rsa.jwk)).toMatchObject({ kid: 'rsa-1', alg: 'RS256' });
    expect(importJwk(ec.jwk)).toMatchObject({ kid: 'ec-1', alg: 'ES256' });
    const { kid: _kid, use: _use, alg: _alg, ...bare } = rsa.jwk;
    expect(importJwk(bare)).toMatchObject({ kid: undefined, alg: 'RS256' });
  });

  it('skips keys that cannot verify RS256 or ES256', () => {
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({
      format: 'jwk',
    });
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({
      format: 'jwk',
    });
    const ed = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    for (const jwk of [
      p384,
      small,
      ed,
      { kty: 'oct', k: 'c2VjcmV0' },
      { ...rsa.jwk, use: 'enc' },
      { ...rsa.jwk, alg: 'RS512' },
      { ...ec.jwk, alg: 'RS256' },
      { ...rsa.jwk, key_ops: ['encrypt'] },
      { ...rsa.jwk, key_ops: 'verify' },
      { ...rsa.jwk, n: 'not base64url!' },
      { ...rsa.jwk, n: undefined },
      { kty: 'RSA', n: 'AQAB', e: 'AQAB' },
      { kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA' },
      null,
      [],
      'RSA',
    ]) {
      expect(importJwk(jwk), JSON.stringify(jwk)).toBeUndefined();
    }
    expect(importJwk({ ...rsa.jwk, key_ops: ['verify'] })).toBeDefined();
  });

  it('reads only the public members of a key that also has private ones', () => {
    const full = rsa.privateKey.export({ format: 'jwk' });
    const key = importJwk({ ...full, kid: 'leaked' });
    expect(key?.key.type).toBe('public');
  });

  it('keeps the usable keys of a JWKS and refuses one without a keys array', () => {
    expect(importJwks({ keys: [rsa.jwk, { kty: 'oct' }, ec.jwk] }).map((k) => k.kid)).toEqual([
      'rsa-1',
      'ec-1',
    ]);
    expect(() => importJwks({})).toThrow('JWKS has no keys array');
    expect(() => importJwks(null)).toThrow('JWKS is not an object');
  });
});

describe('decodeJwt', () => {
  it('refuses tokens that are not compact JWS', () => {
    const good = signJwt(rsa, claims());
    const [h, p, s] = good.split('.') as [string, string, string];
    expect(() => decodeJwt('a.b')).toThrow('not a compact JWS');
    expect(() => decodeJwt(`${h}.${p}.${s}.x`)).toThrow('not a compact JWS');
    expect(() => decodeJwt(`${h}.${p}.`)).toThrow('not base64url');
    expect(() => decodeJwt(`${h}.${p}=.${s}`)).toThrow('not base64url');
    expect(() => decodeJwt(`${h}.${'A'.repeat(17_000)}.${s}`)).toThrow('too long');
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    expect(() => decodeJwt(`${Buffer.from('{').toString('base64url')}.${p}.${s}`)).toThrow(
      'header is not JSON',
    );
    expect(() => decodeJwt(`${enc([1])}.${p}.${s}`)).toThrow('header is not an object');
    expect(() => decodeJwt(`${enc({ typ: 'JWT' })}.${p}.${s}`)).toThrow('header has no alg');
    expect(() => decodeJwt(`${enc({ alg: 'RS256', kid: 7 })}.${p}.${s}`)).toThrow(
      'kid is not a string',
    );
    expect(() => decodeJwt(`${h}.${enc('x')}.${s}`)).toThrow('payload is not an object');
  });
});

describe('verifyIdToken', () => {
  it('accepts RS256 and ES256 tokens and returns their claims', async () => {
    for (const key of [rsa, ec]) {
      const c = await verifyIdToken(
        signJwt(key, claims({ email: 'a@b.c' })),
        source([rsa, ec]),
        expected,
      );
      expect(c).toMatchObject({
        iss: ISSUER,
        sub: 'u1',
        aud: [CLIENT],
        nonce: NONCE,
        email: 'a@b.c',
      });
    }
  });

  it('refuses alg none and HMAC, so a public key can never act as a shared secret', async () => {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const body = enc(claims());
    await rejects(`${enc({ alg: 'none', kid: 'rsa-1' })}.${body}.AA`, /alg none is not accepted/);
    const head = enc({ alg: 'HS256', kid: 'rsa-1' });
    const pem = String(importJwk(rsa.jwk)?.key.export({ type: 'spki', format: 'pem' }));
    const mac = createHmac('sha256', pem).update(`${head}.${body}`).digest('base64url');
    await rejects(`${head}.${body}.${mac}`, /alg HS256 is not accepted/);
    await rejects(signJwt(rsa, claims(), { alg: 'RS512' }), /alg RS512 is not accepted/);
  });

  it('refuses a token whose alg does not match its key type', async () => {
    // Signed by the RSA key but claiming ES256 under the RSA key's kid.
    await rejects(signJwt(rsa, claims(), { alg: 'ES256' }), /no ES256 key with kid "rsa-1"/);
  });

  it('refuses forged and tampered signatures', async () => {
    const forger = makeKey('RS256', 'rsa-1');
    await rejects(signJwt(forger, claims()), /signature does not verify/);
    const [h, , s] = signJwt(rsa, claims()).split('.');
    const p = Buffer.from(JSON.stringify(claims({ sub: 'admin' }))).toString('base64url');
    await rejects(`${h}.${p}.${s}`, /signature does not verify/);
  });

  it('accepts only the raw r||s form of an ES256 signature, not DER', async () => {
    const [h, p] = signJwt(ec, claims()).split('.') as [string, string];
    const der = sign('sha256', Buffer.from(`${h}.${p}`), ec.privateKey).toString('base64url');
    await rejects(`${h}.${p}.${der}`, /signature does not verify/);
  });

  it('refuses crit header parameters it does not understand', async () => {
    await rejects(signJwt(rsa, claims(), { crit: ['exp'] }), /crit header/);
  });

  it('fetches the keys again once for an unknown kid, which picks up a rotation', async () => {
    const next = makeKey('ES256', 'ec-2');
    const keys = source([rsa], [rsa, next]);
    await expect(verifyIdToken(signJwt(next, claims()), keys, expected)).resolves.toMatchObject({
      sub: 'u1',
    });
    expect(keys.refreshes).toBe(1);

    const gone = source([rsa], [rsa]);
    await rejects(signJwt(next, claims()), /no ES256 key with kid "ec-2"/, gone);
    expect(gone.refreshes).toBe(1);
  });

  it('tries every key of the alg when the token has no kid', async () => {
    const other = makeKey('RS256', 'rsa-2');
    const token = signJwt(rsa, claims(), { kid: undefined });
    await expect(verifyIdToken(token, source([other, rsa]), expected)).resolves.toBeDefined();
    await rejects(
      signJwt(ec, claims(), { kid: undefined }),
      /no ES256 key in the provider's JWKS/,
      source([rsa]),
    );
  });

  it('checks issuer, audience and azp', async () => {
    await rejects(signJwt(rsa, claims({ iss: 'https://evil.example.com' })), /issuer/);
    await rejects(signJwt(rsa, claims({ iss: `${ISSUER}/` })), /issuer/);
    await rejects(signJwt(rsa, claims({ aud: 'someone-else' })), /audience/);
    await rejects(signJwt(rsa, claims({ aud: ['someone-else'] })), /audience/);
    await rejects(signJwt(rsa, claims({ aud: [CLIENT, 7] })), /audience/);
    await rejects(signJwt(rsa, claims({ aud: undefined })), /audience/);
    await rejects(signJwt(rsa, claims({ aud: [CLIENT, 'api'] })), /azp/);
    await rejects(signJwt(rsa, claims({ aud: [CLIENT, 'api'], azp: 'api' })), /azp/);
    await rejects(signJwt(rsa, claims({ azp: 'api' })), /azp/);
    await expect(
      verifyIdToken(
        signJwt(rsa, claims({ aud: [CLIENT, 'api'], azp: CLIENT })),
        source([rsa]),
        expected,
      ),
    ).resolves.toMatchObject({ aud: [CLIENT, 'api'] });
  });

  it('checks expiry, issued-at and not-before with a minute of leeway', async () => {
    const ok = (extra: Record<string, unknown>) =>
      verifyIdToken(signJwt(rsa, claims(extra)), source([rsa]), expected);
    await expect(ok({ exp: T - 59 })).resolves.toBeDefined();
    await rejects(signJwt(rsa, claims({ exp: T - 60 })), /expired/);
    await rejects(signJwt(rsa, claims({ exp: T - 3600 })), /expired/);
    await rejects(signJwt(rsa, claims({ exp: '9999999999' })), /exp is missing or not a number/);
    await rejects(signJwt(rsa, claims({ exp: undefined })), /exp is missing/);
    await expect(ok({ iat: T + 60 })).resolves.toBeDefined();
    await rejects(signJwt(rsa, claims({ iat: T + 61 })), /issued in the future/);
    await rejects(signJwt(rsa, claims({ iat: undefined })), /iat is missing/);
    await expect(ok({ nbf: T + 60 })).resolves.toBeDefined();
    await rejects(signJwt(rsa, claims({ nbf: T + 61 })), /not valid yet/);
    await expect(
      verifyIdToken(signJwt(rsa, claims({ exp: T - 5 })), source([rsa]), {
        ...expected,
        skewSeconds: 0,
      }),
    ).rejects.toThrow(/expired/);
  });

  it('checks the subject and the nonce', async () => {
    await rejects(signJwt(rsa, claims({ sub: '' })), /sub is missing/);
    await rejects(signJwt(rsa, claims({ sub: 42 })), /sub is missing/);
    await rejects(signJwt(rsa, claims({ sub: 'x'.repeat(256) })), /sub is missing/);
    await rejects(signJwt(rsa, claims({ nonce: 'replayed' })), /nonce does not match/);
    await rejects(signJwt(rsa, claims({ nonce: undefined })), /nonce does not match/);
  });
});
