// The browser side: hydrates the server's markup with the values it was
// rendered with, then follows live values from flagship over SSE with a
// client key. Bundled by server.ts and served as /client.js.
import { BrowserClient, type Bootstrap } from '@flagship/browser';
import { FlagshipProvider } from '@flagship/react';
import { createElement as h } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { App } from './app.ts';

interface PageConfig {
  clientKey: string;
  baseUrl: string;
  flag: string;
  user: string;
}

/** The JSON in one of the page's `<script type="application/json">` elements. */
const read = (id: string): unknown =>
  JSON.parse(document.getElementById(id)?.textContent ?? 'null');
const config = read('flagship-config') as PageConfig;
const bootstrap = read('flagship-bootstrap') as Bootstrap;
const client = new BrowserClient({
  clientKey: config.clientKey,
  baseUrl: config.baseUrl,
  context: { key: config.user },
  bootstrap,
});
const root = document.getElementById('root');
if (root === null) throw new Error('no #root to hydrate');
hydrateRoot(
  root,
  h(FlagshipProvider, { client, bootstrap }, h(App, { flag: config.flag, user: config.user })),
  {
    // React reports a hydration mismatch here; the page shows it for its test.
    onRecoverableError(error) {
      const mismatches = document.documentElement.dataset.mismatches ?? '';
      document.documentElement.dataset.mismatches = `${mismatches}${String(error)}\n`;
    },
  },
);
