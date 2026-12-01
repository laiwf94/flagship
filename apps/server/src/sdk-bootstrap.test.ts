import { loadCases } from '@flagship/conformance';
import { FlagshipClient, serializeBootstrap } from '@flagship/node';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../test/app.js';
import { PASSWORD, signIn, type Client } from '../test/session.js';
import { seedRuleset } from '../test/seed.js';

let t: TestApp;
let admin: Client;
let base: string;

beforeAll(async () => {
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  admin = await signIn(t.app.server, 'root@example.com');
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
});
afterAll(() => t.close());

async function apiKey(project: string, env: string, kind: 'client' | 'server'): Promise<string> {
  const res = await admin.request('POST', `/api/projects/${project}/environments/${env}/api-keys`, {
    kind,
    name: kind,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().secret;
}

/**
 * A page rendered with @flagship/node bootstrap() must hold exactly what the
 * browser's first fetch will get, or the browser re-renders right after
 * hydrating. Checked on every conformance case, field order included, since
 * the browser SDK compares answers as JSON.
 */
describe.each(loadCases())(
  'bootstrap matches the client answer: $name',
  ({ name, ruleset, tests }) => {
    let clientKey: string;
    let node: FlagshipClient;
    beforeAll(async () => {
      const project = `boot-${name}`;
      await seedRuleset(t.db, project, ruleset, { clientSide: true });
      clientKey = await apiKey(project, ruleset.environment, 'client');
      node = new FlagshipClient({
        sdkKey: await apiKey(project, ruleset.environment, 'server'),
        baseUrl: base,
        streaming: false,
        sendExposures: false,
      });
      expect(await node.ready()).toBe(true);
    });
    afterAll(() => node.close());

    it.each(tests)('$name', async ({ context }) => {
      const res = await fetch(`${base}/sdk/v1/evaluate`, {
        method: 'POST',
        headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ context }),
      });
      expect(res.status).toBe(200);
      const answer = (await res.json()) as { version: number; flags: unknown };
      const boot = node.bootstrap(context as { key: string });
      expect(boot).toBeDefined();
      expect(boot?.version).toBe(answer.version);
      expect(JSON.stringify(boot?.flags)).toBe(JSON.stringify(answer.flags));
      expect(JSON.parse(serializeBootstrap(boot!))).toEqual(boot);
    });
  },
);
