import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Role } from '../db/schema.js';
import {
  atLeast,
  decide,
  effectiveRole,
  needsGrant,
  needsWriteRole,
  requiredRole,
  ROLES,
  type PolicyRequest,
  type RoutePolicy,
  type TokenLimits,
} from './policy.js';
import { SCOPES, type Scope } from './scopes.js';

const base = (over: Partial<PolicyRequest> = {}): PolicyRequest => ({
  route: { scope: 'flags:write', role: 'editor' },
  project: 'alpha',
  environment: 'production',
  role: 'viewer',
  grant: null,
  ...over,
});

const allScopes: TokenLimits = { scopes: SCOPES, projectKey: null, environmentKeys: null };

describe('roles', () => {
  it('orders viewer below editor below admin', () => {
    expect(atLeast('admin', 'editor')).toBe(true);
    expect(atLeast('editor', 'editor')).toBe(true);
    expect(atLeast('viewer', 'editor')).toBe(false);
    expect(requiredRole({})).toBe('viewer');
  });

  it('takes the higher of the role everywhere and the grant, never a lower one', () => {
    expect(effectiveRole('viewer', 'admin')).toBe('admin');
    expect(effectiveRole('admin', 'viewer')).toBe('admin');
    expect(effectiveRole('editor', null)).toBe('editor');
  });
});

describe('decide', () => {
  it('lets anyone through a public route', () => {
    expect(decide(base({ route: { public: true }, grant: undefined }))).toEqual({
      allow: true,
      role: 'viewer',
    });
  });

  it('applies a grant only on routes in its project', () => {
    expect(decide(base({ grant: 'editor' }))).toEqual({ allow: true, role: 'editor' });
    expect(decide(base({ grant: null }))).toEqual({
      allow: false,
      reason: 'this needs the editor role',
    });
    // A route without :project checks the role everywhere only.
    expect(decide(base({ project: undefined, grant: undefined }))).toEqual({
      allow: false,
      reason: 'this needs the editor role',
    });
  });

  it('needs the grant only when the role everywhere falls short in a project', () => {
    expect(needsGrant(base())).toBe(true);
    expect(needsGrant(base({ role: 'editor' }))).toBe(false);
    expect(needsGrant(base({ project: undefined }))).toBe(false);
    expect(needsGrant(base({ route: { public: true } }))).toBe(false);
    expect(() => decide(base({ grant: undefined }))).toThrow(/needsGrant/);
    // Unneeded, the grant may be left out.
    expect(decide(base({ role: 'admin', grant: undefined }))).toEqual({
      allow: true,
      role: 'admin',
    });
  });

  it('keeps tokens to their scopes, project and environments', () => {
    const owner = base({ role: 'admin', grant: undefined });
    expect(decide({ ...owner, route: { sessionOnly: true }, token: allScopes })).toEqual({
      allow: false,
      reason: 'API tokens cannot use this route; sign in instead',
    });
    expect(decide({ ...owner, token: { ...allScopes, scopes: ['flags:read'] } })).toEqual({
      allow: false,
      reason: 'this token lacks the flags:write scope',
    });
    expect(decide({ ...owner, token: { ...allScopes, projectKey: 'beta' } })).toEqual({
      allow: false,
      reason: 'this token is limited to project "beta"',
    });
    expect(
      decide({ ...owner, project: undefined, token: { ...allScopes, projectKey: 'beta' } }),
    ).toMatchObject({ allow: false });
    expect(decide({ ...owner, token: { ...allScopes, environmentKeys: ['staging'] } })).toEqual({
      allow: false,
      reason: 'this token is limited to the staging environment',
    });
    expect(
      decide({
        ...owner,
        environment: undefined,
        token: { ...allScopes, environmentKeys: ['dev', 'staging'] },
      }),
    ).toEqual({ allow: false, reason: 'this token is limited to the dev, staging environments' });
    // Reads of project-level data stay open to an environment-limited token.
    expect(
      decide({
        ...owner,
        route: { scope: 'flags:read' },
        environment: undefined,
        token: { ...allScopes, environmentKeys: ['staging'] },
      }),
    ).toEqual({ allow: true, role: 'admin' });
  });

  it('checks a token against its owner’s grant in the project', () => {
    const token: TokenLimits = {
      scopes: ['flags:write'],
      projectKey: 'alpha',
      environmentKeys: null,
    };
    expect(decide(base({ grant: 'editor', token }))).toEqual({ allow: true, role: 'editor' });
    expect(decide(base({ grant: null, token }))).toEqual({
      allow: false,
      reason: 'this needs the editor role',
    });
  });

  it("raises a direct write to the environment's write role", () => {
    const write = { scope: 'flags:write', role: 'editor', environmentWrite: true } as const;
    const editor = base({ route: write, role: 'editor', grant: null, writeRole: 'admin' });
    expect(decide(editor)).toEqual({
      allow: false,
      reason: 'changes in production need the admin role; propose a change request instead',
    });
    // Below the route's own role, the plain reason, whatever the environment asks.
    expect(decide({ ...editor, role: 'viewer', grant: null })).toEqual({
      allow: false,
      reason: 'this needs the admin role',
    });
    // A project admin grant is enough, and an editor write role restricts nothing.
    expect(decide({ ...editor, grant: 'admin' })).toEqual({ allow: true, role: 'admin' });
    expect(decide({ ...editor, writeRole: 'editor' })).toEqual({ allow: true, role: 'editor' });
    // Routes that don't write the environment directly ignore it: proposing a change request.
    expect(
      decide({ ...editor, route: { scope: 'change-requests:write', role: 'editor' } }),
    ).toEqual({ allow: true, role: 'editor' });
    // So does a route with no environment, even one declaring environmentWrite.
    expect(decide({ ...editor, environment: undefined })).toEqual({ allow: true, role: 'editor' });
    // A token is held to its owner's write role too.
    expect(decide({ ...editor, token: allScopes })).toMatchObject({ allow: false });
  });

  it('looks the write role up only for direct writes by someone below admin', () => {
    const write = { scope: 'flags:write', role: 'editor', environmentWrite: true } as const;
    expect(needsWriteRole(base({ route: write, role: 'editor' }))).toBe(true);
    expect(needsWriteRole(base({ route: write, role: 'viewer' }))).toBe(true);
    expect(needsWriteRole(base({ route: write, role: 'admin' }))).toBe(false);
    expect(needsWriteRole(base({ route: write, environment: undefined }))).toBe(false);
    expect(needsWriteRole(base({ route: write, project: undefined }))).toBe(false);
    expect(needsWriteRole(base({ route: { scope: 'flags:write', role: 'editor' } }))).toBe(false);
    expect(() => decide(base({ route: write, role: 'editor', grant: undefined }))).toThrow(
      /needsWriteRole/,
    );
    // The grant is needed when the write role, not the route, puts the role short.
    expect(needsGrant(base({ route: write, role: 'editor', writeRole: 'admin' }))).toBe(true);
    expect(needsGrant(base({ route: write, role: 'editor', writeRole: 'editor' }))).toBe(false);
    expect(requiredRole(write, 'production', 'admin')).toBe('admin');
    expect(requiredRole({ ...write, role: 'admin' }, 'production', 'editor')).toBe('admin');
  });

  const role = fc.constantFrom<Role>(...ROLES);
  const scope = fc.constantFrom<Scope>(...SCOPES);
  const key = fc.constantFrom('alpha', 'beta');
  const route: fc.Arbitrary<RoutePolicy> = fc.oneof(
    fc.record({ scope, role: fc.option(role, { nil: undefined }) }),
    fc.record({ scope, role: fc.option(role, { nil: undefined }), environmentWrite: fc.boolean() }),
    fc.record({ sessionOnly: fc.constant(true), role: fc.option(role, { nil: undefined }) }),
  );
  const token: fc.Arbitrary<TokenLimits> = fc.record({
    scopes: fc.subarray([...SCOPES]),
    projectKey: fc.option(key, { nil: null }),
    environmentKeys: fc.option(fc.subarray(['development', 'production']), { nil: null }),
  });
  const request: fc.Arbitrary<PolicyRequest> = fc.record({
    route,
    project: fc.option(key, { nil: undefined }),
    environment: fc.option(fc.constantFrom('development', 'production'), { nil: undefined }),
    role,
    grant: fc.option(role, { nil: null }),
    writeRole: fc.constantFrom<Role>('editor', 'admin'),
    token: fc.option(token, { nil: undefined }),
  });

  it('never lets a grant narrow access, nor a token widen it', () => {
    fc.assert(
      fc.property(request, role, (r, higher) => {
        const d = decide(r);
        // Raising the grant never turns an allow into a deny.
        if (d.allow && atLeast(higher, r.grant ?? 'viewer')) {
          expect(decide({ ...r, grant: higher }).allow).toBe(true);
        }
        // A token request is allowed only if the same session request is.
        if (r.token !== undefined && d.allow && r.route.sessionOnly !== true) {
          expect(decide({ ...r, token: undefined }).allow).toBe(true);
        }
        // Whatever is allowed is allowed at a role at least the route's.
        if (d.allow) expect(atLeast(d.role, requiredRole(r.route))).toBe(true);
        // A stricter write role never allows more, and lifting it never refuses.
        if (r.writeRole === 'editor') {
          if (!d.allow) expect(decide({ ...r, writeRole: 'admin' }).allow).toBe(false);
        } else if (d.allow) {
          expect(decide({ ...r, writeRole: 'editor' }).allow).toBe(true);
        }
        // A direct write that is allowed holds the environment's write role.
        if (d.allow && r.route.environmentWrite === true && r.environment !== undefined) {
          expect(atLeast(d.role, r.writeRole ?? 'editor')).toBe(true);
        }
        // Without a project, the grant is never consulted.
        if (r.project === undefined) {
          expect(decide({ ...r, grant: 'admin' })).toEqual(d);
        }
      }),
    );
  });
});
