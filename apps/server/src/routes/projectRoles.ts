import { keySchema } from '@flagship/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../auth/guard.js';
import { ROLES } from '../auth/policy.js';
import type { Context } from '../context.js';
import { parse } from '../errors.js';
import { operations } from '../openapi.js';
import { listProjectMembers, removeProjectRole, setProjectRole } from '../services/projectRoles.js';
import { actorOf } from './note.js';

const projectParams = z.object({ project: keySchema });
const memberParams = projectParams.extend({ user: z.uuid() });
const grantInput = z.strictObject({ role: z.enum(ROLES) });

const op = operations('projects');

/**
 * Roles granted in one project. Admins of the project (by grant or everywhere)
 * manage them; like users and tokens, only from a signed-in session, so a
 * leaked token can't raise anyone's role.
 */
export function projectRoleRoutes(ctx: Context) {
  return async (api: FastifyInstance): Promise<void> => {
    api.get(
      '/projects/:project/members',
      {
        config: {
          role: 'admin',
          sessionOnly: true,
          openapi: op('listProjectMembers', 'Users granted a role in the project', {
            params: projectParams,
          }),
        },
      },
      async (request) => {
        const { project } = parse(projectParams, request.params, 'path');
        return { members: await listProjectMembers(ctx.db, project) };
      },
    );

    api.put(
      '/projects/:project/members/:user',
      {
        config: {
          role: 'admin',
          sessionOnly: true,
          openapi: op('setProjectRole', "Grant or change a user's role in the project", {
            params: memberParams,
            body: grantInput,
          }),
        },
      },
      async (request) => {
        const p = parse(memberParams, request.params, 'path');
        const body = parse(grantInput, request.body, 'project role');
        const actor = { ...actorOf(request), id: currentUser(request).id };
        return setProjectRole(ctx.db, p.project, p.user, body.role, actor);
      },
    );

    api.delete(
      '/projects/:project/members/:user',
      {
        config: {
          role: 'admin',
          sessionOnly: true,
          openapi: op('removeProjectRole', "Take a user's role in the project away", {
            params: memberParams,
            status: [204],
          }),
        },
      },
      async (request, reply) => {
        const p = parse(memberParams, request.params, 'path');
        const actor = { ...actorOf(request), id: currentUser(request).id };
        await removeProjectRole(ctx.db, p.project, p.user, actor);
        return reply.status(204).send();
      },
    );
  };
}
