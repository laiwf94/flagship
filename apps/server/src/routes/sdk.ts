import {
  LIMITS,
  AnswerText,
  answerDelta,
  contextSchema,
  evaluateAnswer,
  evaluationChecksum,
  keySchema,
  own,
  type AnsweredFlag,
  type Flag,
} from '@flagship/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateSdk } from '../auth/sdk.js';
import type { Context } from '../context.js';
import type { Metrics } from '../metrics.js';
import type { KeyKind } from '../db/schema.js';
import { AppError, parse } from '../errors.js';
import { nativeSha256 } from '../services/rulesets.js';
import type { ExperimentEventQueue } from '../services/experimentEvents.js';
import type { ExposureQueue } from '../services/exposures.js';
import type { Hub } from '../streaming/hub.js';
import { pickEncoding, type Encoding } from '../storage/bodies.js';
import type { Snapshot, SnapshotBuilder } from '../storage/builder.js';

export interface SdkDeps {
  cache: SnapshotBuilder;
  hub: Hub;
  exposures: ExposureQueue;
  experiments: ExperimentEventQueue;
  metrics: Metrics;
}

const LAST_EVENT_ID = /^\d{1,15}$/;

const evaluateBody = z.strictObject({ context: contextSchema });

const rulesetQuery = z.strictObject({
  since: z
    .string()
    .regex(/^\d{1,15}$/, 'must be a ruleset version')
    .transform(Number)
    .optional(),
});

const evaluateQuery = z
  .strictObject({
    since: z
      .string()
      .regex(/^\d{1,15}$/, 'must be a ruleset version')
      .transform(Number)
      .optional(),
    base: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'must be the checksum of the answer the caller holds')
      .optional(),
  })
  .refine((q) => (q.since === undefined) === (q.base === undefined), {
    message: 'since and base go together',
  });

/** What a ruleset response's body holds. */
export const RULESET_HEADER = 'x-flagship-ruleset';

const ENCODING_SUFFIX: Record<Encoding, string> = { br: '.br', gzip: '.gz', identity: '' };

/**
 * Whether an If-None-Match header names this version in any encoding. Each
 * encoding has its own strong tag, as RFC 9110 asks, but they all name the
 * same ruleset, so any of them is current.
 */
export function etagMatches(header: string | undefined, tag: string): boolean {
  if (header === undefined) return false;
  for (const raw of header.split(',')) {
    const t = raw.trim();
    if (t === '*') return true;
    const m = /^(?:W\/)?"([^"]*)"$/.exec(t);
    if (m?.[1]?.replace(/\.(?:br|gz)$/, '') === tag) return true;
  }
  return false;
}

/** Items in one events request, counted across all three lists. */
const MAX_EVENTS = 1000;

const contextKey = z.string().min(1).max(LIMITS.contextStringLength);
const timestamp = z.int().min(0);

/**
 * `events` are exposure counts per flag and variant (every SDK sends these).
 * `exposures` are first exposures per context, which SDKs send only for
 * contexts bucketed by a percentage split, and `conversions` come from
 * `track()`. A request may carry any mix, up to 1,000 items in all.
 */
const eventsBody = z
  .strictObject({
    events: z
      .array(
        z.strictObject({
          flag: keySchema,
          variant: keySchema,
          count: z.int().min(1).max(1_000_000),
          at: timestamp.optional(),
        }),
      )
      .max(MAX_EVENTS)
      .optional(),
    exposures: z
      .array(
        z.strictObject({ flag: keySchema, variant: keySchema, key: contextKey, at: timestamp }),
      )
      .max(MAX_EVENTS)
      .optional(),
    conversions: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'must be 8 to 64 letters, digits, - or _'),
          event: keySchema,
          key: contextKey,
          value: z.number().min(-1e15).max(1e15).optional(),
          at: timestamp,
        }),
      )
      .max(MAX_EVENTS)
      .optional(),
  })
  .refine(
    (b) => {
      const n = (b.events?.length ?? 0) + (b.exposures?.length ?? 0) + (b.conversions?.length ?? 0);
      return n >= 1 && n <= MAX_EVENTS;
    },
    { message: `between 1 and ${MAX_EVENTS} items in all` },
  );

function lastEventId(request: FastifyRequest): number | undefined {
  const raw = request.headers['last-event-id'];
  return typeof raw === 'string' && LAST_EVENT_ID.test(raw) ? Number(raw) : undefined;
}

/**
 * Tells an SDK whether its environment needs approvals for changes. SDKs
 * apply local overrides only when this says false, so a production key never
 * serves a value someone set on their machine. It is sent on every answer, so
 * an SDK notices on its next poll or reconnect when an environment becomes
 * protected.
 */
export const PROTECTED_HEADER = 'x-flagship-environment-protected';

/**
 * SDK routes are called from other origins (browser apps using a client
 * key), never with cookies, so CORS is open and credentials are off.
 */
function cors(reply: FastifyReply): void {
  void reply.header('access-control-allow-origin', '*');
  void reply.header(
    'access-control-expose-headers',
    `etag, retry-after, x-request-id, ${PROTECTED_HEADER}, ${RULESET_HEADER}`,
  );
}

export function sdkRoutes(ctx: Context, deps: SdkDeps) {
  /**
   * The flags whose answer for `context` changed between version `since` and
   * `head`, if the caller's answer at `since` (checksum `base`) is the one
   * this server would have given. Only the affected flags are evaluated
   * against the old ruleset; every other flag answers the same in both.
   */
  const changedSince = async (
    head: Snapshot,
    since: number,
    base: string,
    after: Record<string, AnsweredFlag>,
    text: AnswerText,
    context: unknown,
    include: (flag: Flag) => boolean,
  ) => {
    const old = await deps.cache.evaluationBase(head, since);
    if (old === undefined) return undefined;
    const before = evaluateAnswer(old.ruleset, context, include, old.affected);
    const swap = new Map(old.affected.map((key) => [key, own(before, key)]));
    if (text.checksum(nativeSha256, swap) !== base) return undefined;
    return answerDelta(before, after, old.affected);
  };

  const stream = async (
    request: FastifyRequest,
    reply: FastifyReply,
    kinds: readonly KeyKind[],
    allowQuery: boolean,
  ) => {
    const id = await authenticateSdk(ctx.keys, request, kinds, allowQuery);
    const refused = deps.hub.canAccept(id);
    if (refused !== undefined) {
      throw new AppError('resource_exhausted', refused, undefined, { 'retry-after': '5' });
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-request-id': request.id,
      'access-control-allow-origin': '*',
      [PROTECTED_HEADER]: String(id.environmentProtected),
    });
    // Ask EventSource to wait a little before reconnecting after a drop.
    res.write('retry: 2000\n\n');
    const state: { gone: boolean; unsubscribe?: () => void } = { gone: false };
    request.raw.on('close', () => {
      state.gone = true;
      state.unsubscribe?.();
    });
    try {
      state.unsubscribe = await deps.hub.subscribe(
        { kind: id.kind, keyId: id.keyId, environmentId: id.environmentId },
        res,
        lastEventId(request),
      );
      // The client may have left while we were writing the snapshot.
      if (state.gone) state.unsubscribe();
    } catch (err) {
      request.log.warn({ err }, 'could not start stream');
      res.end();
    }
  };

  return async (sdk: FastifyInstance): Promise<void> => {
    sdk.addHook('onRequest', async (_request, reply) => {
      cors(reply);
    });

    sdk.options('/*', async (_request, reply) =>
      reply
        .header('access-control-allow-methods', 'GET, POST, OPTIONS')
        .header(
          'access-control-allow-headers',
          'authorization, content-type, last-event-id, if-none-match',
        )
        .header('access-control-max-age', '86400')
        .status(204)
        .send(),
    );

    // Lets an SDK (or a person with curl) confirm which environment a key belongs to.
    sdk.get('/environment', async (request) => {
      const id = await authenticateSdk(ctx.keys, request, ['server', 'client']);
      return {
        project: id.projectKey,
        environment: id.environmentKey,
        keyKind: id.kind,
        protected: id.environmentProtected,
      };
    });

    /**
     * The current ruleset. With `?since=<version>` it answers with only the
     * flags and segments that changed after that version when it can (a
     * delta), and with the whole ruleset when it can't; `x-flagship-ruleset`
     * says which. Bodies come brotli or gzip compressed when the client
     * accepts it, built once per version.
     */
    sdk.get('/ruleset', async (request, reply) => {
      const id = await authenticateSdk(ctx.keys, request, ['server']);
      const { since } = parse(rulesetQuery, request.query ?? {}, 'query');
      const snapshot = await deps.cache.get(id.environmentId);
      const encoding = pickEncoding(request.headers['accept-encoding']);
      void reply
        .header('etag', `"${snapshot.tag}${ENCODING_SUFFIX[encoding]}"`)
        .header('cache-control', 'no-cache')
        .header('vary', 'accept-encoding')
        .header(PROTECTED_HEADER, String(id.environmentProtected));
      if (etagMatches(request.headers['if-none-match'], snapshot.tag)) {
        return reply.status(304).send();
      }
      const delta = since === undefined ? undefined : await deps.cache.deltaTo(snapshot, since);
      const body = delta ?? snapshot;
      void reply
        .header(RULESET_HEADER, delta === undefined ? 'full' : 'delta')
        .type('application/json; charset=utf-8');
      if (encoding === 'identity') return reply.send(body.json);
      return reply.header('content-encoding', encoding).send(body[encoding]);
    });

    /**
     * Evaluates every client-visible flag for the posted context. The answer
     * holds values, variant keys and reasons only: no rules, no segment
     * members, no rule ids. The context goes in the body, never a URL, so it
     * stays out of access logs and caches. `checksum` is SHA-256 of the
     * canonical JSON of `flags`, which the browser SDK verifies.
     *
     * With `?since=<version>&base=<checksum>` (the version and checksum of an
     * answer the caller holds for this context) it answers with only the
     * flags whose answer changed: `{ version, from, changed, removed,
     * checksum }`, where `checksum` is the whole new answer's. It does so
     * only when the old answer, rebuilt from the stored ruleset at `since`,
     * has exactly that checksum, and answers in full otherwise. Older
     * servers ignore the query and answer in full too.
     */
    sdk.post('/evaluate', { bodyLimit: 64 * 1024 }, async (request, reply) => {
      const id = await authenticateSdk(ctx.keys, request, ['client', 'server']);
      const { since, base } = parse(evaluateQuery, request.query ?? {}, 'query');
      const { context } = parse(evaluateBody, request.body, 'evaluation request');
      const snapshot = await deps.cache.get(id.environmentId);
      const include = id.kind === 'client' ? (flag: Flag) => flag.clientSide : () => true;
      const flags = evaluateAnswer(snapshot.ruleset, context, include);
      // Keeping each flag's text costs a little more than one pass over the
      // whole answer, and pays off only when the old answer's checksum is needed.
      const text = since === undefined ? undefined : new AnswerText(flags);
      const checksum = text?.checksum(nativeSha256) ?? evaluationChecksum(flags, nativeSha256);
      void reply
        .header('cache-control', 'no-store')
        .header(PROTECTED_HEADER, String(id.environmentProtected));
      if (text !== undefined && since !== undefined && base !== undefined) {
        const delta =
          base === checksum
            ? { changed: {}, removed: [] }
            : await changedSince(snapshot, since, base, flags, text, context, include);
        if (delta !== undefined) {
          deps.metrics.evaluationAnswers.inc({ kind: 'delta' });
          return {
            version: snapshot.version,
            from: since,
            protected: id.environmentProtected,
            changed: delta.changed,
            removed: delta.removed,
            checksum,
          };
        }
      }
      deps.metrics.evaluationAnswers.inc({ kind: 'full' });
      return { version: snapshot.version, protected: id.environmentProtected, flags, checksum };
    });

    // navigator.sendBeacon posts text/plain so the browser skips the CORS preflight.
    sdk.addContentTypeParser(
      'text/plain',
      { parseAs: 'string', bodyLimit: 256 * 1024 },
      (_req, body, done) => {
        try {
          done(null, JSON.parse(body as string));
        } catch {
          done(new AppError('invalid_argument', 'request body is not valid JSON'), undefined);
        }
      },
    );

    sdk.post('/events', { bodyLimit: 256 * 1024 }, async (request, reply) => {
      const id = await authenticateSdk(ctx.keys, request, ['client', 'server'], true);
      const body = parse(eventsBody, request.body, 'events');
      const events = body.events ?? [];
      const exposures = body.exposures ?? [];
      const conversions = body.conversions ?? [];
      // All or nothing: the SDK keeps a refused request and sends it again.
      const counts = deps.exposures.prepare(id.environmentId, events);
      const experiment = deps.experiments.prepare(id.environmentId, exposures, conversions);
      if (!counts.fits || !experiment.fits) {
        counts.reject();
        experiment.reject();
        throw new AppError('resource_exhausted', 'event queue is full, retry later', undefined, {
          'retry-after': '5',
        });
      }
      counts.commit();
      experiment.commit();
      return reply.status(202).send({
        accepted: events.length + exposures.length + conversions.length,
        dropped: counts.dropped + experiment.dropped,
      });
    });

    sdk.get('/stream', { config: { stream: true } }, (request, reply) =>
      stream(request, reply, ['server'], false),
    );

    sdk.get('/client-stream', { config: { stream: true } }, (request, reply) =>
      stream(request, reply, ['client'], true),
    );
  };
}
