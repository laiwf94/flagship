import { keySchema } from '@flagship/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Context } from '../context.js';
import { parse } from '../errors.js';
import { operations } from '../openapi.js';
import { getEnvironment, getProject } from '../services/projects.js';
import { listContextCatalog, type ContextCatalogQueue } from '../services/contextCatalog.js';

const envParams = z.object({ project: keySchema, environment: keySchema });

const op = operations('context-catalog');

export function contextCatalogRoutes(ctx: Context, queue: ContextCatalogQueue) {
  return async (api: FastifyInstance): Promise<void> => {
    api.get(
      '/projects/:project/environments/:environment/context-catalog',
      {
        config: {
          scope: 'projects:read',
          openapi: op(
            'getContextCatalog',
            'The context kinds and attributes SDKs report evaluating in an environment, with types and sample values',
            {
              params: envParams,
              description:
                'Private attributes have a name and types but never samples, and `key` has no samples. Attributes no SDK has reported for 30 days are left out.',
            },
          ),
        },
      },
      async (request) => {
        const { project, environment } = parse(envParams, request.params, 'path');
        const p = await getProject(ctx.db, project);
        const e = await getEnvironment(ctx.db, p.id, environment);
        return listContextCatalog(ctx.db, e.id, queue.pendingFor(e.id));
      },
    );
  };
}
