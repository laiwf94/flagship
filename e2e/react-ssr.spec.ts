// examples/react-ssr in Chromium: a page rendered on the server with
// @flagship/node bootstrap values hydrates without a mismatch or a second
// render, then follows a live change over SSE, re-rendering only the
// component that reads the flag.
import { spawn, type ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { ADMIN } from './seed';

const base = () => {
  const b = process.env.E2E_BASE_URL;
  if (b === undefined) throw new Error('E2E_BASE_URL not set; run through playwright.config.ts');
  return b;
};
const P = '/api/projects/default';
const FLAG = 'ssr-checkout';

let admin: { cookie: string; csrf: string };
let ssr: ChildProcess | undefined;
let ssrUrl = '';

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${base()}${path}`, {
    method,
    headers: {
      cookie: admin.cookie,
      'x-csrf-token': admin.csrf,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text === '' ? undefined : JSON.parse(text);
}

async function serve(variant: 'on' | 'off'): Promise<void> {
  const flag = await call('GET', `${P}/flags/${FLAG}`);
  await call('PUT', `${P}/flags/${FLAG}/environments/production`, {
    version: flag.environments.production.version,
    enabled: true,
    offVariant: 'off',
    prerequisites: [],
    rules: [],
    fallthrough: { variant },
  });
}

test.beforeAll(async () => {
  const res = await fetch(`${base()}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: ADMIN.email, password: ADMIN.password }),
  });
  admin = {
    cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
    csrf: ((await res.json()) as { csrfToken: string }).csrfToken,
  };
  await call('POST', `${P}/flags`, {
    key: FLAG,
    name: 'SSR checkout',
    type: 'boolean',
    clientSide: true,
  });
  const keys = `${P}/environments/production/api-keys`;
  const server = await call('POST', keys, { kind: 'server', name: 'react-ssr example' });
  const client = await call('POST', keys, { kind: 'client', name: 'react-ssr example page' });

  ssr = spawn(process.execPath, ['examples/react-ssr/src/server.ts'], {
    env: {
      ...process.env,
      PORT: '0',
      FLAGSHIP_URL: base(),
      FLAGSHIP_SDK_KEY: server.secret,
      FLAGSHIP_CLIENT_KEY: client.secret,
      FLAGSHIP_FLAG: FLAG,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  ssrUrl = await new Promise<string>((resolve, reject) => {
    let out = '';
    ssr?.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /listening on (http:\/\/\S+)/.exec(out);
      if (m?.[1] !== undefined) resolve(m[1]);
    });
    ssr?.on('exit', (code) => {
      reject(new Error(`the example exited with ${String(code)}: ${out}`));
    });
  });
});

test.afterAll(() => {
  ssr?.kill('SIGTERM');
});

test('a server-rendered page hydrates with its bootstrap values and follows live changes', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));

  // The server renders "New checkout"; JavaScript has not run yet when the markup arrives.
  await serve('on');
  await expect
    .poll(async () => (await fetch(`${ssrUrl}/?user=user-1`)).text())
    .toContain('New checkout');
  await page.goto(`${ssrUrl}/?user=user-1`);
  await expect(page.locator('html')).toHaveAttribute('data-hydrated', 'true');
  await expect(page.locator('#checkout')).toHaveText('New checkout');
  // Hydrated as rendered: no mismatch reported, and each component rendered once.
  expect(await page.locator('html').getAttribute('data-mismatches')).toBeNull();
  await expect(page.locator('#checkout')).toHaveAttribute('data-renders', '1');
  await expect(page.locator('#account')).toHaveAttribute('data-renders', '1');

  // A change on the server reaches the page over SSE; only the checkout re-renders.
  await serve('off');
  await expect(page.locator('#checkout')).toHaveText('Classic checkout');
  await expect(page.locator('#checkout')).toHaveAttribute('data-renders', '2');
  await expect(page.locator('#account')).toHaveAttribute('data-renders', '1');
  expect(await page.locator('html').getAttribute('data-mismatches')).toBeNull();
  expect(errors).toEqual([]);
});
