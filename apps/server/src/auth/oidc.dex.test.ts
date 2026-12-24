import { createHmac, createPublicKey } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import {
  Dex,
  DEX_REDIRECT,
  DEX_USER,
  FLAGSHIP_CLIENT,
  OTHER_CLIENT,
  PUBLIC_CLIENT,
} from '../../test/dex.js';
import { makeKey, signJwt } from '../../test/oidc-provider.js';
import type { OidcConfig } from '../config.js';
import { decodeJwt, verifyIdToken } from './jwt.js';
import { OIDC_STATE_COOKIE, OidcError, OidcProvider, pkceChallenge } from './oidc.js';

/**
 * Sign-in against Dex, a real OpenID provider, in Testcontainers: the code
 * flow end to end through flagship's routes, and the ID tokens Dex issues
 * (and forgeries of them) against flagship's verifier with Dex's own keys.
 * oidc.test.ts covers the same code against a scriptable provider.
 */

let dex: Dex;
let t: TestApp;
let clock = new Date();

function oidcConfig(overrides: Partial<OidcConfig> = {}): OidcConfig {
  return {
    issuer: dex.issuer,
    clientId: FLAGSHIP_CLIENT.id,
    clientSecret: FLAGSHIP_CLIENT.secret,
    redirectUrl: DEX_REDIRECT,
    scopes: ['openid', 'email', 'profile', 'groups'],
    groupsClaim: 'groups',
    roleMap: { authors: 'editor' },
    defaultRole: null,
    name: 'Dex',
    allowHttp: false,
    ...overrides,
  };
}

/** A provider of our own over Dex, as the server builds one, on the test clock. */
function provider(overrides: Partial<OidcConfig> = {}): OidcProvider {
  return new OidcProvider({ config: oidcConfig(overrides), now: () => clock });
}

beforeAll(async () => {
  dex = await Dex.start();
  t = await testApp({ oidc: oidcConfig() }, { now: () => clock });
});
afterAll(async () => {
  await t.close();
  await dex.stop();
});
beforeEach(() => {
  clock = new Date();
});

function cookieValue(res: LightMyRequestResponse, name: string): string | undefined {
  const all = res.headers['set-cookie'];
  const list = Array.isArray(all) ? all : all === undefined ? [] : [all];
  const line = list.find((c) => c.startsWith(`${name}=`));
  return line?.split(';')[0]?.slice(name.length + 1);
}

interface Started {
  state: string;
  authorize: URL;
}

async function start(app: TestApp = t): Promise<Started> {
  const login = await app.app.server.inject({ method: 'GET', url: '/auth/oidc/login?next=/flags' });
  expect(login.statusCode).toBe(302);
  return {
    state: cookieValue(login, OIDC_STATE_COOKIE) ?? '',
    authorize: new URL(String(login.headers.location)),
  };
}

async function callback(
  url: URL,
  state: string,
  app: TestApp = t,
): Promise<LightMyRequestResponse> {
  return app.app.server.inject({
    method: 'GET',
    url: `${url.pathname}${url.search}`,
    headers: { cookie: `${OIDC_STATE_COOKIE}=${state}` },
  });
}

async function sso(app: TestApp = t): Promise<LightMyRequestResponse> {
  const started = await start(app);
  return callback(await dex.authorize(started.authorize), started.state, app);
}

async function sessionUser(res: LightMyRequestResponse, app: TestApp = t) {
  expect(res.statusCode).toBe(302);
  expect(res.headers.location).toBe('/flags');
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

/** The claims part of a compact JWS, decoded. */
function claimsOf(token: string): Record<string, unknown> {
  return decodeJwt(token).payload;
}

/** Replaces the claims of a token and keeps its header and signature. */
function withClaims(token: string, claims: Record<string, unknown>): string {
  const [header, , signature] = token.split('.');
  return `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
}

describe('sign-in through Dex', () => {
  it('runs the code flow with PKCE, state and nonce and creates the user with the mapped role', async () => {
    const started = await start();
    const auth = started.authorize;
    expect(`${auth.origin}${auth.pathname}`).toBe(`${dex.issuer}/auth`);
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('scope')).toBe('openid email profile groups');

    const back = await dex.authorize(auth);
    // Dex sends back our state untouched, and a code.
    expect(back.searchParams.get('state')).toBe(started.state);
    expect(back.searchParams.get('code')).toMatch(/^\w+$/);

    const user = await sessionUser(await callback(back, started.state));
    expect(user).toMatchObject({ email: DEX_USER.email, name: DEX_USER.name, role: 'editor' });
    const row = await t.db
      .selectFrom('users')
      .select(['oidc_issuer', 'oidc_subject', 'password_hash'])
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(row.oidc_issuer).toBe(dex.issuer);
    expect(row.oidc_subject).not.toBe('');
    expect(row.password_hash).toBe('oidc');
  });

  it('finds the same user by subject on the next sign-in', async () => {
    const first = await sessionUser(await sso());
    const second = await sessionUser(await sso());
    expect(second.id).toBe(first.id);
    const count = await t.db
      .selectFrom('users')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('oidc_issuer', '=', dex.issuer)
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(1);
  });

  it('is refused when Dex refuses the PKCE verifier', async () => {
    const started = await start();
    const back = await dex.authorize(started.authorize);
    await t.db
      .updateTable('oidc_logins')
      .set({ code_verifier: 'x'.repeat(43) })
      .execute();
    refused(await callback(back, started.state), 'failed');
    expect(t.logs.some((l) => l.includes('invalid_grant'))).toBe(true);
  });

  it('is refused when the client secret is wrong', async () => {
    const wrong = await testApp(
      { oidc: oidcConfig({ clientSecret: 'not-the-secret' }) },
      { now: () => clock },
    );
    try {
      refused(await sso(wrong), 'failed');
      expect(wrong.logs.some((l) => l.includes('token endpoint refused the code'))).toBe(true);
    } finally {
      await wrong.close();
    }
  });

  it('is refused when the ID token has expired by the time it arrives', async () => {
    // Dex issues ID tokens for an hour; this server's clock is two ahead.
    clock = new Date(Date.now() + 2 * 3600_000);
    refused(await sso(), 'failed');
    expect(t.logs.some((l) => l.includes('token has expired'))).toBe(true);
  });

  it('is refused when the ID token is altered on the way', async () => {
    // A forger who can change the token response grants themselves admin.
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input, init);
      if (!String(input instanceof Request ? input.url : input).endsWith('/dex/token')) return res;
      const body = (await res.json()) as { id_token: string };
      const claims = claimsOf(body.id_token);
      body.id_token = withClaims(body.id_token, { ...claims, groups: ['flag-admins'] });
      return new Response(JSON.stringify(body), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      });
    });
    const admins = await testApp(
      { oidc: oidcConfig({ roleMap: { authors: 'viewer', 'flag-admins': 'admin' } }) },
      { now: () => clock },
    );
    try {
      refused(await sso(admins), 'failed');
      expect(admins.logs.some((l) => l.includes('signature does not verify'))).toBe(true);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await admins.close();
    }
  });

  it('works for a public client, which Dex holds to the PKCE verifier', async () => {
    const pub = await testApp(
      { oidc: oidcConfig({ clientId: PUBLIC_CLIENT.id, clientSecret: undefined }) },
      { now: () => clock },
    );
    try {
      expect((await sessionUser(await sso(pub), pub)).email).toBe(DEX_USER.email);

      const started = await start(pub);
      const back = await dex.authorize(started.authorize);
      await pub.db
        .updateTable('oidc_logins')
        .set({ code_verifier: 'y'.repeat(43) })
        .execute();
      refused(await callback(back, started.state, pub), 'failed');
    } finally {
      await pub.close();
    }
  });
});

describe("Dex's ID tokens against the verifier", () => {
  const expectations = (nonce: string) => ({
    issuer: dex.issuer,
    clientId: FLAGSHIP_CLIENT.id,
    nonce,
    now: clock,
  });

  it('accept a genuine token, with the claims Dex put in it', async () => {
    const p = provider();
    const { idToken, nonce } = await dex.idToken(FLAGSHIP_CLIENT);
    const claims = await verifyIdToken(idToken, p, expectations(nonce));
    expect(claims).toMatchObject({
      iss: dex.issuer,
      aud: [FLAGSHIP_CLIENT.id],
      email: DEX_USER.email,
      email_verified: true,
      groups: DEX_USER.groups,
    });
    expect(decodeJwt(idToken).header.alg).toBe('RS256');
    // Keys are fetched once and then served from the cache.
    const second = await dex.idToken(FLAGSHIP_CLIENT);
    await verifyIdToken(second.idToken, p, expectations(second.nonce));
    expect(p.jwksFetches).toBe(1);
  });

  it('refuse forgeries of a genuine token', async () => {
    const p = provider();
    const { idToken, nonce } = await dex.idToken(FLAGSHIP_CLIENT);
    const claims = claimsOf(idToken);
    const { kid } = decodeJwt(idToken).header;
    const jwks = (await (await fetch(`${dex.issuer}/keys`)).json()) as {
      keys: Record<string, unknown>[];
    };
    const dexKey = jwks.keys.find((k) => k.kid === kid);
    expect(dexKey).toBeDefined();
    const publicPem = createPublicKey({ key: dexKey as never, format: 'jwk' })
      .export({ type: 'spki', format: 'pem' })
      .toString();
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const hmacInput = `${b64({ alg: 'HS256', typ: 'JWT', kid })}.${b64(claims)}`;

    const forgeries: [string, string, RegExp][] = [
      [
        'claims changed under the signature',
        withClaims(idToken, { ...claims, groups: ['flag-admins'] }),
        /signature does not verify/,
      ],
      [
        'signed by another key under Dex’s kid',
        signJwt(makeKey('RS256', kid), claims),
        /signature does not verify/,
      ],
      [
        'HMAC-signed with Dex’s public key as the secret',
        `${hmacInput}.${createHmac('sha256', publicPem).update(hmacInput).digest('base64url')}`,
        /alg HS256 is not accepted/,
      ],
      ['unsigned', `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`, /not base64url/],
      [
        'unsigned, with a signature part',
        `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.AA`,
        /alg none is not accepted/,
      ],
      [
        'signed by a key Dex never had',
        signJwt(makeKey('RS256'), claims),
        /no RS256 key with kid .* in the provider's JWKS/,
      ],
    ];
    for (const [label, token, error] of forgeries) {
      await expect(verifyIdToken(token, p, expectations(nonce)), label).rejects.toThrow(error);
    }
    // The genuine token still verifies.
    await expect(verifyIdToken(idToken, p, expectations(nonce))).resolves.toBeDefined();
  });

  it('refuse a token once it has expired, allowing a minute of clock skew', async () => {
    const p = provider();
    const { idToken, nonce } = await dex.idToken(FLAGSHIP_CLIENT);
    const exp = claimsOf(idToken).exp as number;
    const at = (seconds: number) => ({ ...expectations(nonce), now: new Date(seconds * 1000) });
    await expect(verifyIdToken(idToken, p, at(exp + 59))).resolves.toBeDefined();
    await expect(verifyIdToken(idToken, p, at(exp + 60))).rejects.toThrow(/token has expired/);
    // And one from the future, for a server whose clock is behind.
    const iat = claimsOf(idToken).iat as number;
    await expect(verifyIdToken(idToken, p, at(iat - 61))).rejects.toThrow(/issued in the future/);
  });

  it('refuse a token Dex issued to another client', async () => {
    const p = provider();
    const { idToken, nonce } = await dex.idToken(OTHER_CLIENT);
    expect(claimsOf(idToken).aud).toBe(OTHER_CLIENT.id);
    await expect(verifyIdToken(idToken, p, expectations(nonce))).rejects.toThrow(
      /audience does not include this client/,
    );
  });

  it('refuse a token another client asked to have issued for us too', async () => {
    // Dex's cross-client trust: other-app may ask for a token whose audience
    // includes flagship. It is still other-app's token (azp), not ours.
    const p = provider();
    const { idToken, nonce } = await dex.idToken(OTHER_CLIENT, [
      `audience:server:client_id:${FLAGSHIP_CLIENT.id}`,
    ]);
    const claims = claimsOf(idToken);
    expect(claims.aud).toEqual(expect.arrayContaining([FLAGSHIP_CLIENT.id, OTHER_CLIENT.id]));
    expect(claims.azp).toBe(OTHER_CLIENT.id);
    await expect(verifyIdToken(idToken, p, expectations(nonce))).rejects.toThrow(
      /azp is not this client/,
    );
  });

  it('refuse a token for another sign-in or another issuer', async () => {
    const p = provider();
    const { idToken, nonce } = await dex.idToken(FLAGSHIP_CLIENT);
    await expect(verifyIdToken(idToken, p, expectations(`${nonce}x`))).rejects.toThrow(
      /nonce does not match/,
    );
    const otherIssuer = dex.issuer.replace('127.0.0.1', 'localhost');
    await expect(
      verifyIdToken(idToken, p, { ...expectations(nonce), issuer: otherIssuer }),
    ).rejects.toThrow(/issuer does not match/);
  });

  it('come from codes Dex redeems only once', async () => {
    const p = provider();
    const verifier = 'v'.repeat(43);
    const nonce = 'once';
    const back = await dex.authorize(
      await p.authorizationUrl({ state: 's', nonce, codeChallenge: pkceChallenge(verifier) }),
    );
    const code = back.searchParams.get('code') ?? '';
    await expect(p.exchange({ code, codeVerifier: verifier, nonce })).resolves.toMatchObject({
      email: DEX_USER.email,
    });
    await expect(p.exchange({ code, codeVerifier: verifier, nonce })).rejects.toThrow(OidcError);
  });
});

// Last: restarting Dex rotates its keys for every test after it.
describe('key rotation at Dex', () => {
  it('is picked up from the JWKS, and tokens under the dropped key are refused', async () => {
    const p = provider();
    const before = await dex.idToken(FLAGSHIP_CLIENT);
    await verifyIdToken(before.idToken, p, expectations(before.nonce));
    // Sign in once so the server has the old key cached too.
    await sessionUser(await sso());

    await dex.rotateKeys();
    const after = await dex.idToken(FLAGSHIP_CLIENT);
    expect(decodeJwt(after.idToken).header.kid).not.toBe(decodeJwt(before.idToken).header.kid);

    // A kid we have not seen fetches the JWKS again, once 30 s have passed.
    clock = new Date(clock.getTime() + 31_000);
    await expect(verifyIdToken(after.idToken, p, expectations(after.nonce))).resolves.toMatchObject(
      { email: DEX_USER.email },
    );
    expect(p.jwksFetches).toBe(2);
    // Dex no longer publishes the old key, so its tokens stop verifying.
    await expect(verifyIdToken(before.idToken, p, expectations(before.nonce))).rejects.toThrow(
      /no RS256 key with kid/,
    );

    // The server picks the new key up the same way.
    expect((await sessionUser(await sso())).email).toBe(DEX_USER.email);
  });

  function expectations(nonce: string) {
    return { issuer: dex.issuer, clientId: FLAGSHIP_CLIENT.id, nonce, now: clock };
  }
});
