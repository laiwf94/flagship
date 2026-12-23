import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OIDC_CALLBACK_PATH, oidcUrlAllowed, type OidcConfig } from '../config.js';
import type { Context } from '../context.js';
import type { Db } from '../db/database.js';
import type { Role } from '../db/schema.js';
import { recordAudit } from '../services/audit.js';
import { safeEqual } from '../util.js';
import { importJwks, JwtError, verifyIdToken, type IdTokenClaims, type KeySource } from './jwt.js';
import type { VerifyingKey } from './jwt.js';
import { createSession, SESSION_COOKIE } from './sessions.js';

/**
 * OpenID Connect sign-in: authorization code flow with PKCE (S256), state and
 * nonce, against one provider found by discovery. ID tokens are verified with
 * the provider's JWKS (see jwt.ts); groups in a claim map to a role.
 */

export const OIDC_LOGIN_PATH = '/auth/oidc/login';
/** Holds the state of a sign-in in progress, binding the callback to the browser that began it. */
export const OIDC_STATE_COOKIE = 'flagship_oidc';
/** Marks a user who has no password; it never verifies as one. */
export const NO_PASSWORD = 'oidc';

const LOGIN_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
const JWKS_DEFAULT_TTL_MS = 10 * 60_000;
const JWKS_MIN_TTL_MS = 60_000;
const JWKS_MAX_TTL_MS = 24 * 60 * 60_000;
/** An unknown kid fetches the JWKS again at most this often, so forged kids can't hammer the provider. */
const JWKS_REFRESH_MIN_MS = 30_000;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
const RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2 };

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcError';
  }
}

export interface ProviderMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export interface OidcProviderOptions {
  config: OidcConfig;
  now: () => Date;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

async function readCapped(res: Response): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_DOCUMENT_BYTES) throw new OidcError(`${res.url} answered too much`);
  if (res.body === null) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_DOCUMENT_BYTES) throw new OidcError(`${res.url} answered too much`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function maxAge(res: Response): number {
  const m = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(res.headers.get('cache-control') ?? '');
  const ms = m === null ? JWKS_DEFAULT_TTL_MS : Number(m[1]) * 1000;
  return Math.min(JWKS_MAX_TTL_MS, Math.max(JWKS_MIN_TTL_MS, ms));
}

/**
 * One provider: its discovery document, cached for an hour, and its signing
 * keys, cached for the JWKS response's max-age (one minute to a day, ten
 * minutes without one). Fetches are shared by concurrent callers, and a
 * failed refresh keeps the last good copy so a provider blip doesn't stop
 * sign-in with keys we already trust.
 */
export class OidcProvider implements KeySource {
  readonly config: OidcConfig;
  private readonly now: () => Date;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private meta: { value: ProviderMetadata; until: number } | undefined;
  private metaLoad: Promise<ProviderMetadata> | undefined;
  private jwks: { keys: VerifyingKey[]; until: number; fetchedAt: number } | undefined;
  private jwksLoad: Promise<VerifyingKey[]> | undefined;
  /** JWKS fetches made, for tests of caching and rotation. */
  jwksFetches = 0;

  constructor(options: OidcProviderOptions) {
    this.config = options.config;
    this.now = options.now;
    this.fetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new OidcError(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return res;
  }

  private async json(res: Response, url: string): Promise<Record<string, unknown>> {
    const text = await readCapped(res);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new OidcError(`${url} did not answer JSON (${res.status})`);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new OidcError(`${url} did not answer a JSON object (${res.status})`);
    }
    return body as Record<string, unknown>;
  }

  private endpoint(doc: Record<string, unknown>, name: string): string {
    const value = doc[name];
    if (typeof value !== 'string') throw new OidcError(`discovery has no ${name}`);
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new OidcError(`discovery ${name} is not a URL`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new OidcError(`discovery ${name} is not http(s)`);
    }
    if (!oidcUrlAllowed(value, this.config.allowHttp)) {
      throw new OidcError(`discovery ${name} must be https://`);
    }
    return value;
  }

  private async discover(): Promise<ProviderMetadata> {
    const url = `${this.config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
    const res = await this.request(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new OidcError(`${url} answered ${res.status}`);
    const doc = await this.json(res, url);
    // OIDC Discovery 4.3: the document must name exactly the issuer we asked.
    if (doc.issuer !== this.config.issuer) {
      throw new OidcError(`discovery issuer ${String(doc.issuer)} is not ${this.config.issuer}`);
    }
    const methods = doc.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes('S256')) {
      throw new OidcError('provider does not support PKCE with S256');
    }
    return {
      issuer: this.config.issuer,
      authorizationEndpoint: this.endpoint(doc, 'authorization_endpoint'),
      tokenEndpoint: this.endpoint(doc, 'token_endpoint'),
      jwksUri: this.endpoint(doc, 'jwks_uri'),
    };
  }

  /** The discovery document, fetched on first use so startup never waits on the provider. */
  async metadata(): Promise<ProviderMetadata> {
    const at = this.now().getTime();
    if (this.meta !== undefined && at < this.meta.until) return this.meta.value;
    this.metaLoad ??= this.discover()
      .then((value) => {
        this.meta = { value, until: this.now().getTime() + DISCOVERY_TTL_MS };
        return value;
      })
      .catch((err: unknown) => {
        if (this.meta !== undefined) return this.meta.value;
        throw err;
      })
      .finally(() => {
        this.metaLoad = undefined;
      });
    return this.metaLoad;
  }

  private loadKeys(): Promise<VerifyingKey[]> {
    this.jwksLoad ??= (async () => {
      const { jwksUri } = await this.metadata();
      this.jwksFetches++;
      const res = await this.request(jwksUri, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new OidcError(`${jwksUri} answered ${res.status}`);
      const keys = importJwks(await this.json(res, jwksUri));
      const at = this.now().getTime();
      this.jwks = { keys, until: at + maxAge(res), fetchedAt: at };
      return keys;
    })()
      .catch((err: unknown) => {
        if (this.jwks !== undefined) {
          // Try again after the minimum interval, not on every request.
          this.jwks.fetchedAt = this.now().getTime();
          this.jwks.until = Math.max(this.jwks.until, this.jwks.fetchedAt + JWKS_REFRESH_MIN_MS);
          return this.jwks.keys;
        }
        throw err;
      })
      .finally(() => {
        this.jwksLoad = undefined;
      });
    return this.jwksLoad;
  }

  async keys(): Promise<VerifyingKey[]> {
    if (this.jwks !== undefined && this.now().getTime() < this.jwks.until) return this.jwks.keys;
    return this.loadKeys();
  }

  async refresh(): Promise<VerifyingKey[]> {
    if (
      this.jwks !== undefined &&
      this.now().getTime() - this.jwks.fetchedAt < JWKS_REFRESH_MIN_MS
    ) {
      return this.jwks.keys;
    }
    return this.loadKeys();
  }

  /** Where to send the browser to sign in. */
  async authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): Promise<string> {
    const { authorizationEndpoint } = await this.metadata();
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('redirect_uri', this.config.redirectUrl);
    url.searchParams.set('scope', this.config.scopes.join(' '));
    url.searchParams.set('state', input.state);
    url.searchParams.set('nonce', input.nonce);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  /**
   * Trades the code for tokens and returns the verified ID token's claims.
   * A confidential client authenticates with client_secret_basic; a public
   * one sends its client_id and relies on the PKCE verifier.
   */
  async exchange(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<IdTokenClaims> {
    const { tokenEndpoint } = await this.metadata();
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: this.config.redirectUrl,
      code_verifier: input.codeVerifier,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (this.config.clientSecret === undefined) {
      form.set('client_id', this.config.clientId);
    } else {
      // RFC 6749 2.3.1: each part form-encoded before joining.
      const id = encodeURIComponent(this.config.clientId);
      const secret = encodeURIComponent(this.config.clientSecret);
      headers.authorization = `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
    }
    const res = await this.request(tokenEndpoint, { method: 'POST', headers, body: form });
    const body = await this.json(res, tokenEndpoint);
    if (!res.ok) {
      const error = typeof body.error === 'string' ? body.error : `status ${res.status}`;
      throw new OidcError(`token endpoint refused the code: ${error}`);
    }
    if (typeof body.id_token !== 'string') throw new OidcError('token response has no id_token');
    return verifyIdToken(body.id_token, this, {
      issuer: this.config.issuer,
      clientId: this.config.clientId,
      nonce: input.nonce,
      now: this.now(),
    });
  }
}

/** RFC 7636 S256: the challenge is the base64url SHA-256 of the verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Reads the groups claim: a list of strings, or one string. A dotted name
 * reaches into nested objects (`realm_access.roles`) when no claim has the
 * whole name.
 */
export function groupsOf(claims: Record<string, unknown>, claim: string): string[] {
  let value: unknown = claims[claim];
  if (value === undefined && claim.includes('.')) {
    value = claim.split('.').reduce<unknown>((at, part) => {
      if (typeof at !== 'object' || at === null || Array.isArray(at)) return undefined;
      return (at as Record<string, unknown>)[part];
    }, claims);
  }
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === 'string');
  return [];
}

/** The highest role any of the groups maps to, else the default (null refuses sign-in). */
export function roleForGroups(
  groups: readonly string[],
  map: Readonly<Record<string, Role>>,
  fallback: Role | null,
): Role | null {
  let best: Role | null = null;
  for (const g of groups) {
    const role = Object.hasOwn(map, g) ? map[g] : undefined;
    if (role !== undefined && (best === null || RANK[role] > RANK[best])) best = role;
  }
  return best ?? fallback;
}

/** Only same-site paths, so `next` can't send anyone elsewhere after sign-in. */
export function safeNext(next: unknown): string {
  if (typeof next !== 'string' || next.length > 1024) return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  for (let i = 0; i < next.length; i++) {
    const c = next.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return '/';
  }
  return next;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Why a callback failed; the sign-in page shows a message for each. */
export type SignInFailure =
  'state' | 'denied' | 'failed' | 'email' | 'no_role' | 'disabled' | 'conflict' | 'unavailable';

class SignInRefused extends Error {
  constructor(
    readonly reason: SignInFailure,
    message: string,
  ) {
    super(message);
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

export interface SsoUser {
  id: string;
  email: string;
  role: Role;
  created: boolean;
}

/**
 * Finds or creates the user for verified claims and brings their role in line
 * with their groups. A user is found by provider subject first; a password
 * user is linked by email only when the provider says the email is verified,
 * so an unverified address can't take over an account. A role change ends the
 * user's sessions, as an admin's change does.
 */
export async function upsertSsoUser(
  db: Db,
  config: OidcConfig,
  claims: IdTokenClaims,
): Promise<SsoUser> {
  const rawEmail = claims.email;
  if (typeof rawEmail !== 'string' || rawEmail.length > 254 || !EMAIL.test(rawEmail)) {
    throw new SignInRefused('email', 'ID token has no usable email claim');
  }
  if (claims.email_verified === false) {
    throw new SignInRefused('email', 'provider says the email is not verified');
  }
  const email = rawEmail.toLowerCase();
  const role = roleForGroups(
    groupsOf(claims, config.groupsClaim),
    config.roleMap,
    config.defaultRole,
  );
  if (role === null) throw new SignInRefused('no_role', `${email} is in no group with a role`);
  const name =
    typeof claims.name === 'string' && claims.name.trim() !== ''
      ? claims.name.trim().slice(0, 100)
      : (email.split('@')[0] ?? email);
  const actor = { id: null, name: config.name };

  try {
    return await db.transaction().execute(async (trx) => {
      const columns = ['id', 'email', 'name', 'role', 'disabled_at', 'oidc_subject'] as const;
      let user = await trx
        .selectFrom('users')
        .select(columns)
        .where('oidc_issuer', '=', claims.iss)
        .where('oidc_subject', '=', claims.sub)
        .forUpdate()
        .executeTakeFirst();
      if (user === undefined) {
        const byEmail = await trx
          .selectFrom('users')
          .select(columns)
          .where('email', '=', email)
          .forUpdate()
          .executeTakeFirst();
        if (byEmail !== undefined) {
          if (byEmail.disabled_at !== null) {
            throw new SignInRefused('disabled', `${email} is disabled`);
          }
          if (byEmail.oidc_subject !== null) {
            throw new SignInRefused('conflict', `${email} is linked to another identity`);
          }
          if (claims.email_verified !== true) {
            throw new SignInRefused(
              'conflict',
              `${email} has a password account and the provider does not say the email is verified`,
            );
          }
          await trx
            .updateTable('users')
            .set({ oidc_issuer: claims.iss, oidc_subject: claims.sub })
            .where('id', '=', byEmail.id)
            .execute();
          await recordAudit(trx, {
            projectId: null,
            actor,
            action: 'user.link',
            targetType: 'user',
            targetKey: email,
            after: { issuer: claims.iss, subject: claims.sub },
          });
          user = byEmail;
        }
      }
      if (user === undefined) {
        const row = await trx
          .insertInto('users')
          .values({
            email,
            name,
            role,
            password_hash: NO_PASSWORD,
            oidc_issuer: claims.iss,
            oidc_subject: claims.sub,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow();
        await recordAudit(trx, {
          projectId: null,
          actor,
          action: 'user.create',
          targetType: 'user',
          targetKey: email,
          after: { email, name, role },
        });
        return { id: row.id, email, role, created: true };
      }
      if (user.disabled_at !== null) throw new SignInRefused('disabled', `${email} is disabled`);
      if (user.role !== role || user.email !== email) {
        await trx.updateTable('users').set({ role, email }).where('id', '=', user.id).execute();
        if (user.role !== role) {
          await trx.deleteFrom('sessions').where('user_id', '=', user.id).execute();
        }
        await recordAudit(trx, {
          projectId: null,
          actor,
          action: 'user.update',
          targetType: 'user',
          targetKey: email,
          before: { email: user.email, role: user.role },
          after: { email, role },
        });
      }
      return { id: user.id, email, role, created: false };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new SignInRefused('conflict', `${email} is taken by another user`);
    }
    throw err;
  }
}

export async function pruneOidcLogins(db: Db, now: Date): Promise<number> {
  const r = await db.deleteFrom('oidc_logins').where('expires_at', '<=', now).executeTakeFirst();
  return Number(r.numDeletedRows);
}

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export interface OidcRouteOptions {
  provider: OidcProvider;
  secureCookie: (request: FastifyRequest) => boolean;
}

/**
 * The two browser routes: /auth/oidc/login sends the browser to the
 * provider, and /auth/oidc/callback signs it in. They sit outside /api
 * because they answer with redirects, not JSON; every failure lands on the
 * sign-in page with `?sso_error=<reason>` and the detail in the log.
 */
export function oidcRoutes(ctx: Context, options: OidcRouteOptions) {
  const { provider } = options;
  const config = provider.config;

  const stateCookie = (request: FastifyRequest) => ({
    path: '/auth/oidc',
    httpOnly: true,
    // Lax: the provider's redirect back is a top-level GET, which carries it.
    sameSite: 'lax' as const,
    secure: options.secureCookie(request),
  });

  const fail = (
    request: FastifyRequest,
    reply: FastifyReply,
    reason: SignInFailure,
    err: unknown,
  ): FastifyReply => {
    const level = reason === 'unavailable' || reason === 'failed' ? 'warn' : 'info';
    request.log[level](
      { reason, err: err instanceof Error ? err.message : String(err) },
      'single sign-on refused',
    );
    ctx.metrics.oidcSignIns.inc({ result: reason });
    return reply.redirect(`/sign-in?sso_error=${reason}`, 302);
  };

  return async (server: FastifyInstance): Promise<void> => {
    server.addHook('onSend', async (_request, reply) => {
      void reply.header('cache-control', 'no-store');
    });

    server.get(OIDC_LOGIN_PATH, async (request, reply) => {
      const next = safeNext((request.query as Record<string, unknown>).next);
      const state = randomToken();
      const nonce = randomToken();
      const codeVerifier = randomToken();
      let location: string;
      try {
        location = await provider.authorizationUrl({
          state,
          nonce,
          codeChallenge: pkceChallenge(codeVerifier),
        });
      } catch (err) {
        return fail(request, reply, 'unavailable', err);
      }
      await ctx.db
        .insertInto('oidc_logins')
        .values({
          state_hash: hash(state),
          code_verifier: codeVerifier,
          nonce,
          next,
          expires_at: new Date(ctx.now().getTime() + LOGIN_TTL_MS),
        })
        .execute();
      void reply.setCookie(OIDC_STATE_COOKIE, state, {
        ...stateCookie(request),
        maxAge: LOGIN_TTL_MS / 1000,
      });
      return reply.redirect(location, 302);
    });

    server.get(OIDC_CALLBACK_PATH, async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      const state = typeof query.state === 'string' ? query.state : '';
      const held = request.cookies[OIDC_STATE_COOKIE] ?? '';
      void reply.clearCookie(OIDC_STATE_COOKIE, stateCookie(request));
      if (state === '' || state.length > 100) {
        return fail(request, reply, 'state', 'callback without state');
      }
      // The state must also be in this browser's cookie, so a callback URL
      // started by someone else can't sign this browser in as them.
      if (!safeEqual(state, held)) {
        return fail(request, reply, 'state', 'state does not match this browser');
      }
      const login = await ctx.db
        .deleteFrom('oidc_logins')
        .where('state_hash', '=', hash(state))
        .returning(['code_verifier', 'nonce', 'next', 'expires_at'])
        .executeTakeFirst();
      if (login === undefined || login.expires_at <= ctx.now()) {
        return fail(request, reply, 'state', 'unknown, used or expired state');
      }
      if (typeof query.error === 'string') {
        return fail(request, reply, 'denied', `provider answered ${query.error.slice(0, 100)}`);
      }
      if (typeof query.code !== 'string' || query.code === '' || query.code.length > 4096) {
        return fail(request, reply, 'failed', 'callback without code');
      }

      let claims: IdTokenClaims;
      try {
        claims = await provider.exchange({
          code: query.code,
          codeVerifier: login.code_verifier,
          nonce: login.nonce,
        });
      } catch (err) {
        if (err instanceof OidcError || err instanceof JwtError) {
          return fail(request, reply, 'failed', err);
        }
        throw err;
      }

      let user: SsoUser;
      try {
        user = await upsertSsoUser(ctx.db, config, claims);
      } catch (err) {
        if (err instanceof SignInRefused) return fail(request, reply, err.reason, err);
        throw err;
      }
      const session = await createSession(ctx.db, ctx.config, user.id, ctx.now());
      void reply.setCookie(SESSION_COOKIE, session.token, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: options.secureCookie(request),
        expires: session.expiresAt,
      });
      request.log.info(
        { userId: user.id, role: user.role, created: user.created },
        'signed in with single sign-on',
      );
      ctx.metrics.oidcSignIns.inc({ result: 'ok' });
      return reply.redirect(login.next, 302);
    });
  };
}
