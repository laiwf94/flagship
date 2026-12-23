import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase, migrate } from './db/database.js';
import { createLogger } from './log.js';
import { createMetrics } from './metrics.js';
import { createTracer } from './tracing.js';

/**
 * flagship server.
 *
 * Configuration comes from environment variables:
 *
 *   FLAGSHIP_DATABASE_URL          postgres://user:pass@host/db (required)
 *   FLAGSHIP_DB_POOL_SIZE          connection pool size (20)
 *   FLAGSHIP_HOST, FLAGSHIP_PORT   listen address (0.0.0.0, 8080)
 *   FLAGSHIP_LOG_LEVEL             fatal|error|warn|info|debug|trace (info)
 *   FLAGSHIP_TRUST_PROXY           trust X-Forwarded-* from a proxy in front (false)
 *   FLAGSHIP_COOKIE_SECURE         auto|true|false; auto marks the session cookie Secure on HTTPS requests (auto)
 *   FLAGSHIP_ALLOWED_ORIGINS       extra origins allowed to call the admin API, comma separated
 *   FLAGSHIP_ADMIN_EMAIL           first admin, created only when there are no users yet
 *   FLAGSHIP_ADMIN_PASSWORD        password for that admin, at least 12 characters
 *   FLAGSHIP_METRICS_TOKEN         bearer token for /metrics; without it /metrics answers loopback only
 *   FLAGSHIP_SESSION_IDLE_MINUTES  sign out after this much inactivity (720)
 *   FLAGSHIP_SESSION_MAX_HOURS     sign out after this long regardless (168)
 *   FLAGSHIP_MAX_STREAMS           open SSE connections per server (20000)
 *   FLAGSHIP_MAX_STREAMS_PER_KEY   open SSE connections per server key (1000)
 *   FLAGSHIP_HEARTBEAT_SECONDS     SSE heartbeat interval (15)
 *   FLAGSHIP_SCHEDULER_INTERVAL_MS how often due scheduled changes are applied (5000)
 *   FLAGSHIP_EVENTS_FLUSH_MS       how often exposure counts and experiment events are written (2000)
 *   FLAGSHIP_EVENTS_QUEUE_LIMIT    distinct exposure rows held before answering 429, and the same
 *                                  bound again for first exposures plus conversions (50000)
 *   FLAGSHIP_ROLLUP_INTERVAL_MS    how often experiment results are rolled up from new events (60000)
 *   FLAGSHIP_CHANGE_RETENTION      ruleset changes kept per environment for stream resume (1000)
 *   FLAGSHIP_IMPORT_MAX_MB         largest project import accepted, in MiB (32)
 *   FLAGSHIP_SNAPSHOT_DIR          keep built ruleset snapshots as files here instead of in Postgres
 *   FLAGSHIP_SNAPSHOT_KEEP         snapshot versions kept per environment, newest first (8)
 *   FLAGSHIP_ADMIN_UI_DIR          directory of the built admin UI to serve at /
 *   FLAGSHIP_SECRET_KEY            32 random bytes, base64; encrypts webhook secrets at rest (webhooks need it)
 *   FLAGSHIP_WEBHOOK_TIMEOUT_MS    deadline for one webhook attempt, connect to last byte (10000)
 *   FLAGSHIP_WEBHOOK_CONCURRENCY   webhook attempts in flight per instance (8)
 *   FLAGSHIP_WEBHOOK_POLL_MS       fallback poll for due webhook retries (1000)
 *   FLAGSHIP_WEBHOOK_RETENTION_DAYS finished webhook deliveries kept for (30)
 *   FLAGSHIP_WEBHOOK_ALLOWED_TARGETS private receivers allowed anyway: IPs, CIDRs or host names
 *   FLAGSHIP_RETENTION_EXPOSURE_DAYS hourly exposure counts kept for at least, 0 forever (400)
 *   FLAGSHIP_RETENTION_EVENT_DAYS  conversion events kept for at least, 0 forever (400)
 *   FLAGSHIP_RETENTION_AUDIT_DAYS  audit log entries kept for at least, 0 forever (730)
 *   FLAGSHIP_OTLP_ENDPOINT         OpenTelemetry collector base URL for traces over OTLP/HTTP JSON (off)
 *   FLAGSHIP_OTLP_HEADERS          headers for the collector, name=value, comma separated
 *   FLAGSHIP_TRACE_SAMPLE_RATIO    share of new traces recorded, 0 to 1 (1)
 *   FLAGSHIP_SERVICE_NAME          service.name on exported traces (flagship)
 *   FLAGSHIP_OIDC_ISSUER           OpenID provider for single sign-on, as its discovery document names it (off)
 *   FLAGSHIP_OIDC_CLIENT_ID        client id registered at the provider
 *   FLAGSHIP_OIDC_CLIENT_SECRET    client secret; without one the client is public and relies on PKCE
 *   FLAGSHIP_OIDC_REDIRECT_URL     https://<host>/auth/oidc/callback, as registered at the provider
 *   FLAGSHIP_OIDC_SCOPES           scopes asked for (openid email profile)
 *   FLAGSHIP_OIDC_GROUPS_CLAIM     ID token claim with the user's groups; dots reach into objects (groups)
 *   FLAGSHIP_OIDC_ROLE_MAP         JSON object of group to viewer, editor or admin
 *   FLAGSHIP_OIDC_DEFAULT_ROLE     role for users in no mapped group, or none to refuse them (none)
 *   FLAGSHIP_OIDC_NAME             name of the provider on the sign-in page and in the audit log (Single sign-on)
 *   FLAGSHIP_OIDC_ALLOW_HTTP       allow plain HTTP provider endpoints off loopback, for test stacks (false)
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  const metrics = createMetrics();
  const tracer = createTracer(config, { metrics, logger });
  const { db } = createDatabase({
    tracer,
    url: config.databaseUrl,
    maxConnections: config.dbPoolSize,
    onConnectionError: (err) => {
      logger.warn({ err }, 'database connection lost');
    },
  });
  await migrate(db);
  const app = await buildApp({ config, db, logger, metrics, tracer });
  await app.server.listen({ host: config.host, port: config.port });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    const force = setTimeout(() => {
      logger.error('shutdown took longer than 10s, exiting');
      process.exit(1);
    }, 10_000);
    force.unref();
    app
      .close()
      .then(() => db.destroy())
      .then(() => tracer.shutdown())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'error during shutdown');
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => {
    stop('SIGTERM');
  });
  process.on('SIGINT', () => {
    stop('SIGINT');
  });
}

main().catch((err: unknown) => {
  process.stderr.write(
    `fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
