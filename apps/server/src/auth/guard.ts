import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Context } from '../context.js';
import type { Role } from '../db/schema.js';
import { AppError } from '../errors.js';
import { projectRoleOf } from '../services/projectRoles.js';
import { safeEqual } from '../util.js';
import { decide, needsGrant, type RoutePolicy, type TokenLimits } from './policy.js';
import type { Scope } from './scopes.js';
import { resolveSession, SESSION_COOKIE, type SessionUser } from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
    session: { csrfToken: string; tokenHash: Buffer } | null;
    /** The API token a request authenticated with, when it did not use a session. */
    apiToken: { id: string; name: string; limits: TokenLimits } | null;
  }
  interface FastifyContextConfig {
    /**
     * Least role for the route, checked by the policy against the user or the
     * token's owner: their role everywhere, or their grant in the route's project.
     */
    role?: Role;
    /** Route that needs no session (sign-in). */
    public?: boolean;
    /** The scope an API token needs for this route. */
    scope?: Scope;
    /** Route that API tokens can never use (sessions, users, tokens themselves). */
    sessionOnly?: boolean;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Rejects cross-origin state changes. Browsers always send Origin on
 * cross-origin POST/PUT/DELETE, so a mismatch means another site is driving
 * the user's browser. Requests without Origin (curl, server-side clients)
 * carry no ambient browser credentials worth protecting beyond the CSRF token.
 */
export function checkOrigin(ctx: Context, request: FastifyRequest): void {
  if (SAFE_METHODS.has(request.method)) return;
  const origin = request.headers.origin;
  if (origin === undefined) return;
  const own = `${request.protocol}://${request.host}`;
  if (origin === own || ctx.config.allowedOrigins.includes(origin)) return;
  throw new AppError('permission_denied', 'cross-origin request refused');
}

/**
 * onRoute hook for /api: every route must say whether API tokens can use it
 * (`scope`) or not (`sessionOnly`), so a new route can't be left open to
 * tokens, or closed to them, by omission.
 */
export function requireScopeDeclaration(route: {
  method: string | string[];
  url: string;
  config?: unknown;
}): void {
  const config = (route.config ?? {}) as { public?: boolean; scope?: Scope; sessionOnly?: boolean };
  const declared =
    (config.public === true ? 1 : 0) +
    (config.scope !== undefined ? 1 : 0) +
    (config.sessionOnly === true ? 1 : 0);
  if (declared !== 1) {
    const method = Array.isArray(route.method) ? route.method.join(',') : route.method;
    throw new Error(
      `${method} ${route.url} must declare exactly one of public, scope or sessionOnly`,
    );
  }
}

function param(request: FastifyRequest, name: string): string | undefined {
  const value = (request.params as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Asks the policy whether `user` (through `token`, when given) may use the
 * request's route, looking up their grant in the route's project only when
 * their role everywhere falls short. Returns the role that applies, or throws
 * permission_denied with the policy's reason.
 */
export async function authorize(
  ctx: Pick<Context, 'db'>,
  request: FastifyRequest,
  user: SessionUser,
  token?: TokenLimits,
  route: RoutePolicy = request.routeOptions.config,
): Promise<Role> {
  const input = {
    route,
    project: param(request, 'project'),
    environment: param(request, 'environment'),
    role: user.role,
    token,
  };
  const grant =
    needsGrant(input) && input.project !== undefined
      ? await projectRoleOf(ctx.db, user.id, input.project)
      : undefined;
  const decision = decide({ ...input, grant });
  if (!decision.allow) throw new AppError('permission_denied', decision.reason);
  return decision.role;
}

/**
 * Whether the request's user holds `role` where the request is, for a handler
 * that allows more to some roles than the route's own least role. Asks the same
 * policy as the guard, with the route's declaration narrowed to `role`.
 */
export async function allows(
  ctx: Pick<Context, 'db'>,
  request: FastifyRequest,
  role: Role,
): Promise<boolean> {
  const user = currentUser(request);
  try {
    await authorize(ctx, request, user, request.apiToken?.limits, {
      ...request.routeOptions.config,
      role,
    });
    return true;
  } catch (err) {
    if (err instanceof AppError && err.code === 'permission_denied') return false;
    throw err;
  }
}

function bearer(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  return header.slice(7).trim();
}

/**
 * onRequest hook for /api routes: origin first, then either an API token
 * (`Authorization: Bearer fst_...`) or the session cookie with its CSRF token
 * and role. A token is not an ambient browser credential, so it needs no CSRF
 * token; when one is given, the cookie is ignored.
 */
export function sessionGuard(ctx: Context) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    checkOrigin(ctx, request);
    const config = request.routeOptions.config;
    if (config.public === true) return;

    const raw = bearer(request);
    if (raw !== undefined) {
      const identity = await ctx.tokens.authenticate(raw);
      if (identity === undefined) {
        throw new AppError('unauthenticated', 'unknown, expired or revoked API token');
      }
      await authorize(ctx, request, identity.user, identity);
      request.user = identity.user;
      request.apiToken = {
        id: identity.id,
        name: identity.name,
        limits: {
          scopes: identity.scopes,
          projectKey: identity.projectKey,
          environmentKeys: identity.environmentKeys,
        },
      };
      return;
    }

    const token = request.cookies[SESSION_COOKIE];
    const session =
      token === undefined ? undefined : await resolveSession(ctx.db, ctx.config, token, ctx.now());
    if (session === undefined) throw new AppError('unauthenticated', 'sign in required');

    if (!SAFE_METHODS.has(request.method)) {
      const given = request.headers['x-csrf-token'];
      if (typeof given !== 'string' || !safeEqual(given, session.csrfToken)) {
        throw new AppError('permission_denied', 'missing or invalid CSRF token');
      }
    }
    await authorize(ctx, request, session.user);
    request.user = session.user;
    request.session = { csrfToken: session.csrfToken, tokenHash: session.tokenHash };
  };
}

/** The signed-in user; only call from routes behind sessionGuard. */
export function currentUser(request: FastifyRequest): SessionUser {
  if (request.user === null) throw new AppError('unauthenticated', 'sign in required');
  return request.user;
}
