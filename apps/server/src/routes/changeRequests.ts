import { keySchema, prerequisiteSchema, ruleSchema, serveSchema, LIMITS } from '@flagship/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { allows, authorizeWrite } from '../auth/guard.js';
import type { Context } from '../context.js';
import { parse } from '../errors.js';
import { operations } from '../openapi.js';
import {
  applyChange,
  changeRequestEnvironment,
  closeChange,
  getChangeRequest,
  listChangeRequests,
  proposeChange,
  proposeSegmentChange,
  rebaseChange,
  reviewChange,
} from '../services/changeRequests.js';
import type { Scope } from '../services/flags.js';
import { getEnvironment, getProject } from '../services/projects.js';
import { segmentBody } from './flags.js';
import { actorOf } from './note.js';

const text = z.string().max(4000);
const revision = z.strictObject({ revision: z.int().min(1) });

const proposalInput = z.strictObject({
  baseVersion: z.int().min(1),
  title: z.string().trim().min(1).max(200),
  description: text.optional(),
  enabled: z.boolean(),
  offVariant: keySchema,
  prerequisites: z.array(prerequisiteSchema).max(LIMITS.prerequisitesPerFlag),
  rules: z.array(ruleSchema).max(LIMITS.rulesPerFlag),
  fallthrough: serveSchema,
});

const segmentProposalInput = z.strictObject({
  baseVersion: z.int().min(0),
  title: z.string().trim().min(1).max(200),
  description: text.optional(),
  segment: z.strictObject(segmentBody).nullable(),
});

const reviewInput = z.strictObject({
  revision: z.int().min(1),
  decision: z.enum(['comment', 'approve', 'request_changes']),
  body: text.optional(),
});

const listQuery = z.object({
  status: z.enum(['open', 'applied', 'closed']).optional(),
  environment: keySchema.optional(),
  flag: keySchema.optional(),
  segment: keySchema.optional(),
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const projectParams = z.object({ project: keySchema });
const requestParams = z.object({ project: keySchema, id: z.uuid() });
const targetParams = z.object({ project: keySchema, flag: keySchema, environment: keySchema });
const segmentParams = z.object({
  project: keySchema,
  environment: keySchema,
  segment: keySchema,
});
const closeInput = z.strictObject({ reason: text.optional() });

const op = operations('change-requests');

export function changeRequestRoutes(ctx: Context) {
  const scope = async (request: FastifyRequest, projectKey: string): Promise<Scope> => {
    return {
      db: ctx.db,
      project: await getProject(ctx.db, projectKey),
      actor: actorOf(request),
      retention: ctx.config.changeRetention,
    };
  };

  return async (api: FastifyInstance): Promise<void> => {
    api.get(
      '/projects/:project/change-requests',
      {
        config: {
          scope: 'change-requests:read',
          openapi: op('listChangeRequests', 'List change requests, newest first', {
            params: projectParams,
            query: listQuery,
          }),
        },
      },
      async (request) => {
        const { project } = parse(projectParams, request.params, 'path');
        const q = parse(listQuery, request.query, 'query');
        const p = await getProject(ctx.db, project);
        const environmentId =
          q.environment === undefined
            ? undefined
            : (await getEnvironment(ctx.db, p.id, q.environment)).id;
        const requests = await listChangeRequests(ctx.db, p.id, { ...q, environmentId });
        const last = requests.at(-1);
        return {
          changeRequests: requests,
          next: requests.length === q.limit && last !== undefined ? last.id : null,
        };
      },
    );

    api.post(
      '/projects/:project/flags/:flag/environments/:environment/change-requests',
      {
        config: {
          role: 'editor',
          scope: 'change-requests:write',
          openapi: op(
            'proposeFlagChange',
            'Propose new targeting for a flag in a protected environment',
            { params: targetParams, body: proposalInput, status: [201] },
          ),
        },
      },
      async (request, reply) => {
        const p = parse(targetParams, request.params, 'path');
        const { baseVersion, title, description, ...config } = parse(
          proposalInput,
          request.body,
          'change request',
        );
        const s = await scope(request, p.project);
        const env = await getEnvironment(ctx.db, s.project.id, p.environment);
        const created = await proposeChange(s, { id: env.id, key: env.key }, p.flag, {
          baseVersion,
          title,
          description,
          config,
        });
        return reply.status(201).send(created);
      },
    );

    api.post(
      '/projects/:project/environments/:environment/segments/:segment/change-requests',
      {
        config: {
          role: 'editor',
          scope: 'change-requests:write',
          openapi: op('proposeSegmentChange', 'Propose creating, editing or deleting a segment', {
            params: segmentParams,
            body: segmentProposalInput,
            status: [201],
          }),
        },
      },
      async (request, reply) => {
        const p = parse(segmentParams, request.params, 'path');
        const { segment, ...rest } = parse(segmentProposalInput, request.body, 'change request');
        const s = await scope(request, p.project);
        const env = await getEnvironment(ctx.db, s.project.id, p.environment);
        const created = await proposeSegmentChange(s, { id: env.id, key: env.key }, p.segment, {
          ...rest,
          segment:
            segment === null
              ? null
              : {
                  name: segment.name,
                  description: segment.description ?? '',
                  included: segment.included,
                  excluded: segment.excluded,
                  rules: segment.rules,
                },
        });
        return reply.status(201).send(created);
      },
    );

    api.get(
      '/projects/:project/change-requests/:id',
      {
        config: {
          scope: 'change-requests:read',
          openapi: op('getChangeRequest', 'A change request with its revisions and reviews', {
            params: requestParams,
          }),
        },
      },
      async (request) => {
        const p = parse(requestParams, request.params, 'path');
        const project = await getProject(ctx.db, p.project);
        return getChangeRequest(ctx.db, project.id, p.id);
      },
    );

    api.post(
      '/projects/:project/change-requests/:id/reviews',
      {
        config: {
          role: 'editor',
          scope: 'change-requests:write',
          openapi: op(
            'reviewChangeRequest',
            'Comment on, approve or request changes to a revision',
            { params: requestParams, body: reviewInput, status: [201] },
          ),
        },
      },
      async (request, reply) => {
        const p = parse(requestParams, request.params, 'path');
        const body = parse(reviewInput, request.body, 'review');
        const s = await scope(request, p.project);
        // An approval stands in for a direct write, so only those who may
        // write there directly can give one.
        if (body.decision === 'approve') {
          await authorizeWrite(
            ctx,
            request,
            await changeRequestEnvironment(ctx.db, s.project.id, p.id),
          );
        }
        return reply.status(201).send(await reviewChange(s, p.id, body));
      },
    );

    api.post(
      '/projects/:project/change-requests/:id/apply',
      {
        config: {
          role: 'editor',
          scope: 'change-requests:write',
          openapi: op('applyChangeRequest', 'Apply an approved revision', {
            params: requestParams,
            body: revision,
          }),
        },
      },
      async (request) => {
        const p = parse(requestParams, request.params, 'path');
        const body = parse(revision, request.body, 'apply');
        const s = await scope(request, p.project);
        await authorizeWrite(
          ctx,
          request,
          await changeRequestEnvironment(ctx.db, s.project.id, p.id),
        );
        return applyChange(s, p.id, body);
      },
    );

    api.post(
      '/projects/:project/change-requests/:id/rebase',
      {
        config: {
          role: 'editor',
          scope: 'change-requests:write',
          openapi: op('rebaseChangeRequest', 'Rebase a revision onto the current version', {
            params: requestParams,
            body: revision,
          }),
        },
      },
      async (request) => {
        const p = parse(requestParams, request.params, 'path');
        const body = parse(revision, request.body, 'rebase');
        return rebaseChange(await scope(request, p.project), p.id, body);
      },
    );

    api.post(
      '/projects/:project/change-requests/:id/close',
      {
        config: {
          role: 'editor',
          scope: 'change-requests:write',
          openapi: op('closeChangeRequest', 'Close a change request without applying it', {
            params: requestParams,
            body: closeInput,
            bodyOptional: true,
          }),
        },
      },
      async (request) => {
        const p = parse(requestParams, request.params, 'path');
        const body = parse(closeInput, request.body ?? {}, 'close');
        const s = await scope(request, p.project);
        return closeChange(s, p.id, await allows(ctx, request, 'admin'), body);
      },
    );
  };
}
