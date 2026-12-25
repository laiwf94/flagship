import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { addUser, PASSWORD, signIn, type Client } from '../../test/session.js';
import { decide, needsGrant, needsWriteRole, type TokenLimits } from '../auth/policy.js';
import { SCOPE_ROLE, SCOPES, type Scope } from '../auth/scopes.js';
import type { Role } from '../db/schema.js';

let t: TestApp;
let root: Client;
const ids: Record<string, string> = {};
const clients: Record<string, Client> = {};

const A = '/api/projects/alpha';

beforeAll(async () => {
  t = await testApp({ bootstrapAdmin: { email: 'root@example.com', password: PASSWORD } });
  root = await signIn(t.app.server, 'root@example.com');
  for (const key of ['alpha', 'beta']) {
    const res = await root.request('POST', '/api/projects', { key, name: key });
    expect(res.statusCode, res.body).toBe(201);
  }
  for (const [name, role] of [
    ['vic', 'viewer'],
    ['ada', 'viewer'],
    ['ed', 'editor'],
    ['val', 'viewer'],
  ] as const) {
    ids[name] = await addUser(t.db, `${name}@example.com`, role);
  }
  // vic edits alpha, ada administers it; ed edits everywhere; val has no grant.
  await grant('alpha', 'vic', 'editor');
  await grant('alpha', 'ada', 'admin');
  for (const name of ['vic', 'ada', 'ed', 'val']) {
    clients[name] = await signIn(t.app.server, `${name}@example.com`);
  }
  const flag = await root.request('POST', `${A}/flags`, {
    key: 'banner',
    name: 'Banner',
    type: 'boolean',
  });
  expect(flag.statusCode, flag.body).toBe(201);
});
afterAll(() => t.close());

async function grant(project: string, user: string, role: Role, by = root) {
  const res = await by.request('PUT', `/api/projects/${project}/members/${ids[user]}`, { role });
  expect(res.statusCode, res.body).toBe(200);
  return res;
}

function message(res: LightMyRequestResponse): string {
  try {
    return res.json<{ error?: { message?: string } }>().error?.message ?? '';
  } catch {
    return '';
  }
}

describe('project roles', () => {
  it('lists grants with the role everywhere and the one that applies', async () => {
    const res = await clients.ada!.request('GET', `${A}/members`);
    expect(res.statusCode, res.body).toBe(200);
    const members = res.json<{ members: Record<string, unknown>[] }>().members;
    expect(
      members.map((m) => [(m.user as { email: string }).email, m.role, m.effectiveRole]),
    ).toEqual([
      ['ada@example.com', 'admin', 'admin'],
      ['vic@example.com', 'editor', 'editor'],
    ]);
    expect(members[0]).toMatchObject({
      user: { id: ids.ada, name: 'ada', role: 'viewer', disabled: false },
      grantedAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    // Granting is for the project's admins only.
    expect((await clients.vic!.request('GET', `${A}/members`)).statusCode).toBe(403);
    expect((await clients.ed!.request('GET', `${A}/members`)).statusCode).toBe(403);
  });

  it('puts the grants in the session', async () => {
    const res = await clients.vic!.request('GET', '/api/session');
    expect(res.json()).toMatchObject({
      user: { role: 'viewer' },
      projectRoles: { alpha: 'editor' },
    });
    const signedIn = await t.app.server.inject({
      method: 'POST',
      url: '/api/session',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(signedIn.json().projectRoles).toEqual({ alpha: 'admin' });
  });

  it('lets a grant reach its project and nothing else', async () => {
    const vic = clients.vic!;
    const toggle = { enabled: false };
    const kill = (p: string) =>
      `/api/projects/${p}/flags/banner/environments/development/kill-switch`;
    const alpha = await vic.request('POST', kill('alpha'), toggle);
    expect(alpha.statusCode, alpha.body).toBe(200);
    const beta = await vic.request('POST', kill('beta'), toggle);
    expect(beta.statusCode).toBe(403);
    expect(message(beta)).toBe('this needs the editor role');
    // Project creation is not in any project.
    expect((await vic.request('POST', '/api/projects', { key: 'x', name: 'x' })).statusCode).toBe(
      403,
    );
    // An admin grant opens the project's admin routes, not the users list.
    const ada = clients.ada!;
    const keys = await ada.request('GET', `${A}/environments/production/api-keys`);
    expect(keys.statusCode).toBe(200);
    expect((await ada.request('GET', '/api/projects/beta/webhooks')).statusCode).toBe(403);
    expect((await ada.request('GET', '/api/users')).statusCode).toBe(403);
  });

  it('lets a project admin manage the project’s grants, audited, but not their own', async () => {
    const ada = clients.ada!;
    await grant('alpha', 'val', 'viewer', ada);
    const changed = await grant('alpha', 'val', 'editor', ada);
    expect(changed.json()).toMatchObject({ role: 'editor', effectiveRole: 'editor' });
    // The same role again changes nothing and writes nothing.
    await grant('alpha', 'val', 'editor', ada);

    const self = await ada.request('PUT', `${A}/members/${ids.ada}`, { role: 'viewer' });
    expect(self.statusCode).toBe(400);
    expect((await ada.request('DELETE', `${A}/members/${ids.ada}`)).statusCode).toBe(400);
    // Not in another project.
    const beta = await ada.request('PUT', `/api/projects/beta/members/${ids.val}`, {
      role: 'admin',
    });
    expect(beta.statusCode).toBe(403);

    expect((await ada.request('DELETE', `${A}/members/${ids.val}`)).statusCode).toBe(204);
    const again = await ada.request('DELETE', `${A}/members/${ids.val}`);
    expect(again.statusCode).toBe(404);
    const unknown = await ada.request('PUT', `${A}/members/${randomUUID()}`, { role: 'editor' });
    expect(unknown.statusCode).toBe(404);
    const noProject = await root.request('PUT', `/api/projects/nope/members/${ids.val}`, {
      role: 'editor',
    });
    expect(noProject.statusCode).toBe(404);
    const badRole = await ada.request('PUT', `${A}/members/${ids.val}`, { role: 'owner' });
    expect(badRole.statusCode).toBe(400);

    const audit = await ada.request('GET', `${A}/audit?q=val`);
    const entries = audit
      .json<{ entries: { action: string; before: unknown; after: unknown; actor: string }[] }>()
      .entries.filter((e) => e.action.startsWith('project.role.'))
      .reverse();
    expect(entries.map((e) => [e.action, e.before, e.after])).toEqual([
      ['project.role.grant', null, { role: 'viewer' }],
      ['project.role.grant', { role: 'viewer' }, { role: 'editor' }],
      ['project.role.revoke', { role: 'editor' }, null],
    ]);
  });

  it('takes effect on the next request, and goes with the user', async () => {
    const val = clients.val!;
    const flags = `${A}/flags`;
    const body = { key: 'promo', name: 'Promo', type: 'boolean' };
    expect((await val.request('POST', flags, body)).statusCode).toBe(403);
    await grant('alpha', 'val', 'editor');
    expect((await val.request('POST', flags, body)).statusCode).toBe(201);
    expect((await root.request('DELETE', `${A}/members/${ids.val}`)).statusCode).toBe(204);
    expect((await val.request('PUT', `${flags}/promo`, { name: 'P' })).statusCode).toBe(403);

    const gone = await addUser(t.db, 'gone@example.com', 'viewer');
    await root.request('PUT', `${A}/members/${gone}`, { role: 'editor' });
    await t.db.deleteFrom('users').where('id', '=', gone).execute();
    const left = await t.db
      .selectFrom('project_roles')
      .select('user_id')
      .where('user_id', '=', gone)
      .execute();
    expect(left).toEqual([]);
  });

  it('lets project tokens carry what the grant allows, checked again on use', async () => {
    const vic = clients.vic!;
    const mint = (body: object) =>
      vic.request('POST', '/api/tokens', { name: 'ci', expiresInDays: 1, ...body });
    // Everywhere, vic is a viewer.
    const wide = await mint({ scopes: ['flags:write'] });
    expect(wide.statusCode).toBe(403);
    expect(message(wide)).toBe('your viewer role cannot grant flags:write');
    const beta = await mint({ scopes: ['flags:write'], project: 'beta' });
    expect(message(beta)).toBe('your viewer role in beta cannot grant flags:write');
    const admin = await mint({ scopes: ['webhooks:read'], project: 'alpha' });
    expect(message(admin)).toBe('your editor role in alpha cannot grant webhooks:read');

    const ok = await mint({ scopes: ['flags:write'], project: 'alpha' });
    expect(ok.statusCode, ok.body).toBe(201);
    const secret = ok.json<{ secret: string }>().secret;
    const put = () =>
      t.app.server.inject({
        method: 'POST',
        url: `${A}/flags/banner/environments/development/kill-switch`,
        headers: { authorization: `Bearer ${secret}` },
        payload: { enabled: false },
      });
    expect((await put()).statusCode).toBe(200);
    await grant('alpha', 'vic', 'viewer');
    const narrowed = await put();
    expect(narrowed.statusCode).toBe(403);
    expect(message(narrowed)).toBe('this needs the editor role');
    await grant('alpha', 'vic', 'editor');
    expect((await put()).statusCode).toBe(200);
  });

  it('lets a project admin close anyone’s change request there', async () => {
    const flag = await clients.vic!.request('GET', `${A}/flags/banner`);
    const live = flag.json<{ environments: Record<string, Record<string, unknown>> }>().environments
      .production!;
    const r = await clients.vic!.request(
      'POST',
      `${A}/flags/banner/environments/production/change-requests`,
      {
        title: 'Turn on',
        baseVersion: live.version,
        enabled: true,
        offVariant: live.offVariant,
        prerequisites: live.prerequisites,
        rules: live.rules,
        fallthrough: live.fallthrough,
      },
    );
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json<{ id: string }>().id;
    const byEditor = await clients.ed!.request('POST', `${A}/change-requests/${id}/close`);
    expect(byEditor.statusCode).toBe(403);
    const byAdmin = await clients.ada!.request('POST', `${A}/change-requests/${id}/close`);
    expect(byAdmin.statusCode, byAdmin.body).toBe(200);
    expect(byAdmin.json()).toMatchObject({ status: 'closed' });
  });
});

/**
 * The registry test: every operation the server registers under /api, called
 * as every kind of principal in a project with a grant and one without, must
 * answer exactly as `decide` says. A route that skipped the policy, checked
 * the wrong role, or ignored the project would disagree somewhere here.
 */
describe('the policy, route by route', () => {
  const POLICY_REASON = /^(this needs the|this token|API tokens cannot|changes in )/;
  // Production in alpha is changed directly only by admins; beta keeps the default.
  const WRITE_ROLES: Record<string, Role> = { alpha: 'admin', beta: 'editor' };

  function fill(path: string, project: string): string {
    const values: Record<string, string> = {
      project,
      environment: 'production',
      flag: 'banner',
      segment: 'nope',
      experiment: 'nope',
      action: 'pause',
      delivery: 'nope',
      user: randomUUID(),
    };
    return (
      '/api' +
      path.replace(/\{([^}]+)\}/g, (_, name: string) => {
        if (name === 'id') {
          // An integer, a uuid or a short string, by route; a uuid parses as none of the others.
          if (path.includes('/audit/')) return '999999';
          if (path.includes('/webhooks/') || path.includes('/change-requests/')) return 'nope';
          return randomUUID();
        }
        const value = values[name];
        if (value === undefined) throw new Error(`no value for {${name}} in ${path}`);
        return value;
      })
    );
  }

  async function tokenFor(client: Client, scopes: Scope[], project: string | null) {
    const res = await client.request('POST', '/api/tokens', {
      name: 'registry',
      expiresInDays: 1,
      scopes,
      ...(project === null ? {} : { project }),
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ secret: string }>().secret;
  }

  it('answers every operation as decide says, for every principal', async () => {
    const restricted = await root.request('PUT', `${A}/environments/production/write-role`, {
      writeRole: 'admin',
    });
    expect(restricted.statusCode, restricted.body).toBe(200);
    const editorScopes = SCOPES.filter((s) => SCOPE_ROLE[s] !== 'admin');
    const readScopes = SCOPES.filter((s) => s.endsWith(':read') && SCOPE_ROLE[s] === 'viewer');
    // Sessions and tokens; tokens act for an owner whose grant is the session's.
    const principals: {
      name: string;
      user: string;
      role: Role;
      grants: Record<string, Role>;
      token?: TokenLimits & { secret: string };
    }[] = [
      { name: 'vic', user: 'vic', role: 'viewer', grants: { alpha: 'editor' } },
      { name: 'ada', user: 'ada', role: 'viewer', grants: { alpha: 'admin' } },
      { name: 'ed', user: 'ed', role: 'editor', grants: {} },
      { name: 'val', user: 'val', role: 'viewer', grants: {} },
      {
        name: 'vic token for alpha',
        user: 'vic',
        role: 'viewer',
        grants: { alpha: 'editor' },
        token: {
          secret: await tokenFor(clients.vic!, editorScopes, 'alpha'),
          scopes: editorScopes,
          projectKey: 'alpha',
          environmentKeys: null,
        },
      },
      {
        name: 'ada token for alpha',
        user: 'ada',
        role: 'viewer',
        grants: { alpha: 'admin' },
        token: {
          secret: await tokenFor(clients.ada!, [...SCOPES], 'alpha'),
          scopes: SCOPES,
          projectKey: 'alpha',
          environmentKeys: null,
        },
      },
      {
        name: 'ada token everywhere',
        user: 'ada',
        role: 'viewer',
        grants: { alpha: 'admin' },
        token: {
          secret: await tokenFor(clients.ada!, readScopes, null),
          scopes: readScopes,
          projectKey: null,
          environmentKeys: null,
        },
      },
    ];

    const routes = t.app.api.policies().filter((r) => !r.public);
    expect(routes.length).toBeGreaterThanOrEqual(75);
    const disagreements: string[] = [];
    let allowed = 0;
    let denied = 0;
    let restrictedRefusals = 0;
    for (const route of routes) {
      const inProject = route.path.includes('{project}');
      for (const project of inProject ? ['alpha', 'beta'] : [undefined]) {
        for (const p of principals) {
          const input = {
            route,
            project,
            environment: route.path.includes('{environment}') ? 'production' : undefined,
            role: p.role,
            token: p.token,
          };
          const writeRole = needsWriteRole(input) ? WRITE_ROLES[project ?? ''] : undefined;
          const withWriteRole = { ...input, writeRole };
          const expected = decide({
            ...withWriteRole,
            grant: needsGrant(withWriteRole) ? (p.grants[project ?? ''] ?? null) : undefined,
          });
          const url = fill(route.path, project ?? '');
          const method = route.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
          const res =
            p.token === undefined
              ? await clients[p.user]!.request(method, url)
              : await t.app.server.inject({
                  method,
                  url,
                  headers: { authorization: `Bearer ${p.token.secret}` },
                });
          const refused = res.statusCode === 403 && POLICY_REASON.test(message(res));
          const label = `${p.name}: ${route.method} ${url} -> ${res.statusCode} ${message(res)}`;
          if (expected.allow) {
            allowed++;
            if (refused || res.statusCode === 401) disagreements.push(`refused ${label}`);
          } else {
            denied++;
            if (expected.reason.startsWith('changes in ')) restrictedRefusals++;
            if (!refused || message(res) !== expected.reason) {
              disagreements.push(`allowed ${label}; expected "${expected.reason}"`);
            }
          }
          if (route.method === 'DELETE' && route.path === '/session' && p.token === undefined) {
            clients[p.user] = await signIn(t.app.server, `${p.user}@example.com`);
          }
        }
      }
    }
    expect(disagreements).toEqual([]);
    // The write role decided some answers on its own: enough for the route, not for production.
    expect(restrictedRefusals).toBeGreaterThan(20);
    // Both outcomes are exercised widely, so neither side can pass vacuously.
    expect(allowed).toBeGreaterThan(200);
    expect(denied).toBeGreaterThan(200);
  });
});
