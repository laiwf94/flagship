import { createClient } from '@flagship/browser';
import { FlagshipClient, OverrideRefusedError } from '@flagship/node';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';
import { PROTECTED_HEADER } from './routes/sdk.js';

let t: TestApp;
let admin: Client;
let base: string;

const P = '/api/projects/default';
const alice = { key: 'alice' };

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function key(env: string, kind: 'server' | 'client'): Promise<string> {
  const res = await admin.request('POST', `${P}/environments/${env}/api-keys`, {
    kind,
    name: `${kind}-${env}`,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().secret;
}

async function setApprovals(env: string, requiredApprovals: number): Promise<void> {
  const res = await admin.request('PUT', `${P}/environments/${env}/approvals`, {
    requiredApprovals,
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  admin = await signIn(t.app.server, 'root@example.com');
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
  const created = await admin.request('POST', `${P}/flags`, {
    key: 'checkout',
    name: 'Checkout',
    type: 'boolean',
    clientSide: true,
  });
  expect(created.statusCode, created.body).toBe(201);
  // Production needs approvals; development doesn't.
  await setApprovals('production', 1);
});
afterAll(() => t.close());

describe('the server tells SDKs whether their environment is protected', () => {
  it('on /environment, /ruleset, /evaluate and the streams', async () => {
    const dev = await key('development', 'server');
    const prod = await key('production', 'server');
    const devClient = await key('development', 'client');
    const auth = (k: string) => ({ authorization: `Bearer ${k}` });

    const who = await fetch(`${base}/sdk/v1/environment`, { headers: auth(prod) });
    expect(await who.json()).toEqual({
      project: 'default',
      environment: 'production',
      keyKind: 'server',
      protected: true,
    });

    const ruleset = await fetch(`${base}/sdk/v1/ruleset`, { headers: auth(dev) });
    expect(ruleset.headers.get(PROTECTED_HEADER)).toBe('false');
    const again = await fetch(`${base}/sdk/v1/ruleset`, {
      headers: { ...auth(prod), 'if-none-match': 'nothing' },
    });
    expect(again.headers.get(PROTECTED_HEADER)).toBe('true');

    const evaluated = await fetch(`${base}/sdk/v1/evaluate`, {
      method: 'POST',
      headers: { ...auth(devClient), 'content-type': 'application/json' },
      body: JSON.stringify({ context: alice }),
    });
    expect(evaluated.headers.get(PROTECTED_HEADER)).toBe('false');
    // Browsers can only read headers CORS exposes, so the body says it too.
    expect(evaluated.headers.get('access-control-expose-headers')).toContain(PROTECTED_HEADER);
    expect((await evaluated.json()).protected).toBe(false);

    const abort = new AbortController();
    const stream = await fetch(`${base}/sdk/v1/stream`, {
      headers: auth(prod),
      signal: abort.signal,
    });
    expect(stream.headers.get(PROTECTED_HEADER)).toBe('true');
    abort.abort();
  });
});

describe('local overrides against the real server', () => {
  it('the Node SDK applies them for development and refuses them for production', async () => {
    const options = {
      baseUrl: base,
      overrides: { checkout: true },
      streaming: false,
      pollIntervalMs: 50,
      sendExposures: false,
    };
    const dev = new FlagshipClient({ ...options, sdkKey: await key('development', 'server') });
    const prod = new FlagshipClient({ ...options, sdkKey: await key('production', 'server') });
    const refused: Error[] = [];
    prod.on('error', (e) => refused.push(e));
    try {
      expect(await dev.ready()).toBe(true);
      expect(await prod.ready()).toBe(true);
      // New flags are off, so the rules serve false.
      expect(dev.boolDetail('checkout', alice, false)).toEqual({
        value: true,
        variant: 'on',
        reason: 'OVERRIDE',
      });
      expect(prod.boolDetail('checkout', alice, true)).toEqual({
        value: false,
        variant: 'off',
        reason: 'DISABLED',
      });
      expect(prod.overridesActive).toBe(false);
      await until(() => refused.length > 0);
      expect(refused[0]).toBeInstanceOf(OverrideRefusedError);
      expect(refused[0]?.message).toMatch(/protected environment/);

      // Protecting development turns its overrides off at the next poll, and back.
      await setApprovals('development', 2);
      await until(() => !dev.overridesActive);
      expect(dev.boolVariation('checkout', alice, true)).toBe(false);
      await setApprovals('development', 0);
      await until(() => dev.overridesActive);
      expect(dev.boolVariation('checkout', alice, false)).toBe(true);
    } finally {
      await dev.close();
      await prod.close();
    }
  });

  it('the browser SDK applies them for development and refuses them for production', async () => {
    const warnings: string[] = [];
    const make = async (env: string) =>
      createClient({
        clientKey: await key(env, 'client'),
        baseUrl: base,
        context: alice,
        streaming: false,
        sendExposures: false,
        overrides: { checkout: true },
        warn: (m) => warnings.push(m),
      });
    const dev = await make('development');
    const prod = await make('production');
    try {
      expect(await dev.ready()).toBe(true);
      expect(await prod.ready()).toBe(true);
      expect(dev.detail('checkout', false)).toEqual({ value: true, reason: 'OVERRIDE' });
      expect(prod.detail('checkout', true)).toEqual({
        value: false,
        variant: 'off',
        reason: 'DISABLED',
      });
      expect(warnings).toEqual([expect.stringMatching(/protected environment/)]);
    } finally {
      dev.close();
      prod.close();
    }
  });
});
