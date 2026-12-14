import { hostname } from 'node:os';
import {
  nowMs,
  OtlpHttpExporter,
  parseTraceparent,
  SpanKind,
  SpanStatus,
  Tracer,
  type Span,
} from '@flagship/telemetry';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LogEvent } from 'kysely';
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
 */
export function createTracer(config: Config, deps: { metrics: Metrics; logger: Logger }): Tracer {
  if (config.otlpEndpoint === undefined) return new Tracer();
  let warned = 0;
  const exporter = new OtlpHttpExporter({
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
 * A Kysely log hook that records each query as a client span under the active
 * span. Queries outside a traced request, such as background polls, are not
 * recorded: they would be thousands of one-span traces an hour.
 *
 * Kysely calls the hook in the caller's async context once the query settles,
 * with its duration, so the span is recorded after the fact.
 */
export function queryTracer(tracer: Tracer): ((event: LogEvent) => void) | undefined {
  if (!tracer.enabled) return undefined;
  return (event) => {
    const end = nowMs();
    const text = event.query.sql;
    const operation = (OPERATION.exec(text)?.[1] ?? 'query').toUpperCase();
    const table = TABLE.exec(text)?.[1];
    tracer.record(
      table === undefined ? operation : `${operation} ${table}`,
      end - event.queryDurationMillis,
      end,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'db.system.name': 'postgresql',
          'db.operation.name': operation,
          ...(table === undefined ? {} : { 'db.collection.name': table }),
          // Parameterised: values travel separately and are never recorded.
          'db.query.text': text,
        },
        ...(event.level === 'error' ? { error: event.error } : {}),
      },
    );
  };
}
