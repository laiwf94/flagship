import type { Readable } from 'node:stream';
import { keySchema } from '@flagship/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Context } from '../context.js';
import { AppError, parse } from '../errors.js';
import { operations } from '../openapi.js';
import type { Scope } from '../services/flags.js';
import { versionConflict } from '../services/flags.js';
import { getEnvironment, getProject } from '../services/projects.js';
import { buildMemberFile, getMemberFile, setMemberFile } from '../services/segmentFiles.js';
import { getSegment } from '../services/segments.js';
import { actorOf } from './note.js';

const segmentParams = z.object({ project: keySchema, environment: keySchema, segment: keySchema });
const versionQuery = z.object({ version: z.coerce.number().int().min(0) });

const op = operations('segments');

const UPLOAD_DESCRIPTION =
  'Newline-separated keys of the segment\u2019s context kind, up to 1,000,000 of at most 256 ' +
  'characters each, as UTF-8. A trailing carriage return is dropped, blank lines are skipped and ' +
  'nothing else is trimmed. Only a hash of each key is stored.';

/**
 * Large segments: the membership file a segment names, uploaded as lines of
 * keys and streamed through the builder, so the server never holds the keys.
 */
export function segmentFileRoutes(ctx: Context) {
  const scope = async (request: FastifyRequest, projectKey: string): Promise<Scope> => ({
    db: ctx.db,
    project: await getProject(ctx.db, projectKey),
    actor: actorOf(request),
    retention: ctx.config.changeRetention,
  });
  const env = async (projectId: string, key: string) => {
    const e = await getEnvironment(ctx.db, projectId, key);
    return { id: e.id, key: e.key };
  };

  return async (api: FastifyInstance): Promise<void> => {
    // Uploads reach the handler as the request stream, unparsed and unbuffered.
    api.removeContentTypeParser(['text/plain']);
    api.addContentTypeParser(
      ['text/plain', 'application/octet-stream'],
      (_request, payload, done) => {
        done(null, payload);
      },
    );

    api.get(
      '/projects/:project/environments/:environment/segments/:segment/members',
      {
        config: {
          scope: 'segments:read',
          openapi: op('getSegmentMembers', 'The membership file a segment names, if any', {
            params: segmentParams,
          }),
        },
      },
      async (request) => {
        const p = parse(segmentParams, request.params, 'path');
        const project = await getProject(ctx.db, p.project);
        const e = await env(project.id, p.environment);
        return { memberFile: await getMemberFile(ctx.db, e.id, p.segment) };
      },
    );

    api.put(
      '/projects/:project/environments/:environment/segments/:segment/members',
      {
        config: {
          role: 'editor',
          environmentWrite: true,
          scope: 'segments:write',
          openapi: op(
            'uploadSegmentMembers',
            'Replace the keys a segment includes through its membership file',
            {
              description:
                'Builds a membership file from the uploaded keys and points the segment at it, ' +
                'as a new segment version. The include and exclude lists and the rules stay; ' +
                'the exclude list still wins over the file.',
              params: segmentParams,
              query: versionQuery,
              textBody: UPLOAD_DESCRIPTION,
            },
          ),
        },
      },
      async (request) => {
        const p = parse(segmentParams, request.params, 'path');
        const q = parse(versionQuery, request.query, 'query');
        const s = await scope(request, p.project);
        const e = await env(s.project.id, p.environment);
        // Refuse a stale version before reading a large body; the write checks again.
        const live = await getSegment(ctx.db, e.id, p.segment);
        if (live.version !== q.version)
          throw versionConflict(`segment "${p.segment}"`, live.version);
        const body = request.body as Readable | undefined;
        if (body === undefined || typeof body[Symbol.asyncIterator] !== 'function') {
          throw new AppError(
            'unsupported_media_type',
            'upload the keys as text/plain or application/octet-stream',
          );
        }
        const file = await buildMemberFile(body, ctx.config.segmentUploadMaxBytes);
        return setMemberFile(s, e, p.segment, file, q.version);
      },
    );

    api.delete(
      '/projects/:project/environments/:environment/segments/:segment/members',
      {
        config: {
          role: 'editor',
          environmentWrite: true,
          scope: 'segments:write',
          openapi: op('deleteSegmentMembers', 'Stop including the keys of a membership file', {
            params: segmentParams,
            query: versionQuery,
          }),
        },
      },
      async (request) => {
        const p = parse(segmentParams, request.params, 'path');
        const q = parse(versionQuery, request.query, 'query');
        const s = await scope(request, p.project);
        return setMemberFile(s, await env(s.project.id, p.environment), p.segment, null, q.version);
      },
    );
  };
}
