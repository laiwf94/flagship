import type { AddressInfo } from 'node:net';
import { FlagshipClient } from '@flagship/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';
import type { ContextCatalogView } from './services/contextCatalog.js';

/**
 * The Node SDK reporting the contexts it evaluates to a real server, and an
 * admin reading the catalog back: what the rule builder will offer, and
 * nothing private.
 */

let t: TestApp;
let admin: Client;
let baseUrl: string;
let sdkKey: string;
const clients: FlagshipClient[] = [];

const P = '/api/projects/default';

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    eventsFlushMs: 50,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
  sdkKey = (
    await admin.request('POST', `${P}/environments/production/api-keys`, {
      kind: 'server',
      name: 'catalog',
    })
  ).json().secret;
  const res = await admin.request('POST', `${P}/flags`, {
    key: 'new-checkout',
    name: 'New checkout',
    type: 'boolean',
  });
  expect(res.statusCode, res.body).toBe(201);
});
afterAll(async () => {
  for (const c of clients) await c.close();
  await t.close();
});

function client(options: Partial<ConstructorParameters<typeof FlagshipClient>[0]> = {}) {
  const c = new FlagshipClient({ sdkKey, baseUrl, exposureFlushMs: 60_000, ...options });
  clients.push(c);
  return c;
}

async function view(): Promise<ContextCatalogView> {
  const res = await admin.request('GET', `${P}/environments/production/context-catalog`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

describe('the context catalog through the Node SDK', () => {
  it('lists what two apps evaluate, merged, with private attributes by name and type only', async () => {
    const shop = client({ privateAttributes: ['email'] });
    const billing = client();
    expect(await shop.ready()).toBe(true);
    expect(await billing.ready()).toBe(true);
    for (let i = 0; i < 3; i++) {
      shop.boolVariation(
        'new-checkout',
        {
          kind: 'multi',
          user: { key: `user-${i}`, email: `u${i}@example.com`, plan: i === 0 ? 'free' : 'pro' },
          organization: { key: `org-${i}`, tier: 'enterprise', seats: 250 },
        },
        false,
      );
    }
    billing.boolVariation(
      'new-checkout',
      {
        key: 'user-9',
        plan: 'team',
        phone: '+49 30 1234',
        // Private in this app's contexts, though the shop never marks it.
        privateAttributes: ['phone'],
      },
      false,
    );
    await shop.flush();
    await billing.flush();
    await t.app.contexts.flush();

    const catalog = await view();
    const shape = catalog.kinds.map((k) => ({
      kind: k.kind,
      attributes: k.attributes.map((a) => [a.name, a.types, a.samples, a.private]),
    }));
    expect(shape).toEqual([
      {
        kind: 'user',
        attributes: [
          ['key', ['string'], [], false],
          ['email', ['string'], [], true],
          ['phone', ['string'], [], true],
          ['plan', ['string'], ['free', 'pro', 'team'], false],
        ],
      },
      {
        kind: 'organization',
        attributes: [
          ['key', ['string'], [], false],
          ['seats', ['number'], [250], false],
          ['tier', ['string'], ['enterprise'], false],
        ],
      },
    ]);
    const text = JSON.stringify(catalog);
    expect(text).not.toContain('example.com');
    expect(text).not.toContain('1234');
    expect(text).not.toContain('user-');
    const rows = await t.db.selectFrom('context_attributes').selectAll().execute();
    expect(JSON.stringify(rows)).not.toMatch(/example\.com|1234|user-/);
  });

  it('is refused without a session', async () => {
    const res = await t.app.server.inject({
      method: 'GET',
      url: `${P}/environments/production/context-catalog`,
    });
    expect(res.statusCode).toBe(401);
  });
});
