import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

/**
 * ID token verification for OIDC sign-in: compact JWS with RS256 or ES256,
 * keys from the provider's JWKS, checked with node:crypto alone.
 */

export type JwsAlgorithm = 'RS256' | 'ES256';

const ALGORITHMS: ReadonlySet<string> = new Set<JwsAlgorithm>(['RS256', 'ES256']);
/** Larger than any real ID token, small enough that parsing one costs nothing. */
const MAX_TOKEN_LENGTH = 16 * 1024;
const B64URL = /^[A-Za-z0-9_-]*$/;
const MIN_RSA_BITS = 2048;

export class JwtError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JwtError';
  }
}

export interface VerifyingKey {
  kid: string | undefined;
  alg: JwsAlgorithm;
  key: KeyObject;
}

function algorithmFor(jwk: Record<string, unknown>): JwsAlgorithm | undefined {
  if (jwk.kty === 'RSA') return 'RS256';
  if (jwk.kty === 'EC' && jwk.crv === 'P-256') return 'ES256';
  return undefined;
}

/**
 * Turns one JWK into a verification key, or undefined when it can't verify an
 * RS256 or ES256 signature: another key type or curve, an encryption key, an
 * `alg` other than the one its type implies, or an RSA modulus under 2048
 * bits. Only the public members are read, so a JWKS that leaks a private
 * part still yields a public key.
 */
export function importJwk(raw: unknown): VerifyingKey | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const jwk = raw as Record<string, unknown>;
  const alg = algorithmFor(jwk);
  if (alg === undefined) return undefined;
  if (jwk.use !== undefined && jwk.use !== 'sig') return undefined;
  if (jwk.alg !== undefined && jwk.alg !== alg) return undefined;
  if (
    jwk.key_ops !== undefined &&
    !(Array.isArray(jwk.key_ops) && (jwk.key_ops as unknown[]).includes('verify'))
  ) {
    return undefined;
  }
  const kid = typeof jwk.kid === 'string' ? jwk.kid : undefined;
  const pub: JsonWebKey =
    alg === 'RS256'
      ? { kty: 'RSA', n: jwk.n as string, e: jwk.e as string }
      : { kty: 'EC', crv: 'P-256', x: jwk.x as string, y: jwk.y as string };
  for (const v of Object.values(pub)) {
    if (typeof v !== 'string' || !B64URL.test(v)) return undefined;
  }
  let key: KeyObject;
  try {
    key = createPublicKey({ key: pub, format: 'jwk' });
  } catch {
    return undefined;
  }
  if (alg === 'RS256' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    return undefined;
  }
  return { kid, alg, key };
}

/** Every usable key in a JWKS document; unusable ones are skipped, not fatal. */
export function importJwks(doc: unknown): VerifyingKey[] {
  if (typeof doc !== 'object' || doc === null) throw new JwtError('JWKS is not an object');
  const keys = (doc as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) throw new JwtError('JWKS has no keys array');
  return keys.map(importJwk).filter((k): k is VerifyingKey => k !== undefined);
}

export interface DecodedJwt {
  header: { alg: string; kid?: string; [name: string]: unknown };
  payload: Record<string, unknown>;
  signingInput: Buffer;
  signature: Buffer;
}

function decodePart(part: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new JwtError(`${what} is not JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new JwtError(`${what} is not an object`);
  }
  return value as Record<string, unknown>;
}

/** Splits and parses a compact JWS without checking anything but its shape. */
export function decodeJwt(token: string): DecodedJwt {
  if (token.length > MAX_TOKEN_LENGTH) throw new JwtError('token is too long');
  const parts = token.split('.');
  if (parts.length !== 3) throw new JwtError('token is not a compact JWS');
  const [h = '', p = '', s = ''] = parts;
  if (![h, p, s].every((x) => x.length > 0 && B64URL.test(x))) {
    throw new JwtError('token is not base64url');
  }
  const header = decodePart(h, 'header');
  if (typeof header.alg !== 'string') throw new JwtError('header has no alg');
  if (header.kid !== undefined && typeof header.kid !== 'string') {
    throw new JwtError('header kid is not a string');
  }
  return {
    header: header as DecodedJwt['header'],
    payload: decodePart(p, 'payload'),
    signingInput: Buffer.from(`${h}.${p}`, 'ascii'),
    signature: Buffer.from(s, 'base64url'),
  };
}

/**
 * Checks a signature with one key. ES256 signatures are the raw 64-byte
 * r||s of JWS, not DER, and nothing else is accepted.
 */
export function verifySignature(jwt: DecodedJwt, key: VerifyingKey): boolean {
  if (jwt.header.alg !== key.alg) return false;
  if (key.alg === 'ES256') {
    if (jwt.signature.length !== 64) return false;
    return verify(
      'sha256',
      jwt.signingInput,
      { key: key.key, dsaEncoding: 'ieee-p1363' },
      jwt.signature,
    );
  }
  return verify('sha256', jwt.signingInput, key.key, jwt.signature);
}

export interface KeySource {
  /** The keys now cached, fetched on first use. */
  keys(): Promise<VerifyingKey[]>;
  /**
   * Fetches the keys again because a token named one we don't have; rate
   * limited, so it may return the cached keys unchanged.
   */
  refresh(): Promise<VerifyingKey[]>;
}

export interface IdTokenExpectations {
  issuer: string;
  clientId: string;
  nonce: string;
  now: Date;
  /** Leeway for exp, nbf and iat against clocks that disagree. */
  skewSeconds?: number;
}

export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string[];
  exp: number;
  iat: number;
  nonce: string;
  [claim: string]: unknown;
}

function candidates(jwt: DecodedJwt, keys: VerifyingKey[]): VerifyingKey[] {
  const kid = jwt.header.kid;
  return keys.filter((k) => k.alg === jwt.header.alg && (kid === undefined || k.kid === kid));
}

function numericClaim(payload: Record<string, unknown>, name: string): number {
  const v = payload[name];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new JwtError(`${name} is missing or not a number`);
  }
  return v;
}

/**
 * Verifies an ID token from the token endpoint (OIDC Core 3.1.3.7): RS256 or
 * ES256 only, so `none` and HMAC tokens signed with a public key are refused
 * before any key is looked at; a signature by a key in the provider's JWKS,
 * fetched again once when the token names a key we have not seen (rotation);
 * then issuer, audience and azp, expiry, not-before, issued-at and nonce.
 */
export async function verifyIdToken(
  token: string,
  source: KeySource,
  expect: IdTokenExpectations,
): Promise<IdTokenClaims> {
  const jwt = decodeJwt(token);
  if (!ALGORITHMS.has(jwt.header.alg)) {
    throw new JwtError(`alg ${jwt.header.alg} is not accepted; use RS256 or ES256`);
  }
  if (jwt.header.crit !== undefined) throw new JwtError('crit header parameters are not supported');

  let keys = candidates(jwt, await source.keys());
  if (keys.length === 0) keys = candidates(jwt, await source.refresh());
  if (keys.length === 0) {
    throw new JwtError(
      jwt.header.kid === undefined
        ? `no ${jwt.header.alg} key in the provider's JWKS`
        : `no ${jwt.header.alg} key with kid "${jwt.header.kid}" in the provider's JWKS`,
    );
  }
  if (!keys.some((k) => verifySignature(jwt, k))) throw new JwtError('signature does not verify');

  const p = jwt.payload;
  const skew = expect.skewSeconds ?? 60;
  const now = expect.now.getTime() / 1000;
  if (p.iss !== expect.issuer) throw new JwtError('issuer does not match');
  const aud =
    typeof p.aud === 'string'
      ? [p.aud]
      : Array.isArray(p.aud) && p.aud.every((a): a is string => typeof a === 'string')
        ? p.aud
        : undefined;
  if (aud === undefined || !aud.includes(expect.clientId)) {
    throw new JwtError('audience does not include this client');
  }
  // With other audiences the token must say it was issued to us.
  if ((aud.length > 1 || p.azp !== undefined) && p.azp !== expect.clientId) {
    throw new JwtError('azp is not this client');
  }
  const exp = numericClaim(p, 'exp');
  if (exp + skew <= now) throw new JwtError('token has expired');
  const iat = numericClaim(p, 'iat');
  if (iat - skew > now) throw new JwtError('token is issued in the future');
  if (p.nbf !== undefined && numericClaim(p, 'nbf') - skew > now) {
    throw new JwtError('token is not valid yet');
  }
  if (typeof p.sub !== 'string' || p.sub === '' || p.sub.length > 255) {
    throw new JwtError('sub is missing');
  }
  if (typeof p.nonce !== 'string' || p.nonce !== expect.nonce) {
    throw new JwtError('nonce does not match');
  }
  return { ...p, iss: p.iss, sub: p.sub, aud, exp, iat, nonce: p.nonce };
}
