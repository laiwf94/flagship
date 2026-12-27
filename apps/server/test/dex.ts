import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

/**
 * Dex (https://dexidp.io), a real OpenID provider, in a container for tests.
 * Its mock connector signs in one fixed person at once, so a test can follow
 * the authorization endpoint's redirects to the callback without a login form.
 * Keys live in memory: a restart rotates them.
 */

export const DEX_IMAGE = 'dexidp/dex:v2.41.1';
export const DEX_REDIRECT = 'http://flagship.test/auth/oidc/callback';

/** Who the mock connector signs in. */
export const DEX_USER = {
  email: 'kilgore@kilgore.trout',
  name: 'Kilgore Trout',
  groups: ['authors'],
};

export interface DexClient {
  id: string;
  /** Absent for a public client, which proves itself with PKCE alone. */
  secret?: string;
}

/** The client flagship signs in as; it trusts OTHER_CLIENT to ask for tokens naming it. */
export const FLAGSHIP_CLIENT: Required<DexClient> = { id: 'flagship-admin', secret: 'dex-s3cret' };
export const OTHER_CLIENT: Required<DexClient> = { id: 'other-app', secret: 'other-s3cret' };
export const PUBLIC_CLIENT: DexClient = { id: 'flagship-public' };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

function config(issuer: string, redirects: string[]): string {
  // JSON is YAML, and needs no YAML writer.
  return JSON.stringify({
    issuer,
    storage: { type: 'memory' },
    web: { http: '0.0.0.0:5556' },
    oauth2: { skipApprovalScreen: true },
    expiry: { idTokens: '1h' },
    connectors: [{ type: 'mockCallback', id: 'mock', name: 'Mock' }],
    staticClients: [
      {
        ...FLAGSHIP_CLIENT,
        name: 'Flagship',
        redirectURIs: [DEX_REDIRECT, ...redirects],
        trustedPeers: [OTHER_CLIENT.id],
      },
      { ...OTHER_CLIENT, name: 'Other app', redirectURIs: [DEX_REDIRECT] },
      {
        id: PUBLIC_CLIENT.id,
        public: true,
        name: 'Flagship (public)',
        redirectURIs: [DEX_REDIRECT],
      },
    ],
  });
}

export interface DexTokens {
  idToken: string;
  nonce: string;
}

export class Dex {
  private constructor(
    private readonly container: StartedTestContainer,
    readonly issuer: string,
  ) {}

  /**
   * The issuer is in Dex's config, so it must be known before the container
   * starts: a free loopback port is chosen first and mapped as is.
   * `redirects` are more callback URLs FLAGSHIP_CLIENT may use, such as a
   * running server's for a browser test.
   */
  static async start(options: { redirects?: string[] } = {}): Promise<Dex> {
    const port = await freePort();
    const issuer = `http://127.0.0.1:${port}/dex`;
    const content = config(issuer, options.redirects ?? []);
    const container = await new GenericContainer(DEX_IMAGE)
      .withCopyContentToContainer([{ content, target: '/etc/dex/config.yaml' }])
      .withCommand(['dex', 'serve', '/etc/dex/config.yaml'])
      .withExposedPorts({ container: 5556, host: port })
      .withWaitStrategy(Wait.forHttp('/dex/.well-known/openid-configuration', 5556))
      .start();
    return new Dex(container, issuer);
  }

  /** Restarts Dex, which signs with a new key from then on and drops the old one. */
  async rotateKeys(): Promise<void> {
    await this.container.restart();
    // The port is mapped again on restart; wait until Dex answers on it.
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch(`${this.issuer}/keys`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error('Dex did not come back after a restart');
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async stop(): Promise<void> {
    await this.container.stop();
  }

  /**
   * Follows an authorization URL through Dex's redirects, as a browser
   * would, and returns the URL Dex sends the browser back to.
   */
  async authorize(url: string | URL): Promise<URL> {
    let at = new URL(url);
    for (let hop = 0; hop < 10; hop++) {
      const res = await fetch(at, { redirect: 'manual' });
      const location = res.headers.get('location');
      if (location === null) {
        throw new Error(`Dex answered ${res.status} at ${at.pathname}: ${await res.text()}`);
      }
      at = new URL(location, at);
      if (`${at.origin}${at.pathname}` === DEX_REDIRECT) return at;
    }
    throw new Error('Dex redirected too often');
  }

  /**
   * A whole code flow outside flagship, for the ID token itself: what a
   * client gets from Dex, to try against flagship's verifier.
   */
  async idToken(client: DexClient, extraScopes: string[] = []): Promise<DexTokens> {
    const verifier = randomBytes(32).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    const url = new URL(`${this.issuer}/auth`);
    for (const [k, v] of Object.entries({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: DEX_REDIRECT,
      scope: ['openid', 'email', 'profile', 'groups', ...extraScopes].join(' '),
      state: randomBytes(16).toString('base64url'),
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(k, v);
    }
    const back = await this.authorize(url);
    const code = back.searchParams.get('code');
    if (code === null) throw new Error(`Dex sent no code: ${back.search}`);
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: DEX_REDIRECT,
      code_verifier: verifier,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (client.secret === undefined) form.set('client_id', client.id);
    else {
      headers.authorization = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`;
    }
    const res = await fetch(`${this.issuer}/token`, { method: 'POST', headers, body: form });
    const body = (await res.json()) as { id_token?: string; error?: string };
    if (body.id_token === undefined) throw new Error(`Dex refused the code: ${body.error}`);
    return { idToken: body.id_token, nonce };
  }
}
