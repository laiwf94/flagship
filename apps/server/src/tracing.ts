import { hostname } from 'node:os';
import {
  ASYNC_CONTEXT_FRAME_FLAG,
  activeSpan,
  asyncContextFrame,
  nowMs,
  parseTraceparent,
  SpanKind,
  SpanStatus,
  ThreadedOtlpExporter,
  Tracer,
  type Attributes,
  type Span,
} from '@flagship/telemetry';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AbortableOperationOptions,
  CompiledQuery,
  DatabaseConnection,
  QueryResult,
} from 'kysely';
import type { Logger } from 'pino';
import type { Config } from './config.js';
import type { Metrics } from './metrics.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** The request's server span; null when tracing is off or the route is not traced. */
    span: Span | null;
  }
}

/** The server's version, reported as service.version. */
export const SERVICE_VERSION = '0.1.0';

/**
 * The tracer the configuration asks for: exporting to FLAGSHIP_OTLP_ENDPOINT,
 * or off, in which case every instrumentation point is a cheap no-op.
 *
 * Tracing keeps the active span in AsyncLocalStorage. On Node 22 without
 * AsyncContextFrame that turns on async_hooks for the whole process, which
 * costs every promise and socket write something, so the server warns when
 * it starts that way (`contextFrame` defaults to how this process started).
 */
export function createTracer(
  config: Config,
  deps: { metrics: Metrics; logger: Logger; contextFrame?: boolean },
): Tracer {
  if (config.otlpEndpoint === undefined) return new Tracer();
  if (!(deps.contextFrame ?? asyncContextFrame())) {
    deps.logger.warn(
      `tracing is on without AsyncContextFrame: start node with ${ASYNC_CONTEXT_FRAME_FLAG} ` +
        '(the image does) so keeping trace context does not slow every request',
    );
  }
  let warned = 0;
  // Spans are encoded and sent on a thread of their own, off the event loop
  // that serves requests and fans changes out.
  const exporter = new ThreadedOtlpExporter({
    endpoint: config.otlpEndpoint,
    headers: config.otlpHeaders,
    resource: {
      'service.name': config.serviceName,
      'service.version': SERVICE_VERSION,
      'service.instance.id': `${hostname()}:${process.pid}`,
    },
    scope: { name: '@flagship/server', version: SERVICE_VERSION },
    onResult: (result, spans) => {
      deps.metrics.traceSpans.inc({ result }, spans);
    },
    onError: (err) => {
      // A collector that is down fails every batch; say so now and then, not each time.
      const at = Date.now();
      if (at - warned < 60_000) return;
      warned = at;
      deps.logger.warn({ err }, 'trace export failed');
    },
  });
  return new Tracer({ processor: exporter, sampleRatio: config.traceSampleRatio });
}

/** Probes and scrapes, which would fill traces with noise. */
const UNTRACED = /^\/(healthz|readyz|metrics)(?:[/?]|$)/;

function finish(span: Span, request: FastifyRequest, status: number): void {
  if (span.isEnded) return;
  const route = request.routeOptions.url;
  if (route !== undefined) {
    span.name = `${request.method} ${route}`;
    span.setAttribute('http.route', route);
  }
  span.setAttribute('http.response.status_code', status);
  if (status >= 500) span.setStatus(SpanStatus.ERROR);
  span.end();
}

/**
 * A server span for every request, joined to the caller's trace when it sends
 * a valid `traceparent`. The rest of the request (later hooks, the handler,
 * its queries) runs with the span active, so their spans become its children.
 *
 * The span ends when the response does, including streams that are hijacked
 * and run for hours, and requests the client abandons.
 */
export function traceRequests(server: FastifyInstance, tracer: Tracer): void {
  if (!tracer.enabled) return;
  server.decorateRequest('span', null);
  server.addHook('onRequest', (request, reply, done) => {
    const path = request.url.split('?')[0] ?? '';
    if (UNTRACED.test(path)) {
      done();
      return;
    }
    const span = tracer.startSpan(request.method, {
      kind: SpanKind.SERVER,
      parent: parseTraceparent(request.headers.traceparent, request.headers.tracestate) ?? null,
      attributes: {
        'http.request.method': request.method,
        // The path only: query strings can carry client keys.
        'url.path': path,
        'url.scheme': request.protocol,
        'flagship.request_id': request.id,
      },
    });
    request.span = span;
    reply.raw.once('close', () => {
      finish(span, request, reply.raw.statusCode);
    });
    tracer.run(span, done);
  });
  server.addHook('onError', async (request, reply: FastifyReply, err) => {
    if (reply.statusCode >= 500) request.span?.recordException(err);
  });
  server.addHook('onResponse', async (request, reply) => {
    if (request.span !== null) finish(request.span, request, reply.statusCode);
  });
}

const OPERATION = /^\s*([a-z]+)/i;
const TABLE = /\b(?:from|into|update|join)\s+"?([a-z_][a-z0-9_]*)"?/i;

/**
 * The span name and attributes for a statement: the same few hundred
 * statements run over and over, so each is named once and its attributes are
 * shared by every span recorded for it.
 */
interface QueryName {
  name: string;
  operation: string;
  table: string | undefined;
  attributes: Readonly<Attributes>;
}

/** Statements whose names are kept; past this the cache starts again, so it stays small. */
export const QUERY_NAME_CACHE_SIZE = 512;

export function queryName(text: string, cache?: Map<string, QueryName>): QueryName {
  const cached = cache?.get(text);
  if (cached !== undefined) return cached;
  const operation = (OPERATION.exec(text)?.[1] ?? 'query').toUpperCase();
  const table = TABLE.exec(text)?.[1];
  const attributes: Attributes = {
    'db.system.name': 'postgresql',
    'db.operation.name': operation,
  };
  if (table !== undefined) attributes['db.collection.name'] = table;
  // Parameterised: values travel separately and are never recorded.
  attributes['db.query.text'] = text;
  const named = {
    name: table === undefined ? operation : `${operation} ${table}`,
    operation,
    table,
    attributes: Object.freeze(attributes),
  };
  if (cache !== undefined) {
    if (cache.size >= QUERY_NAME_CACHE_SIZE) cache.clear();
    cache.set(text, named);
  }
  return named;
}

/** The part of a Kysely connection that runs statements. */
interface QueryConnection {
  executeQuery: DatabaseConnection['executeQuery'];
}

const INSTRUMENTED = Symbol('flagship.queryTracing');

/**
 * Kysely's `onCreateConnection` hook for the Postgres dialect: it wraps each
 * new connection's `executeQuery` once, so every statement run inside a
 * recorded span becomes a client span under it. Statements outside one, such
 * as background polls, are not recorded: they would be thousands of one-span
 * traces an hour.
 *
 * Wrapping the connection rather than using Kysely's `log` option keeps the
 * cost where it belongs. A log hook puts several awaits on every query of
 * every request, sampled or not; this adds one check of the active span to an
 * unsampled query and one `then` to a sampled one, and reads nothing else.
 */
export function queryTracer(tracer: Tracer): ((connection: QueryConnection) => void) | undefined {
  if (!tracer.enabled) return undefined;
  const names = new Map<string, QueryName>();
  return (connection) => {
    const target = connection as QueryConnection & { [INSTRUMENTED]?: true };
    if (target[INSTRUMENTED] === true) return;
    target[INSTRUMENTED] = true;
    const execute = connection.executeQuery;
    connection.executeQuery = <R>(
      compiled: CompiledQuery,
      options?: AbortableOperationOptions,
    ): Promise<QueryResult<R>> => {
      const run = () =>
        options === undefined
          ? execute.call<QueryConnection, [CompiledQuery], Promise<QueryResult<R>>>(
              connection,
              compiled,
            )
          : execute.call<
              QueryConnection,
              [CompiledQuery, AbortableOperationOptions],
              Promise<QueryResult<R>>
            >(connection, compiled, options);
      const parent = activeSpan();
      if (parent === undefined || !parent.recording) return run();
      const start = nowMs();
      const record = (error?: unknown) => {
        const { name, attributes } = queryName(compiled.sql, names);
        tracer.record(name, start, nowMs(), {
          kind: SpanKind.CLIENT,
          parent,
          attributes,
          ...(error === undefined ? {} : { error }),
        });
      };
      return run().then(
        (result) => {
          record();
          return result;
        },
        (err: unknown) => {
          record(err ?? new Error('query failed'));
          throw err;
        },
      );
    };
  };
}
