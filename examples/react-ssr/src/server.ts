// Server rendering with flagship: the Node SDK evaluates locally with a
// server key, bootstrap() hands the page the client-side values for the
// signed-in user, and React renders with them. The browser hydrates with the
// same values (src/client.ts), so the markup matches.
//
//   GET /?user=user-7        the page for one user
//   GET /summary             renders the page for 1,000 users; how many got the new checkout
//   GET /client.js           the browser bundle
//
//   FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_CLIENT_KEY=fsc_... FLAGSHIP_FLAG=new-checkout node src/server.ts
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { FlagshipClient, serializeBootstrap, type Bootstrap } from '@flagship/node';
import { FlagshipProvider } from '@flagship/react';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { rolldown } from 'rolldown';
import { App } from './app.ts';

const USERS = 1000;
const port = Number(process.env.PORT ?? 3000);
const flag = process.env.FLAGSHIP_FLAG ?? 'new-checkout';
const baseUrl = process.env.FLAGSHIP_URL ?? 'http://localhost:8080';
const config = {
  clientKey: process.env.FLAGSHIP_CLIENT_KEY ?? '',
  // Where the browser reaches flagship, if not where this server does.
  baseUrl: process.env.FLAGSHIP_BROWSER_URL ?? baseUrl,
  flag,
};

const build = await rolldown({
  input: join(import.meta.dirname, 'client.ts'),
  platform: 'browser',
  resolve: { conditionNames: ['@flagship/source', 'import', 'browser', 'default'] },
  transform: { define: { 'process.env.NODE_ENV': '"production"' } },
});
const { output } = await build.generate({ format: 'esm', minify: true });
await build.close();
const bundle = output[0].code;

const flags = new FlagshipClient({ sdkKey: process.env.FLAGSHIP_SDK_KEY ?? '', baseUrl });
flags.on('error', (e) => {
  console.log(`[ssr] error ${e.message}`);
});
await flags.ready();

/** The markup for one user, and the bootstrap it was rendered with. */
function render(user: string): { html: string; bootstrap: Bootstrap } {
  const bootstrap = flags.bootstrap({ key: user }) ?? { version: 0, contextKey: user, flags: {} };
  const html = renderToString(h(FlagshipProvider, { bootstrap }, h(App, { flag, user })));
  return { html, bootstrap };
}

const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

function page(user: string): string {
  const { html, bootstrap } = render(user);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Basket</title><link rel="icon" href="data:,"></head>
<body>
<div id="root">${html}</div>
<script id="flagship-bootstrap" type="application/json">${serializeBootstrap(bootstrap)}</script>
<script id="flagship-config" type="application/json">${json({ ...config, user })}</script>
<script type="module" src="/client.js"></script>
</body>
</html>`;
}

/** Which of the users got the new checkout, digested as the other examples print it. */
function summary() {
  const on: string[] = [];
  let version = 0;
  for (let i = 0; i < USERS; i++) {
    const user = `user-${i}`;
    const r = render(user);
    version = r.bootstrap.version;
    if (r.html.includes('New checkout')) on.push(user);
  }
  const digest = createHash('sha256').update(on.join(',')).digest('hex').slice(0, 16);
  return { flag, on: on.length, users: USERS, digest, version, checksum: flags.checksum };
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/client.js') send(res, 200, 'text/javascript', bundle);
  else if (url.pathname === '/summary')
    send(res, 200, 'application/json', JSON.stringify(summary()));
  else if (url.pathname === '/') {
    const user = url.searchParams.get('user') ?? 'user-0';
    send(res, 200, 'text/html; charset=utf-8', page(user));
  } else send(res, 404, 'text/plain', 'not found');
});
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const bound = typeof address === 'object' && address !== null ? address.port : port;
  console.log(
    `[ssr] listening on http://127.0.0.1:${bound} (ruleset v${flags.version}, client bundle ${bundle.length} bytes)`,
  );
});

const stop = () => {
  server.close();
  void flags.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
