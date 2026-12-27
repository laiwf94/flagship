import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Dex, FLAGSHIP_CLIENT } from '../apps/server/test/dex';
import { ADMIN, seed } from './seed';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      s.close(() => {
        resolve(typeof address === 'object' && address !== null ? address.port : 0);
      });
    });
  });
}

async function waitReady(url: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`server at ${url} never became ready`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // Dex, a real OpenID provider, for single sign-on from the sign-in page. Its
  // mock connector signs in DEX_USER, in the group `authors`, without a form.
  const callback = `${base}/auth/oidc/callback`;
  const [pg, dex] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine').start(),
    Dex.start({ redirects: [callback] }),
  ]);
  // Started the way the image starts it: async context in AsyncContextFrame.
  const server = spawn(
    process.execPath,
    ['--experimental-async-context-frame', 'apps/server/dist/main.js'],
    {
      env: {
        ...process.env,
        FLAGSHIP_DATABASE_URL: pg.getConnectionUri(),
        FLAGSHIP_HOST: '127.0.0.1',
        FLAGSHIP_PORT: String(port),
        FLAGSHIP_ADMIN_EMAIL: ADMIN.email,
        FLAGSHIP_ADMIN_PASSWORD: ADMIN.password,
        FLAGSHIP_ADMIN_UI_DIR: 'apps/admin/dist',
        FLAGSHIP_LOG_LEVEL: 'warn',
        FLAGSHIP_EVENTS_FLUSH_MS: '200',
        FLAGSHIP_OIDC_ISSUER: dex.issuer,
        FLAGSHIP_OIDC_CLIENT_ID: FLAGSHIP_CLIENT.id,
        FLAGSHIP_OIDC_CLIENT_SECRET: FLAGSHIP_CLIENT.secret,
        FLAGSHIP_OIDC_REDIRECT_URL: callback,
        FLAGSHIP_OIDC_SCOPES: 'openid email profile groups',
        FLAGSHIP_OIDC_ROLE_MAP: JSON.stringify({ authors: 'editor' }),
        FLAGSHIP_OIDC_NAME: 'Dex',
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  );
  const exited = once(server, 'exit').then(([code]) => {
    throw new Error(`server exited with code ${String(code)} before it was ready`);
  });
  await Promise.race([waitReady(`${base}/readyz`), exited]);
  exited.catch(() => undefined);
  await seed(base);
  process.env.E2E_BASE_URL = base;
  return async () => {
    server.kill('SIGTERM');
    await once(server, 'exit');
    await Promise.all([pg.stop(), dex.stop()]);
  };
}
