import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Context } from '../context.js';
import { parse } from '../errors.js';
import { operations } from '../openapi.js';
import { auditChainHead, listAuditCheckpoints, readAuditChain } from '../services/auditChain.js';

const chainQuery = z.object({
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

const op = operations('audit');

/**
 * The whole audit chain, across every project, for export and verification
 * (`flagship audit export` and `flagship audit verify`). Admins everywhere
 * only: it holds every project's history.
 */
export function auditChainRoutes(ctx: Context) {
  return async (api: FastifyInstance): Promise<void> => {
    api.get(
      '/audit/chain',
      {
        config: {
          role: 'admin',
          scope: 'audit:read',
          openapi: op('readAuditChain', 'Linked audit entries of every project, in chain order', {
            query: chainQuery,
          }),
        },
      },
      async (request) => {
        const q = parse(chainQuery, request.query, 'query');
        return readAuditChain(ctx.db, q.after, q.limit);
      },
    );

    api.get(
      '/audit/checkpoints',
      {
        config: {
          role: 'admin',
          scope: 'audit:read',
          openapi: op(
            'listAuditCheckpoints',
            "The audit chain's head, its signed daily checkpoints and the signing key",
          ),
        },
      },
      async () => {
        const key = ctx.config.auditSigningKey;
        const [head, checkpoints] = await Promise.all([
          auditChainHead(ctx.db),
          listAuditCheckpoints(ctx.db),
        ]);
        return {
          head,
          key: key === undefined ? null : { keyId: key.keyId, publicKey: key.publicKey },
          checkpoints,
        };
      },
    );
  };
}
