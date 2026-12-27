import type { LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { makeKey, signJwt, TestOidcProvider } from '../../test/oidc-provider.js';
import { addUser, PASSWORD, signIn } from '../../test/session.js';
import type { OidcConfig } from '../config.js';
import {
  groupsOf,
  OIDC_STATE_COOKIE,
  OidcProvider,
  pkceChallenge,
  pruneOidcLogins,
  roleForGroups,
  safeNext,
} from './oidc.js';

const CLIENT = 'flagship-admin';
const SECRET = 'a:secret/with&odd=chars';
const REDIRECT = 'http://flagship.test/auth/oidc/callback';

let idp: TestOidcProvider;
let t: TestApp;
let clock = new Date();

function oidcConfig(overrides: Partial<OidcConfig> = {}): OidcConfig {
  return {
    issuer: idp.issuer,
    clientId: CLIENT,
    clientSecret: SECRET,
    redirectUrl: REDIRECT,
    scopes: ['openid', 'email', 'profile'],
    groupsClaim: 'groups',
    roleMap: { 'flag-admins': 'admin', engineers: 'editor', staff: 'viewer' },
    defaultRole: null,
    name: 'Example SSO',
    allowHttp: false,
    ...overrides,
  };
}

beforeAll(async () => {
  idp = await new TestOidcProvider({ clientId: CLIENT, clientSecret: SECRET }).start();
  t = await testApp({ oidc: oidcConfig() }, { now: () => clock });
});
afterAll(async () => {
  await t.close();
  await idp.stop();
});
beforeEach(() => {
  clock = new Date();
  idp.user = {
    sub: 'ada-1',
    email: 'Ada@Example.com',
    email_verified: true,
    name: 'Ada Lovelace',
    groups: ['engineers'],
  };
  idp.tamper = undefined;
  idp.idToken = undefined;
  idp.authorizeError = undefined;
  idp.down = false;
});

function cookieValue(res: LightMyRequestResponse, name: string): string | undefined {
  const all = res.headers['set-cookie'];
  const list = Array.isArray(all) ? all : all === undefined ? [] : [all];
  const line = list.find((c) => c.startsWith(`${name}=`));
  return line?.split(';')[0]?.slice(name.length + 1);
}

function setCookie(res: LightMyRequestResponse, name: string): string | undefined {
  const all = res.headers['set-cookie'];
  const list = Array.isArray(all) ? all : all === undefined ? [] : [all];
  return list.find((c) => c.startsWith(`${name}=`));
}

interface Started {
  login: LightMyRequestResponse;
  state: string;
  authorize: URL;
}

async function start(app: TestApp = t, next?: string): Promise<Started> {
  const login = await app.app.server.inject({
    method: 'GET',
    url:
      next === undefined ? '/auth/oidc/login' : `/auth/oidc/login?next=${encodeURIComponent(next)}`,
  });
  expect(login.statusCode).toBe(302);
  const state = cookieValue(login, OIDC_STATE_COOKIE) ?? '';
  return { login, state, authorize: new URL(String(login.headers.location)) };
}

/** Follows the provider's authorization endpoint, as a browser would, to the callback URL. */
async function authorize(started: Started): Promise<URL> {
  const res = await fetch(started.authorize, { redirect: 'manual' });
  expect(res.status).toBe(302);
  return new URL(String(res.headers.get('location')));
}

async function callback(
  callbackUrl: URL,
  state: string | undefined,
  app: TestApp = t,
): Promise<LightMyRequestResponse> {
  return app.app.server.inject({
    method: 'GET',
    url: `${callbackUrl.pathname}${callbackUrl.search}`,
    headers: state === undefined ? {} : { cookie: `${OIDC_STATE_COOKIE}=${state}` },
  });
}

/** The whole browser round trip; returns the callback's answer. */
async function sso(next?: string, app: TestApp = t): Promise<LightMyRequestResponse> {
  const started = await start(app, next);
  return callback(await authorize(started), started.state, app);
}

async function sessionOf(res: LightMyRequestResponse, app: TestApp = t) {
  const token = cookieValue(res, 'flagship_session');
  expect(token).toBeDefined();
  const me = await app.app.server.inject({
    method: 'GET',
    url: '/api/session',
    headers: { cookie: `flagship_session=${token}` },
  });
  expect(me.statusCode).toBe(200);
  return me.json<{ user: { id: string; email: string; name: string; role: string } }>().user;
}

function refused(res: LightMyRequestResponse, reason: string): void {
  expect(res.statusCode).toBe(302);
  expect(res.headers.location).toBe(`/sign-in?sso_error=${reason}`);
  expect(cookieValue(res, 'flagship_session')).toBeUndefined();
}

describe('sign-in with OIDC', () => {
  it('is offered to the sign-in page by name, before anyone is signed in', async () => {
    const res = await t.app.server.inject({ method: 'GET', url: '/api/session/options' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ sso: { name: 'Example SSO', loginPath: '/auth/oidc/login' } });
  });

  it('sends the browser to the provider with PKCE, state and nonce, bound by a cookie', async () => {
    const { login, state, authorize: url } = await start(t, '/projects/demo?tab=flags');
    expect(`${url.origin}${url.pathname}`).toBe(`${idp.issuer}/authorize`);
    const q = url.searchParams;
    expect(q.get('response_type')).toBe('code');
    expect(q.get('client_id')).toBe(CLIENT);
    expect(q.get('redirect_uri')).toBe(REDIRECT);
    expect(q.get('scope')).toBe('openid email profile');
    expect(q.get('state')).toBe(state);
    expect(state).toMatch(/^[\w-]{43}$/);
    expect(q.get('nonce')).toMatch(/^[\w-]{43}$/);
    expect(q.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(q.get('code_challenge_method')).toBe('S256');
    const cookie = setCookie(login, OIDC_STATE_COOKIE) ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/auth/oidc');
    expect(cookie).toContain('Max-Age=600');
    expect(login.headers['cache-control']).toBe('no-store');

    // Only hashes of the state are stored; the verifier matches the challenge.
    const rows = await t.db.selectFrom('oidc_logins').selectAll().execute();
    const row = rows.find((r) => r.nonce === q.get('nonce'));
    expect(row?.state_hash.toString('base64url')).not.toBe(state);
    expect(pkceChallenge(row?.code_verifier ?? '')).toBe(q.get('code_challenge'));
    expect(row?.next).toBe('/projects/demo?tab=flags');
  });

  it('creates the user with the role of their highest group and signs them in', async () => {
    idp.user.groups = ['staff', 'engineers', 'unmapped'];
    const res = await sso('/projects/demo');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/projects/demo');
    const cookie = setCookie(res, 'flagship_session') ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(setCookie(res, OIDC_STATE_COOKIE)).toMatch(/^flagship_oidc=;.*Expires=Thu, 01 Jan 1970/);
    expect(await sessionOf(res)).toMatchObject({
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      role: 'editor',
    });

    // A confidential client: client_secret_basic, the verifier and the same redirect URI.
    expect(idp.lastToken?.form.get('client_id')).toBeNull();
    expect(idp.lastToken?.form.get('code_verifier')).toMatch(/^[\w-]{43}$/);
    expect(idp.lastToken?.form.get('redirect_uri')).toBe(REDIRECT);

    const user = await t.db
      .selectFrom('users')
      .select(['oidc_issuer', 'oidc_subject', 'password_hash'])
      .where('email', '=', 'ada@example.com')
      .executeTakeFirstOrThrow();
    expect(user).toEqual({ oidc_issuer: idp.issuer, oidc_subject: 'ada-1', password_hash: 'oidc' });
    const audit = await t.db
      .selectFrom('audit_log')
      .select(['actor_name', 'after'])
      .where('action', '=', 'user.create')
      .where('target_key', '=', 'ada@example.com')
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({
      actor_name: 'Example SSO',
      after: { email: 'ada@example.com', name: 'Ada Lovelace', role: 'editor' },
    });
  });

  it('follows group changes on each sign-in and ends the old sessions when the role changes', async () => {
    const first = await sso();
    const before = await sessionOf(first);
    const oldCookie = `flagship_session=${cookieValue(first, 'flagship_session') ?? ''}`;

    idp.user.groups = ['flag-admins'];
    idp.user.email = 'ada.lovelace@example.com';
    const second = await sso();
    const after = await sessionOf(second);
    expect(after).toMatchObject({
      id: before.id,
      role: 'admin',
      email: 'ada.lovelace@example.com',
    });
    const stale = await t.app.server.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: oldCookie },
    });
    expect(stale.statusCode).toBe(401);
    const audit = await t.db
      .selectFrom('audit_log')
      .select(['before', 'after'])
      .where('action', '=', 'user.update')
      .where('target_key', '=', 'ada.lovelace@example.com')
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({
      before: { email: 'ada@example.com', role: 'editor' },
      after: { email: 'ada.lovelace@example.com', role: 'admin' },
    });

    // Same groups again: nothing changes, and the session from before stays.
    const third = await sso();
    expect((await sessionOf(third)).id).toBe(before.id);
    expect((await sessionOf(second)).role).toBe('admin');
  });

  it('refuses users in no mapped group unless there is a default role', async () => {
    idp.user = { sub: 'nobody-1', email: 'nobody@example.com', groups: ['contractors'] };
    refused(await sso(), 'no_role');
    idp.user.groups = undefined;
    refused(await sso(), 'no_role');

    const withDefault = await testApp({ oidc: oidcConfig({ defaultRole: 'viewer' }) });
    try {
      expect(await sessionOf(await sso(undefined, withDefault), withDefault)).toMatchObject({
        email: 'nobody@example.com',
        role: 'viewer',
      });
    } finally {
      await withDefault.close();
    }
  });

  it('only returns to same-site paths', async () => {
    for (const next of ['//evil.example.com', 'https://evil.example.com', '/\\evil.example.com']) {
      expect((await sso(next)).headers.location).toBe('/');
    }
  });
});

describe('callback state', () => {
  it('is single use', async () => {
    const started = await start();
    const url = await authorize(started);
    expect((await callback(url, started.state)).headers.location).toBe('/');
    refused(await callback(url, started.state), 'state');
  });

  it('must match the cookie of the browser that began the sign-in', async () => {
    const started = await start();
    const url = await authorize(started);
    // A callback URL from someone else's sign-in, opened in this browser.
    refused(await callback(url, undefined), 'state');
    const mine = await start();
    refused(await callback(url, mine.state), 'state');
    // The other browser can still finish its own sign-in.
    expect((await callback(url, started.state)).headers.location).toBe('/');
  });

  it('expires after ten minutes, and the scheduler prunes expired sign-ins', async () => {
    const started = await start();
    const url = await authorize(started);
    clock = new Date(clock.getTime() + 10 * 60_000 + 1);
    refused(await callback(url, started.state), 'state');

    await start();
    expect(
      await pruneOidcLogins(t.db, new Date(clock.getTime() + 10 * 60_000 + 1)),
    ).toBeGreaterThan(0);
    expect(await t.db.selectFrom('oidc_logins').selectAll().execute()).toEqual([]);
  });

  it('is required, and an overlong one is refused', async () => {
    refused(await callback(new URL('http://x/auth/oidc/callback?code=abc'), undefined), 'state');
    const long = 'a'.repeat(101);
    refused(
      await callback(new URL(`http://x/auth/oidc/callback?state=${long}&code=c`), long),
      'state',
    );
  });
});

describe('refusals', () => {
  it('when the provider answers with an error', async () => {
    idp.authorizeError = 'access_denied';
    refused(await sso(), 'denied');
  });

  it('when the callback has no code', async () => {
    const started = await start();
    const url = await authorize(started);
    url.searchParams.delete('code');
    refused(await callback(url, started.state), 'failed');
  });

  it('when the token endpoint refuses the code or the PKCE verifier', async () => {
    const started = await start();
    const url = await authorize(started);
    // Swap the stored verifier: the provider must refuse the exchange.
    await t.db
      .updateTable('oidc_logins')
      .set({ code_verifier: 'x'.repeat(43) })
      .execute();
    refused(await callback(url, started.state), 'failed');
    expect(t.logs.some((l) => l.includes('invalid_grant'))).toBe(true);
  });

  it('when the ID token is forged, expired, for another client or replays a nonce', async () => {
    const forgeries: [string, () => void][] = [
      ['signed by an unknown key', () => (idp.idToken = (c) => signJwt(makeKey('RS256'), c))],
      [
        'signed by a forger reusing the kid',
        () => (idp.idToken = (c) => signJwt(makeKey('RS256', idp.signer.kid), c)),
      ],
      ['expired', () => (idp.tamper = (c) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 120 }))],
      ['for another client', () => (idp.tamper = (c) => ({ ...c, aud: 'other-app' }))],
      ['from another issuer', () => (idp.tamper = (c) => ({ ...c, iss: 'https://evil.example' }))],
      ['with another nonce', () => (idp.tamper = (c) => ({ ...c, nonce: 'old' }))],
      [
        'unsigned',
        () =>
          (idp.idToken = (c) =>
            `${signJwt(idp.signer, c, { alg: 'none' }).split('.').slice(0, 2).join('.')}.AA`),
      ],
    ];
    for (const [label, forge] of forgeries) {
      idp.tamper = undefined;
      idp.idToken = undefined;
      forge();
      const res = await sso();
      expect(res.headers.location, label).toBe('/sign-in?sso_error=failed');
      expect(cookieValue(res, 'flagship_session'), label).toBeUndefined();
    }
  });

  it('when the email is missing or not verified', async () => {
    idp.user = { sub: 'x-1', groups: ['staff'] };
    refused(await sso(), 'email');
    idp.user = { sub: 'x-1', email: 'not-an-email', groups: ['staff'] };
    refused(await sso(), 'email');
    idp.user = { sub: 'x-1', email: 'x@example.com', email_verified: false, groups: ['staff'] };
    refused(await sso(), 'email');
  });

  it('when the user is disabled', async () => {
    idp.user = { sub: 'dis-1', email: 'dis@example.com', groups: ['staff'] };
    const id = (await sessionOf(await sso())).id;
    await t.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', id).execute();
    refused(await sso(), 'disabled');
  });

  it('when the provider is unreachable before discovery', async () => {
    const fresh = await testApp({ oidc: oidcConfig() });
    try {
      idp.down = true;
      const login = await fresh.app.server.inject({ method: 'GET', url: '/auth/oidc/login' });
      refused(login, 'unavailable');
      expect(fresh.app.metrics.registry.render()).toContain(
        'flagship_oidc_sign_ins_total{result="unavailable"} 1',
      );
    } finally {
      await fresh.close();
    }
  });
});

describe('password accounts', () => {
  it('are linked by email only when the provider says it is verified', async () => {
    await addUser(t.db, 'grace@example.com', 'viewer');
    idp.user = { sub: 'grace-1', email: 'grace@example.com', groups: ['engineers'] };
    refused(await sso(), 'conflict');
    idp.user.email_verified = true;
    const linked = await sessionOf(await sso());
    expect(linked).toMatchObject({ email: 'grace@example.com', role: 'editor' });
    // The password still works for a linked account.
    await expect(signIn(t.app.server, 'grace@example.com')).resolves.toBeDefined();
    // A second identity can't claim the same account.
    idp.user = {
      sub: 'grace-2',
      email: 'grace@example.com',
      email_verified: true,
      groups: ['staff'],
    };
    refused(await sso(), 'conflict');
  });

  it('refuses an email change onto another user', async () => {
    await addUser(t.db, 'taken@example.com', 'viewer');
    idp.user = { sub: 'mover-1', email: 'mover@example.com', groups: ['staff'] };
    await sessionOf(await sso());
    idp.user.email = 'taken@example.com';
    refused(await sso(), 'conflict');
  });

  it('give single sign-on users no password to sign in or change with', async () => {
    idp.user = { sub: 'only-sso', email: 'only@example.com', groups: ['staff'] };
    const res = await sso();
    await sessionOf(res);
    for (const password of [PASSWORD, 'oidc']) {
      const attempt = await t.app.server.inject({
        method: 'POST',
        url: '/api/session',
        payload: { email: 'only@example.com', password },
      });
      expect(attempt.statusCode).toBe(401);
      expect(attempt.json()).toMatchObject({
        error: { message: 'email or password is incorrect' },
      });
    }
    const cookie = `flagship_session=${cookieValue(res, 'flagship_session') ?? ''}`;
    const csrf = (
      await t.app.server.inject({ method: 'GET', url: '/api/session', headers: { cookie } })
    ).json<{ csrfToken: string }>().csrfToken;
    const change = await t.app.server.inject({
      method: 'PUT',
      url: '/api/session/password',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { currentPassword: 'oidc', newPassword: 'a brand new password' },
    });
    expect(change.statusCode).toBe(409);
    expect(change.json()).toMatchObject({ error: { message: /single sign-on/ } });
  });
});

describe('provider keys', () => {
  let provider: OidcProvider;
  let now: Date;
  const fetches = () => idp.hits.get('/jwks') ?? 0;

  let saved: Pick<TestOidcProvider, 'keys' | 'signer'>;

  beforeEach(() => {
    now = new Date('2030-01-01T00:00:00Z');
    provider = new OidcProvider({ config: oidcConfig(), now: () => now });
    idp.jwksCacheControl = 'max-age=300';
    saved = { keys: idp.keys, signer: idp.signer };
  });
  afterEach(() => {
    idp.keys = saved.keys;
    idp.signer = saved.signer;
  });

  it('are fetched once and cached for the max-age, concurrent callers sharing one fetch', async () => {
    const start = fetches();
    const lists = await Promise.all([provider.keys(), provider.keys(), provider.keys()]);
    expect(lists[0]).toHaveLength(2);
    expect(fetches() - start).toBe(1);
    now = new Date(now.getTime() + 299_000);
    await provider.keys();
    expect(fetches() - start).toBe(1);
    now = new Date(now.getTime() + 2000);
    await provider.keys();
    expect(fetches() - start).toBe(2);
  });

  it('are kept between one minute and a day whatever the max-age says', async () => {
    idp.jwksCacheControl = 'public, max-age=1';
    const start = fetches();
    await provider.keys();
    now = new Date(now.getTime() + 59_000);
    await provider.keys();
    expect(fetches() - start).toBe(1);
    idp.jwksCacheControl = 'max-age=999999';
    now = new Date(now.getTime() + 2000);
    await provider.keys();
    now = new Date(now.getTime() + 86_400_000 - 1000);
    await provider.keys();
    expect(fetches() - start).toBe(2);
    now = new Date(now.getTime() + 2000);
    await provider.keys();
    expect(fetches() - start).toBe(3);
  });

  it('are fetched again on rotation, at most every 30 seconds for unknown kids', async () => {
    await provider.keys();
    const start = fetches();
    await provider.refresh();
    expect(fetches() - start).toBe(0);
    now = new Date(now.getTime() + 30_000);
    const rotated = idp.rotate('ES256');
    const keys = await provider.refresh();
    expect(fetches() - start).toBe(1);
    expect(keys.map((k) => k.kid)).toEqual([rotated.kid]);
  });

  it('survive a provider outage once fetched', async () => {
    const keys = await provider.keys();
    await provider.metadata();
    idp.down = true;
    try {
      now = new Date(now.getTime() + 3 * 3_600_000);
      expect(await provider.keys()).toEqual(keys);
      expect(await provider.metadata()).toMatchObject({ issuer: idp.issuer });
      const start = fetches();
      // The failure is not retried on every request.
      await provider.keys();
      expect(fetches() - start).toBe(0);
    } finally {
      idp.down = false;
    }
  });

  it('are refused when nothing was fetched yet and the provider is down', async () => {
    idp.down = true;
    try {
      await expect(provider.keys()).rejects.toThrow(/answered 500/);
    } finally {
      idp.down = false;
    }
  });

  it('pick up a rotation in a real sign-in, with one extra fetch', async () => {
    await sso();
    const start = fetches();
    await sso();
    expect(fetches() - start).toBe(0);
    clock = new Date(clock.getTime() + 31_000);
    idp.rotate('ES256');
    expect((await sso()).headers.location).toBe('/');
    expect(fetches() - start).toBe(1);
  });
});

describe('discovery', () => {
  afterEach(() => {
    idp.discovery = {};
  });

  async function discoveryError(config: Partial<OidcConfig> = {}): Promise<string> {
    const p = new OidcProvider({ config: oidcConfig(config), now: () => new Date() });
    return p.metadata().then(
      () => 'no error',
      (e: unknown) => (e as Error).message,
    );
  }

  it('must name exactly the configured issuer', async () => {
    idp.discovery = { issuer: `${idp.issuer}/` };
    expect(await discoveryError()).toMatch(/discovery issuer .* is not/);
  });

  it('must support PKCE with S256 when it lists methods', async () => {
    idp.discovery = { code_challenge_methods_supported: ['plain'] };
    expect(await discoveryError()).toBe('provider does not support PKCE with S256');
    idp.discovery = { code_challenge_methods_supported: undefined };
    expect(await discoveryError()).toBe('no error');
  });

  it('must give usable endpoints', async () => {
    idp.discovery = { token_endpoint: undefined };
    expect(await discoveryError()).toBe('discovery has no token_endpoint');
    idp.discovery = { jwks_uri: 'not a url' };
    expect(await discoveryError()).toBe('discovery jwks_uri is not a URL');
    idp.discovery = { authorization_endpoint: 'ftp://idp.example.com/authorize' };
    expect(await discoveryError()).toBe('discovery authorization_endpoint is not http(s)');
    idp.discovery = { token_endpoint: 'http://idp.example.com/token' };
    expect(await discoveryError()).toBe('discovery token_endpoint must be https://');
    expect(await discoveryError({ allowHttp: true })).toBe('no error');
  });

  it('must answer a JSON object of reasonable size', async () => {
    const answer = (body: string, headers: Record<string, string> = {}) =>
      new OidcProvider({
        config: oidcConfig(),
        now: () => new Date(),
        fetch: async () => new Response(body, { status: 200, headers }),
      })
        .metadata()
        .then(
          () => 'no error',
          (e: unknown) => (e as Error).message,
        );
    expect(await answer('<html>')).toMatch(/did not answer JSON/);
    expect(await answer('[1]')).toMatch(/did not answer a JSON object/);
    expect(await answer('{}', { 'content-length': String(2 * 1024 * 1024) })).toMatch(/too much/);
    expect(await answer(`{"x":"${'a'.repeat(1024 * 1024)}"}`)).toMatch(/too much/);
  });

  it('reports a provider it cannot reach', async () => {
    const p = new OidcProvider({
      config: oidcConfig({ issuer: 'http://127.0.0.1:1' }),
      now: () => new Date(),
      timeoutMs: 2000,
    });
    await expect(p.metadata()).rejects.toThrow(/^http:\/\/127\.0\.0\.1:1\/\.well-known/);
  });
});

describe('a public client', () => {
  it('sends its client_id with the PKCE verifier and no secret', async () => {
    const pub = await new TestOidcProvider({ clientId: 'spa' }).start();
    const app = await testApp({
      oidc: {
        ...oidcConfig(),
        issuer: pub.issuer,
        clientId: 'spa',
        clientSecret: undefined,
        defaultRole: 'viewer',
      },
    });
    try {
      pub.user = { sub: 'p-1', email: 'pub@example.com' };
      const res = await sso(undefined, app);
      expect(await sessionOf(res, app)).toMatchObject({ role: 'viewer' });
      expect(pub.lastToken?.authorization).toBeUndefined();
      expect(pub.lastToken?.form.get('client_id')).toBe('spa');
    } finally {
      await app.close();
      await pub.stop();
    }
  });
});

describe('without OIDC configured', () => {
  it('has no sign-in routes', async () => {
    const plain = await testApp();
    try {
      const res = await plain.app.server.inject({ method: 'GET', url: '/auth/oidc/login' });
      expect(res.statusCode).toBe(404);
      const options = await plain.app.server.inject({ method: 'GET', url: '/api/session/options' });
      expect(options.json()).toEqual({ sso: null });
    } finally {
      await plain.close();
    }
  });
});

describe('group mapping', () => {
  const map = { admins: 'admin', devs: 'editor', all: 'viewer' } as const;

  it('takes the highest role of the mapped groups, else the default', () => {
    expect(roleForGroups(['all', 'devs'], map, null)).toBe('editor');
    expect(roleForGroups(['devs', 'admins', 'all'], map, null)).toBe('admin');
    expect(roleForGroups(['other'], map, 'viewer')).toBe('viewer');
    expect(roleForGroups([], map, null)).toBeNull();
    // Not fooled by names on Object.prototype.
    expect(roleForGroups(['constructor', '__proto__', 'toString'], map, null)).toBeNull();
  });

  it('reads a list, a single string or a dotted path', () => {
    expect(groupsOf({ groups: ['a', 2, 'b'] }, 'groups')).toEqual(['a', 'b']);
    expect(groupsOf({ groups: 'a' }, 'groups')).toEqual(['a']);
    expect(groupsOf({ groups: { a: 1 } }, 'groups')).toEqual([]);
    expect(groupsOf({ realm_access: { roles: ['x'] } }, 'realm_access.roles')).toEqual(['x']);
    expect(groupsOf({ 'realm_access.roles': ['flat'] }, 'realm_access.roles')).toEqual(['flat']);
    expect(groupsOf({ realm_access: ['x'] }, 'realm_access.roles')).toEqual([]);
    expect(groupsOf({}, 'a.b.c')).toEqual([]);
  });

  it('keeps next to same-site paths', () => {
    expect(safeNext('/flags?x=1')).toBe('/flags?x=1');
    expect(safeNext(undefined)).toBe('/');
    expect(safeNext(['/a'])).toBe('/');
    expect(safeNext('flags')).toBe('/');
    expect(safeNext('/a\nb')).toBe('/');
    expect(safeNext(`/${'a'.repeat(1024)}`)).toBe('/');
  });
});
