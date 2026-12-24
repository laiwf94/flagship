import type { Role } from '../db/schema.js';
import { isReadScope, type Scope } from './scopes.js';

/**
 * Who may call which /api route, in one place. Every route declares what it
 * needs in its config (`public`, `scope` or `sessionOnly`, and `role`); the
 * guard turns the request into a `PolicyRequest` and calls `decide`, and so
 * does any handler that needs a role for a narrower action. Nothing else
 * compares roles.
 *
 * A user has a role everywhere and may be granted a role in single projects.
 * On a route that names a `:project`, the higher of the two applies; on any
 * other route, only the role everywhere does. A grant can only add, so a
 * project grant never narrows what the user could already do.
 */

export const ROLES = ['viewer', 'editor', 'admin'] as const satisfies readonly Role[];

const RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2 };

export function atLeast(have: Role, need: Role): boolean {
  return RANK[have] >= RANK[need];
}

/** The higher of the role everywhere and the project's grant. */
export function effectiveRole(base: Role, granted: Role | null): Role {
  return granted !== null && RANK[granted] > RANK[base] ? granted : base;
}

/** What a route declares about access, as in its Fastify config. */
export interface RoutePolicy {
  public?: boolean | undefined;
  scope?: Scope | undefined;
  sessionOnly?: boolean | undefined;
  /** Least role; viewer when absent. */
  role?: Role | undefined;
}

/** The limits an API token adds to its owner. */
export interface TokenLimits {
  scopes: readonly Scope[];
  /** The one project it reaches, or null for all of them. */
  projectKey: string | null;
  /** The environments it may write to, or null for all of them. */
  environmentKeys: readonly string[] | null;
}

export interface PolicyRequest {
  route: RoutePolicy;
  /** The route's `:project`, when it names one. */
  project: string | undefined;
  /** The route's `:environment`, when it names one. */
  environment: string | undefined;
  /** The user's role everywhere. */
  role: Role;
  /**
   * The user's grant in `project`: a role, null for none, or undefined when it
   * was not looked up. `needsGrant` says when it must be.
   */
  grant: Role | null | undefined;
  /** Set when the request authenticated with an API token. */
  token?: TokenLimits | undefined;
}

export type Decision = { allow: true; role: Role } | { allow: false; reason: string };

export function requiredRole(route: RoutePolicy): Role {
  return route.role ?? 'viewer';
}

/**
 * Whether `decide` needs the user's grant in the route's project: only when
 * the route names one and the role everywhere falls short, so most requests
 * cost no lookup.
 */
export function needsGrant(request: Omit<PolicyRequest, 'grant'>): boolean {
  return (
    request.route.public !== true &&
    request.project !== undefined &&
    !atLeast(request.role, requiredRole(request.route))
  );
}

/** The policy. Pure: everything it reads is in the request. */
export function decide(request: PolicyRequest): Decision {
  const { route, token } = request;
  if (route.public === true) return { allow: true, role: request.role };

  if (token !== undefined) {
    const scope = route.scope;
    if (scope === undefined) {
      return { allow: false, reason: 'API tokens cannot use this route; sign in instead' };
    }
    if (!token.scopes.includes(scope)) {
      return { allow: false, reason: `this token lacks the ${scope} scope` };
    }
    if (token.projectKey !== null && request.project !== token.projectKey) {
      return { allow: false, reason: `this token is limited to project "${token.projectKey}"` };
    }
    if (token.environmentKeys !== null) {
      const allowed =
        request.environment === undefined
          ? isReadScope(scope)
          : token.environmentKeys.includes(request.environment);
      if (!allowed) {
        const keys = token.environmentKeys;
        return {
          allow: false,
          reason:
            `this token is limited to the ${keys.join(', ')} environment` +
            (keys.length === 1 ? '' : 's'),
        };
      }
    }
  }

  const need = requiredRole(route);
  if (
    request.project !== undefined &&
    request.grant === undefined &&
    !atLeast(request.role, need)
  ) {
    throw new Error('decide needs the project grant; check needsGrant first');
  }
  const role =
    request.project === undefined
      ? request.role
      : effectiveRole(request.role, request.grant ?? null);
  if (!atLeast(role, need)) return { allow: false, reason: `this needs the ${need} role` };
  return { allow: true, role };
}
