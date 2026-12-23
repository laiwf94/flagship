import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A small OpenID provider on loopback for tests: discovery, JWKS, an
 * authorization endpoint that signs in whoever `user` says at once, and a
 * token endpoint that checks the code, redirect URI, PKCE verifier and client
 * authentication the way a real provider does.
 */

export interface TestKey {
  kid: string;
  alg: 'RS256' | 'ES256';
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

export function makeKey(alg: 'RS256' | 'ES256', kid = randomBytes(6).toString('hex')): TestKey {
  const { privateKey, publicKey } =
    alg === 'RS256'
      ? generateKeyPairSync('rsa', { modulusLength: 2048 })
      : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    kid,
    alg,
    privateKey,
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg },
  };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** Signs claims as a compact JWS; `header` replaces or adds header members. */
export function signJwt(
  key: TestKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): string {
  const input = `${b64({ alg: key.alg, typ: 'JWT', kid: key.kid, ...header })}.${b64(claims)}`;
  const signature =
    key.alg === 'RS256'
      ? sign('sha256', Buffer.from(input), key.privateKey)
      : sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

export interface TestUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  groups?: unknown;
  [claim: string]: unknown;
}

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  user: TestUser;
}

export interface TestProviderOptions {
  clientId: string;
  /** Required with client_secret_basic when set; the client is public otherwise. */
  clientSecret?: string;
}

export class TestOidcProvider {
  issuer = '';
  /** Keys published in the JWKS. */
  keys: TestKey[] = [makeKey('RS256'), makeKey('ES256')];
  /** The key ID tokens are signed with. */
  signer: TestKey;
  /** Who signs in at the authorization endpoint. */
  user: TestUser = { sub: 'user-1', email: 'ada@example.com', email_verified: true, name: 'Ada' };
  /** Changes claims or the header of the next ID tokens, to forge them. */
  tamper: ((claims: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /** Replaces the whole ID token. */
  idToken: ((claims: Record<string, unknown>) => string) | undefined;
  /** Answers the authorization request with this error instead of a code. */
  authorizeError: string | undefined;
  /** Merged into the discovery document. */
  discovery: Record<string, unknown> = {};
  jwksCacheControl = 'max-age=300';
  /** Requests by path. */
  hits = new Map<string, number>();
  /** The last authorization request's query. */
  lastAuthorize: URLSearchParams | undefined;
  /** The last token request's form and authorization header. */
  lastToken: { form: URLSearchParams; authorization: string | undefined } | undefined;
  /** Answer 500 to every request. */
  down = false;

  private server: Server | undefined;
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly options: TestProviderOptions) {
    this.signer = this.keys[0] as TestKey;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.issuer = `http://127.0.0.1:${port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) =>
      this.server?.close(() => {
        resolve();
      }),
    );
  }

  /** Publishes a new key, signs with it and, unless kept, drops the old ones. */
  rotate(alg: 'RS256' | 'ES256' = 'RS256', keepOld = false): TestKey {
    const key = makeKey(alg);
    this.keys = keepOld ? [...this.keys, key] : [key];
    this.signer = key;
    return key;
  }

  /** The claims a token for this grant would carry. */
  claimsFor(user: TestUser, nonce: string): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: this.issuer,
      aud: this.options.clientId,
      iat: now,
      exp: now + 300,
      nonce,
      ...user,
    };
  }

  private send(res: ServerResponse, status: number, body: unknown, headers = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer);
    this.hits.set(url.pathname, (this.hits.get(url.pathname) ?? 0) + 1);
    if (this.down) {
      this.send(res, 500, { error: 'down' });
      return;
    }
    switch (url.pathname) {
      case '/.well-known/openid-configuration':
        this.send(res, 200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          id_token_signing_alg_values_supported: ['RS256', 'ES256'],
          ...this.discovery,
        });
        return;
      case '/jwks':
        this.send(
          res,
          200,
          { keys: this.keys.map((k) => k.jwk) },
          { 'cache-control': this.jwksCacheControl },
        );
        return;
      case '/authorize':
        this.authorize(url.searchParams, res);
        return;
      case '/token':
        await this.token(req, res);
        return;
      default:
        this.send(res, 404, { error: 'not_found' });
    }
  }

  private authorize(q: URLSearchParams, res: ServerResponse): void {
    this.lastAuthorize = q;
    const redirect = new URL(q.get('redirect_uri') ?? '');
    redirect.searchParams.set('state', q.get('state') ?? '');
    if (this.authorizeError !== undefined) {
      redirect.searchParams.set('error', this.authorizeError);
    } else {
      const code = randomBytes(16).toString('base64url');
      this.grants.set(code, {
        clientId: q.get('client_id') ?? '',
        redirectUri: q.get('redirect_uri') ?? '',
        challenge: q.get('code_challenge') ?? '',
        nonce: q.get('nonce') ?? '',
        user: { ...this.user },
      });
      redirect.searchParams.set('code', code);
    }
    res.writeHead(302, { location: redirect.toString() });
    res.end();
  }

  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    const authorization = req.headers.authorization;
    this.lastToken = { form, authorization };

    let clientId = form.get('client_id');
    if (this.options.clientSecret !== undefined) {
      const expected = `Basic ${Buffer.from(
        `${encodeURIComponent(this.options.clientId)}:${encodeURIComponent(this.options.clientSecret)}`,
      ).toString('base64')}`;
      if (authorization !== expected) {
        this.send(res, 401, { error: 'invalid_client' });
        return;
      }
      clientId = this.options.clientId;
    }
    const code = form.get('code') ?? '';
    const grant = this.grants.get(code);
    this.grants.delete(code);
    const verifier = form.get('code_verifier') ?? '';
    if (
      form.get('grant_type') !== 'authorization_code' ||
      grant === undefined ||
      grant.clientId !== clientId ||
      grant.redirectUri !== form.get('redirect_uri') ||
      createHash('sha256').update(verifier).digest('base64url') !== grant.challenge
    ) {
      this.send(res, 400, { error: 'invalid_grant' });
      return;
    }
    let claims = this.claimsFor(grant.user, grant.nonce);
    if (this.tamper !== undefined) claims = this.tamper(claims);
    const idToken =
      this.idToken === undefined ? signJwt(this.signer, claims) : this.idToken(claims);
    this.send(res, 200, {
      access_token: randomBytes(16).toString('base64url'),
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    });
  }
}
