import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { addUser, PASSWORD, signIn, userWithRole, type Client } from '../../test/session.js';

/**
 * Environment write roles: production changed directly only by admins, and
 * editors going through change requests that admins approve and apply.
 */

let t: TestApp;
let admin: Client;
let alice: Client;
let bob: Client;
let ada: Client;

const P = '/api/projects/default';
const CR = `${P}/change-requests`;
const target = (flag: string, env = 'production') => `${P}/flags/${flag}/environments/${env}`;
const RESTRICTED = 'changes in production need the admin role; propose a change request instead';

interface Targeting {
  version: number;
  enabled: boolean;
  offVariant: string;
  prerequisites: unknown[];
  rules: unknown[];
  fallthrough: unknown;
}

async function targeting(flag: string, env = 'production'): Promise<Targeting> {
  const res = await admin.request('GET', `${P}/flags/${flag}`);
  expect(res.statusCode, res.body).toBe(200);
  const e = res.json().environments[env];
  return {
    version: e.version,
    enabled: e.enabled,
    offVariant: e.offVariant,
    prerequisites: e.prerequisites,
    rules: e.rules,
    fallthrough: e.fallthrough,
  };
}

async function flag(key: string) {
  const res = await admin.request('POST', `${P}/flags`, { key, name: key, type: 'boolean' });
  expect(res.statusCode, res.body).toBe(201);
}

async function setWriteRole(env: string, writeRole: 'editor' | 'admin') {
  const res = await admin.request('PUT', `${P}/environments/${env}/write-role`, { writeRole });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/** Turns `key` on in `env` as `as`, sending the live targeting otherwise unchanged. */
async function edit(as: Client, key: string, env = 'production') {
  const { version, ...live } = await targeting(key, env);
  return as.request('PUT', target(key, env), { version, ...live, enabled: !live.enabled });
}

async function propose(as: Client, key: string) {
  const { version, ...live } = await targeting(key);
  const res = await as.request('POST', `${target(key)}/change-requests`, {
    baseVersion: version,
    title: `turn ${key} on`,
    ...live,
    enabled: true,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ id: string; revision: number }>();
}

function review(as: Client, id: string, decision: 'approve' | 'comment' | 'request_changes') {
  return as.request('POST', `${CR}/${id}/reviews`, { decision, revision: 1, body: decision });
}

function environmentsAs(as: Client) {
  return as
    .request('GET', P)
    .then((res) => res.json<{ environments: Record<string, unknown>[] }>().environments);
}

beforeAll(async () => {
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  admin = await signIn(t.app.server, 'root@example.com');
  alice = await userWithRole(t.app.server, t.db, 'alice@example.com', 'editor');
  bob = await userWithRole(t.app.server, t.db, 'bob@example.com', 'editor');
  // ada is an editor everywhere and administers this project by grant.
  const adaId = await addUser(t.db, 'ada@example.com', 'editor');
  const granted = await admin.request('PUT', `${P}/members/${adaId}`, { role: 'admin' });
  expect(granted.statusCode, granted.body).toBe(200);
  ada = await signIn(t.app.server, 'ada@example.com');
  for (const key of ['banner', 'proposed', 'both', 'restored', 'lifted']) await flag(key);
  await setWriteRole('production', 'admin');
});
afterAll(() => t.close());

describe('environment write roles', () => {
  it('lets only admins set the write role, audits it and lists it with what the caller may do', async () => {
    const denied = await alice.request('PUT', `${P}/environments/production/write-role`, {
      writeRole: 'editor',
    });
    expect(denied.statusCode).toBe(403);
    const invalid = await admin.request('PUT', `${P}/environments/production/write-role`, {
      writeRole: 'viewer',
    });
    expect(invalid.statusCode).toBe(400);

    expect(await environmentsAs(alice)).toEqual([
      expect.objectContaining({ key: 'development', writeRole: 'editor', canWrite: true }),
      expect.objectContaining({ key: 'production', writeRole: 'admin', canWrite: false }),
    ]);
    // The project admin grant is enough; so is being an admin everywhere.
    for (const who of [ada, admin]) {
      expect((await environmentsAs(who)).map((e) => e.canWrite)).toEqual([true, true]);
    }
    const listed = (await alice.request('GET', '/api/projects')).json().projects[0].environments;
    expect(listed.map((e: { canWrite: boolean }) => e.canWrite)).toEqual([true, false]);

    const audit = await admin.request('GET', `${P}/audit?q=environment.write_role`);
    expect(audit.json().entries[0]).toMatchObject({
      action: 'environment.write_role',
      targetKey: 'production',
      before: { writeRole: 'editor' },
      after: { writeRole: 'admin' },
    });
  });

  it('refuses every direct write below the write role, and leaves other environments alone', async () => {
    const refused = await edit(alice, 'banner');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.message).toBe(RESTRICTED);
    const kill = await alice.request('POST', `${target('banner')}/kill-switch`, { enabled: true });
    expect(kill.statusCode).toBe(403);
    const schedule = await alice.request('POST', `${target('banner')}/schedules`, {
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
      change: { kind: 'kill-switch', enabled: true },
    });
    expect(schedule.statusCode).toBe(403);
    const segment = await alice.request('POST', `${P}/environments/production/segments`, {
      key: 'staff',
      name: 'Staff',
    });
    expect(segment.statusCode).toBe(403);
    expect(segment.json().error.message).toBe(RESTRICTED);

    expect((await edit(alice, 'banner', 'development')).statusCode).toBe(200);
    expect((await edit(ada, 'banner')).statusCode).toBe(200);
    expect((await edit(admin, 'banner')).statusCode).toBe(200);
  });

  it('holds API tokens to their owner’s write role', async () => {
    const created = await alice.request('POST', '/api/tokens', {
      name: 'deploy',
      expiresInDays: 1,
      scopes: ['projects:read', 'flags:read', 'flags:write'],
    });
    expect(created.statusCode, created.body).toBe(201);
    const secret = created.json<{ secret: string }>().secret;
    const { version, ...live } = await targeting('banner');
    const res = await t.app.server.inject({
      method: 'PUT',
      url: target('banner'),
      headers: { authorization: `Bearer ${secret}` },
      payload: { version, ...live, enabled: !live.enabled },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toBe(RESTRICTED);
    const project = await t.app.server.inject({
      method: 'GET',
      url: P,
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(project.json().environments.map((e: { canWrite: boolean }) => e.canWrite)).toEqual([
      true,
      false,
    ]);
  });

  it('lets editors propose, and only holders of the write role approve and apply', async () => {
    const cr = await propose(alice, 'proposed');
    expect((await review(bob, cr.id, 'comment')).statusCode).toBe(201);
    expect((await review(bob, cr.id, 'request_changes')).statusCode).toBe(201);
    const approve = await review(bob, cr.id, 'approve');
    expect(approve.statusCode).toBe(403);
    expect(approve.json().error.message).toBe(RESTRICTED);
    // Anyone may still ask for changes, and that blocks the apply until it is withdrawn.
    expect((await review(ada, cr.id, 'approve')).statusCode).toBe(201);
    const blocked = await admin.request('POST', `${CR}/${cr.id}/apply`, { revision: 1 });
    expect(blocked.json().error.code).toBe('failed_precondition');

    const second = await propose(alice, 'both');
    expect((await review(ada, second.id, 'approve')).statusCode).toBe(201);
    const byAuthor = await alice.request('POST', `${CR}/${second.id}/apply`, { revision: 1 });
    expect(byAuthor.statusCode).toBe(403);
    expect(byAuthor.json().error.message).toBe(RESTRICTED);
    const applied = await ada.request('POST', `${CR}/${second.id}/apply`, { revision: 1 });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().status).toBe('applied');
    expect((await targeting('both')).enabled).toBe(true);
  });

  it('combines with required approvals: everyone proposes, and only admins’ approvals count', async () => {
    const res = await admin.request('PUT', `${P}/environments/production/approvals`, {
      requiredApprovals: 2,
    });
    expect(res.statusCode).toBe(200);
    try {
      // Protected: even admins go through a change request.
      expect((await edit(admin, 'lifted')).statusCode).toBe(403);
      const cr = await propose(alice, 'lifted');
      expect((await review(bob, cr.id, 'approve')).statusCode).toBe(403);
      await review(ada, cr.id, 'approve');
      const short = await ada.request('POST', `${CR}/${cr.id}/apply`, { revision: 1 });
      expect(short.json().error.code).toBe('failed_precondition');
      expect((await review(admin, cr.id, 'approve')).statusCode).toBe(201);
      expect((await bob.request('POST', `${CR}/${cr.id}/apply`, { revision: 1 })).statusCode).toBe(
        403,
      );
      const applied = await ada.request('POST', `${CR}/${cr.id}/apply`, { revision: 1 });
      expect(applied.statusCode, applied.body).toBe(200);
    } finally {
      await admin.request('PUT', `${P}/environments/production/approvals`, {
        requiredApprovals: 0,
      });
    }
  });

  it('turns a restore below the write role into a change request', async () => {
    expect((await edit(admin, 'restored')).statusCode).toBe(200);
    const entries = (await admin.request('GET', `${P}/audit?flag=restored`)).json().entries as {
      id: number;
      action: string;
    }[];
    const entry = entries.find((e) => e.action === 'flag.config.update');
    expect(entry).toBeDefined();
    const { version } = await targeting('restored');
    const proposed = await alice.request('POST', `${P}/audit/${entry?.id}/restore`, {
      to: 'before',
      baseVersion: version,
    });
    expect(proposed.statusCode, proposed.body).toBe(201);
    expect(proposed.json()).toMatchObject({ outcome: 'proposed' });
    expect((await targeting('restored')).version).toBe(version);

    const applied = await ada.request('POST', `${P}/audit/${entry?.id}/restore`, {
      to: 'before',
      baseVersion: version,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({ outcome: 'applied' });
  });

  it('applies a lowered write role to the very next request', async () => {
    await setWriteRole('production', 'editor');
    try {
      expect((await edit(alice, 'banner')).statusCode).toBe(200);
      expect((await environmentsAs(alice)).map((e) => e.canWrite)).toEqual([true, true]);
    } finally {
      await setWriteRole('production', 'admin');
    }
    expect((await edit(alice, 'banner')).statusCode).toBe(403);
  });

  it('keeps the write role through export and import', async () => {
    const exported = await admin.request('GET', `${P}/export`);
    expect(exported.statusCode).toBe(200);
    const doc = exported.json();
    expect(doc.environments).toEqual([
      { key: 'development', name: 'Development' },
      { key: 'production', name: 'Production', writeRole: 'admin' },
    ]);
    const imported = await admin.request('POST', '/api/projects/import?key=copy&name=Copy', doc);
    expect(imported.statusCode, imported.body).toBe(201);
    const copy = (await alice.request('GET', '/api/projects/copy')).json();
    expect(copy.environments.map((e: { writeRole: string }) => e.writeRole)).toEqual([
      'editor',
      'admin',
    ]);
  });
});
