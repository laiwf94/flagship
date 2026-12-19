import { keySchema } from '@flagship/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Context } from '../context.js';
import { parse } from '../errors.js';
import { operations } from '../openapi.js';
import { getEnvironment, getProject } from '../services/projects.js';
import { listSdkInstances, type SdkInstanceQueue } from '../services/sdkInstances.js';

const envParams = z.object({ project: keySchema, environment: keySchema });
const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

/** Missed heartbeats before an instance is shown as stale. */
export const STALE_AFTER_HEARTBEATS = 3;

const op = operations('sdk-instances');

export function sdkInstanceRoutes(ctx: Context, queue: SdkInstanceQueue) {
  return async (api: FastifyInstance): Promise<void> => {
    api.get(
      '/projects/:project/environments/:environment/sdk-instances',
      {
        config: {
          scope: 'projects:read',
          openapi: op(
            'listSdkInstances',
            'SDK instances connected to an environment, with the stale, lagging and outdated ones marked',
            { params: envParams, query: listQuery },
          ),
        },
      },
      async (request) => {
        const { project, environment } = parse(envParams, request.params, 'path');
        const { limit } = parse(listQuery, request.query, 'query');
        const p = await getProject(ctx.db, project);
        const e = await getEnvironment(ctx.db, p.id, environment);
        return listSdkInstances(ctx.db, e.id, {
          now: ctx.now(),
          staleAfterMs: STALE_AFTER_HEARTBEATS * ctx.config.sdkHeartbeatSeconds * 1000,
          limit,
          pending: queue.pendingFor(e.id),
        });
      },
    );
  };
}
