import { resolve } from 'node:path';
import { z } from 'zod';
import type { Role } from './db/schema.js';
import { parseAllowEntry } from './egress.js';
import { parseSecretKey, SecretKeyError } from './secretbox.js';
import {
  AuditKeyError,
  parseAuditSigningKey,
  type AuditSigningKey,
} from './services/auditChain.js';
import {
  DEFAULT_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  type RetentionKind,
} from './services/retention.js';

const ROLES = ['viewer', 'editor', 'admin'] as const;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** OIDC endpoints must be HTTPS, except on loopback or when plain HTTP is allowed explicitly. */
export function oidcUrlAllowed(url: string, allowHttp: boolean): boolean {
  const u = new URL(url);
  return u.protocol === 'https:' || allowHttp || LOOPBACK_HOSTS.has(u.hostname);
}

export const OIDC_CALLBACK_PATH = '/auth/oidc/callback';

const flag = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const int = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** 0 keeps rows forever; otherwise at least a month, so no row that can still change a result goes. */
const retentionDays = (fallback: number) =>
  z.coerce
    .number()
    .int()
    .max(36_500)
    .refine((v) => v === 0 || v >= MIN_RETENTION_DAYS, {
      message: `must be 0 (keep forever) or at least ${MIN_RETENTION_DAYS}`,
    })
    .default(fallback);

const schema = z
  .object({
    FLAGSHIP_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
    FLAGSHIP_DB_POOL_SIZE: int(2, 200, 20),
    FLAGSHIP_HOST: z.string().min(1).default('0.0.0.0'),
    FLAGSHIP_PORT: int(0, 65_535, 8080),
    FLAGSHIP_LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
      .default('info'),
    FLAGSHIP_TRUST_PROXY: flag.default(false),
    FLAGSHIP_COOKIE_SECURE: z.enum(['auto', 'true', 'false']).default('auto'),
    FLAGSHIP_ALLOWED_ORIGINS: z
      .string()
      .optional()
      .transform((v) => (v === undefined || v === '' ? [] : v.split(',').map((s) => s.trim())))
      .pipe(z.array(z.url())),
    FLAGSHIP_ADMIN_EMAIL: z.email().optional(),
    FLAGSHIP_ADMIN_PASSWORD: z.string().min(12, 'must be at least 12 characters').optional(),
    FLAGSHIP_METRICS_TOKEN: z.string().min(16, 'must be at least 16 characters').optional(),
    FLAGSHIP_SESSION_IDLE_MINUTES: int(5, 10_080, 720),
    FLAGSHIP_SESSION_MAX_HOURS: int(1, 2160, 168),
    FLAGSHIP_MAX_STREAMS: int(1, 1_000_000, 20_000),
    FLAGSHIP_MAX_STREAMS_PER_KEY: int(1, 1_000_000, 1000),
    FLAGSHIP_HEARTBEAT_SECONDS: int(1, 300, 15),
    FLAGSHIP_SDK_HEARTBEAT_SECONDS: int(10, 3600, 60),
    FLAGSHIP_SCHEDULER_INTERVAL_MS: int(100, 3_600_000, 5000),
    FLAGSHIP_EVENTS_FLUSH_MS: int(50, 60_000, 2000),
    FLAGSHIP_EVENTS_QUEUE_LIMIT: int(1, 10_000_000, 50_000),
    FLAGSHIP_ROLLUP_INTERVAL_MS: int(1000, 3_600_000, 60_000),
    FLAGSHIP_CHANGE_RETENTION: int(10, 1_000_000, 1000),
    FLAGSHIP_IMPORT_MAX_MB: int(1, 1024, 32),
    FLAGSHIP_SEGMENT_UPLOAD_MAX_MB: int(1, 1024, 256),
    FLAGSHIP_SNAPSHOT_DIR: z.string().min(1).optional(),
    FLAGSHIP_SNAPSHOT_KEEP: int(1, 1000, 8),
    FLAGSHIP_ADMIN_UI_DIR: z.string().min(1).optional(),
    FLAGSHIP_SECRET_KEY: z
      .string()
      .optional()
      .transform((v, ctx) => {
        if (v === undefined || v === '') return undefined;
        try {
          return parseSecretKey(v);
        } catch (err) {
          if (!(err instanceof SecretKeyError)) throw err;
          ctx.addIssue({ code: 'custom', message: err.message });
          return z.NEVER;
        }
      }),
    FLAGSHIP_AUDIT_SIGNING_KEY: z
      .string()
      .optional()
      .transform((v, ctx) => {
        if (v === undefined || v === '') return undefined;
        try {
          return parseAuditSigningKey(v);
        } catch (err) {
          if (!(err instanceof AuditKeyError)) throw err;
          ctx.addIssue({ code: 'custom', message: err.message });
          return z.NEVER;
        }
      }),
    FLAGSHIP_WEBHOOK_TIMEOUT_MS: int(1000, 30_000, 10_000),
    FLAGSHIP_WEBHOOK_CONCURRENCY: int(1, 100, 8),
    FLAGSHIP_WEBHOOK_POLL_MS: int(100, 60_000, 1000),
    FLAGSHIP_WEBHOOK_RETENTION_DAYS: int(1, 365, 30),
    FLAGSHIP_RETENTION_EXPOSURE_DAYS: retentionDays(DEFAULT_RETENTION_DAYS.exposures),
    FLAGSHIP_RETENTION_EVENT_DAYS: retentionDays(DEFAULT_RETENTION_DAYS.events),
    FLAGSHIP_RETENTION_AUDIT_DAYS: retentionDays(DEFAULT_RETENTION_DAYS.audit),
    FLAGSHIP_OTLP_ENDPOINT: z
      .url()
      .regex(/^https?:\/\//, 'must be an http:// or https:// URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    FLAGSHIP_OTLP_HEADERS: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const headers: Record<string, string> = {};
        for (const pair of (v ?? '').split(',')) {
          if (pair.trim() === '') continue;
          const at = pair.indexOf('=');
          const name = at < 0 ? '' : pair.slice(0, at).trim().toLowerCase();
          if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) {
            ctx.addIssue({ code: 'custom', message: `"${pair.trim()}" is not name=value` });
            continue;
          }
          headers[name] = pair.slice(at + 1).trim();
        }
        return headers;
      }),
    FLAGSHIP_TRACE_SAMPLE_RATIO: z.coerce.number().min(0).max(1).default(1),
    FLAGSHIP_SERVICE_NAME: z.string().min(1).max(128).default('flagship'),
    FLAGSHIP_WEBHOOK_ALLOWED_TARGETS: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const list = (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '');
        for (const entry of list) {
          if (parseAllowEntry(entry) === null) {
            ctx.addIssue({
              code: 'custom',
              message: `"${entry}" is not an IP address, a CIDR range or a host name`,
            });
          }
        }
        return list;
      }),
    FLAGSHIP_OIDC_ISSUER: z
      .url()
      .regex(/^https?:\/\//, 'must be an http:// or https:// URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    FLAGSHIP_OIDC_CLIENT_ID: z
      .string()
      .max(255)
      .optional()
      .transform((v) => (v === '' ? undefined : v)),
    FLAGSHIP_OIDC_CLIENT_SECRET: z
      .string()
      .max(1024)
      .optional()
      .transform((v) => (v === '' ? undefined : v)),
    FLAGSHIP_OIDC_REDIRECT_URL: z
      .url()
      .regex(/^https?:\/\//, 'must be an http:// or https:// URL')
      .refine((v) => new URL(v).pathname === OIDC_CALLBACK_PATH && new URL(v).search === '', {
        message: `must end in ${OIDC_CALLBACK_PATH}, with no query`,
      })
      .optional()
      .or(z.literal('').transform(() => undefined)),
    FLAGSHIP_OIDC_SCOPES: z
      .string()
      .default('openid email profile')
      .transform((v) => v.split(/[\s,]+/).filter((s) => s !== ''))
      .refine((v) => v.includes('openid'), { message: 'must include openid' })
      .refine((v) => v.every((s) => /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(s)), {
        message: 'scopes are printable ASCII without quotes or backslashes',
      }),
    FLAGSHIP_OIDC_GROUPS_CLAIM: z.string().min(1).max(255).default('groups'),
    FLAGSHIP_OIDC_ROLE_MAP: z
      .string()
      .optional()
      .transform((v, ctx) => {
        if (v === undefined || v.trim() === '') return {};
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          ctx.addIssue({ code: 'custom', message: 'must be a JSON object of group to role' });
          return z.NEVER;
        }
        const map = z.record(z.string().min(1), z.enum(ROLES)).safeParse(parsed);
        if (!map.success) {
          ctx.addIssue({
            code: 'custom',
            message: 'must be a JSON object of group to viewer, editor or admin',
          });
          return z.NEVER;
        }
        return map.data;
      }),
    FLAGSHIP_OIDC_DEFAULT_ROLE: z.enum([...ROLES, 'none']).default('none'),
    FLAGSHIP_OIDC_NAME: z.string().min(1).max(64).default('Single sign-on'),
    FLAGSHIP_OIDC_ALLOW_HTTP: flag.default(false),
  })
  .refine(
    (c) =>
      [c.FLAGSHIP_OIDC_ISSUER, c.FLAGSHIP_OIDC_CLIENT_ID, c.FLAGSHIP_OIDC_REDIRECT_URL].every(
        (v) => v === undefined,
      ) ||
      [c.FLAGSHIP_OIDC_ISSUER, c.FLAGSHIP_OIDC_CLIENT_ID, c.FLAGSHIP_OIDC_REDIRECT_URL].every(
        (v) => v !== undefined,
      ),
    {
      message:
        'set FLAGSHIP_OIDC_ISSUER, FLAGSHIP_OIDC_CLIENT_ID and FLAGSHIP_OIDC_REDIRECT_URL together, or none',
      path: ['FLAGSHIP_OIDC_ISSUER'],
    },
  )
  .refine(
    (c) =>
      c.FLAGSHIP_OIDC_ISSUER === undefined ||
      oidcUrlAllowed(c.FLAGSHIP_OIDC_ISSUER, c.FLAGSHIP_OIDC_ALLOW_HTTP),
    {
      message: 'must be https:// unless on loopback or FLAGSHIP_OIDC_ALLOW_HTTP=true',
      path: ['FLAGSHIP_OIDC_ISSUER'],
    },
  )
  .refine(
    (c) =>
      c.FLAGSHIP_OIDC_ISSUER === undefined ||
      Object.keys(c.FLAGSHIP_OIDC_ROLE_MAP).length > 0 ||
      c.FLAGSHIP_OIDC_DEFAULT_ROLE !== 'none',
    {
      message: 'map at least one group to a role, or set FLAGSHIP_OIDC_DEFAULT_ROLE',
      path: ['FLAGSHIP_OIDC_ROLE_MAP'],
    },
  )
  .refine(
    (c) => (c.FLAGSHIP_ADMIN_EMAIL === undefined) === (c.FLAGSHIP_ADMIN_PASSWORD === undefined),
    {
      message: 'set both FLAGSHIP_ADMIN_EMAIL and FLAGSHIP_ADMIN_PASSWORD, or neither',
      path: ['FLAGSHIP_ADMIN_EMAIL'],
    },
  );

export interface OidcConfig {
  /** Exactly as the provider's discovery document states it. */
  issuer: string;
  clientId: string;
  /** Sent with client_secret_basic; without one the client is public and relies on PKCE alone. */
  clientSecret: string | undefined;
  /** Registered at the provider; its path is OIDC_CALLBACK_PATH. */
  redirectUrl: string;
  scopes: string[];
  /** ID token claim holding the user's groups; a dotted path reaches into objects. */
  groupsClaim: string;
  /** Group to role; a user gets the highest role of their groups. */
  roleMap: Record<string, Role>;
  /** Role for users in no mapped group; null refuses them. */
  defaultRole: Role | null;
  /** Shown on the sign-in button. */
  name: string;
  /** Lets discovered endpoints use plain HTTP off loopback, for test stacks. */
  allowHttp: boolean;
}

export interface Config {
  databaseUrl: string;
  dbPoolSize: number;
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  trustProxy: boolean;
  cookieSecure: 'auto' | 'true' | 'false';
  allowedOrigins: string[];
  bootstrapAdmin: { email: string; password: string } | undefined;
  metricsToken: string | undefined;
  sessionIdleMinutes: number;
  sessionMaxHours: number;
  maxStreams: number;
  maxStreamsPerKey: number;
  heartbeatSeconds: number;
  /**
   * How often SDKs are asked to report themselves. An instance not heard
   * from in three intervals is shown as stale.
   */
  sdkHeartbeatSeconds: number;
  schedulerIntervalMs: number;
  eventsFlushMs: number;
  eventsQueueLimit: number;
  /** How often experiment results are rolled up from new events. */
  rollupIntervalMs: number;
  changeRetention: number;
  /** Largest project import accepted, in bytes. */
  importMaxBytes: number;
  /** Largest upload of keys for a large segment, in bytes. */
  segmentUploadMaxBytes: number;
  /** Keeps snapshots as files in this directory instead of in Postgres. */
  snapshotDir: string | undefined;
  /** Snapshot versions kept per environment, counting back from the newest. */
  snapshotKeep: number;
  adminUiDir: string | undefined;
  /** Encrypts secrets at rest, such as webhook signing secrets; webhooks need it. */
  secretKey: Buffer | undefined;
  /** Signs a daily checkpoint of the audit chain; no checkpoints without one. */
  auditSigningKey: AuditSigningKey | undefined;
  /** Deadline for one webhook delivery attempt: connect, send and read the response. */
  webhookTimeoutMs: number;
  /** Webhook deliveries in flight at once on each instance. */
  webhookConcurrency: number;
  /** Fallback poll for due webhook deliveries; new ones wake the worker at once. */
  webhookPollMs: number;
  /** How long finished webhook deliveries are kept. */
  webhookRetentionDays: number;
  /**
   * Days exposure counts, conversion events and audit entries are kept for
   * at least, dropped a month at a time; 0 keeps them forever.
   */
  retentionDays: Record<RetentionKind, number>;
  /**
   * Private, loopback or link-local webhook receivers let through anyway:
   * addresses, CIDR ranges or exact host names.
   */
  webhookAllowedTargets: string[];
  /** OpenTelemetry collector to send traces to over OTLP/HTTP; tracing is off without one. */
  otlpEndpoint: string | undefined;
  /** Headers for the collector, such as its authorization. */
  otlpHeaders: Record<string, string>;
  /** Share of new traces recorded; traces joined from a caller follow its sampled flag. */
  traceSampleRatio: number;
  /** service.name on exported traces. */
  serviceName: string;
  /** OpenID Connect single sign-on; off when undefined. */
  oidc: OidcConfig | undefined;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n  ${problems.join('\n  ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const c = parsed.data;
  return {
    databaseUrl: c.FLAGSHIP_DATABASE_URL,
    dbPoolSize: c.FLAGSHIP_DB_POOL_SIZE,
    host: c.FLAGSHIP_HOST,
    port: c.FLAGSHIP_PORT,
    logLevel: c.FLAGSHIP_LOG_LEVEL,
    trustProxy: c.FLAGSHIP_TRUST_PROXY,
    cookieSecure: c.FLAGSHIP_COOKIE_SECURE,
    allowedOrigins: c.FLAGSHIP_ALLOWED_ORIGINS.map((o) => new URL(o).origin),
    bootstrapAdmin:
      c.FLAGSHIP_ADMIN_EMAIL !== undefined && c.FLAGSHIP_ADMIN_PASSWORD !== undefined
        ? { email: c.FLAGSHIP_ADMIN_EMAIL.toLowerCase(), password: c.FLAGSHIP_ADMIN_PASSWORD }
        : undefined,
    metricsToken: c.FLAGSHIP_METRICS_TOKEN,
    sessionIdleMinutes: c.FLAGSHIP_SESSION_IDLE_MINUTES,
    sessionMaxHours: c.FLAGSHIP_SESSION_MAX_HOURS,
    maxStreams: c.FLAGSHIP_MAX_STREAMS,
    maxStreamsPerKey: c.FLAGSHIP_MAX_STREAMS_PER_KEY,
    heartbeatSeconds: c.FLAGSHIP_HEARTBEAT_SECONDS,
    sdkHeartbeatSeconds: c.FLAGSHIP_SDK_HEARTBEAT_SECONDS,
    schedulerIntervalMs: c.FLAGSHIP_SCHEDULER_INTERVAL_MS,
    eventsFlushMs: c.FLAGSHIP_EVENTS_FLUSH_MS,
    eventsQueueLimit: c.FLAGSHIP_EVENTS_QUEUE_LIMIT,
    rollupIntervalMs: c.FLAGSHIP_ROLLUP_INTERVAL_MS,
    changeRetention: c.FLAGSHIP_CHANGE_RETENTION,
    importMaxBytes: c.FLAGSHIP_IMPORT_MAX_MB * 1024 * 1024,
    segmentUploadMaxBytes: c.FLAGSHIP_SEGMENT_UPLOAD_MAX_MB * 1024 * 1024,
    snapshotDir:
      c.FLAGSHIP_SNAPSHOT_DIR === undefined ? undefined : resolve(c.FLAGSHIP_SNAPSHOT_DIR),
    snapshotKeep: c.FLAGSHIP_SNAPSHOT_KEEP,
    adminUiDir:
      c.FLAGSHIP_ADMIN_UI_DIR === undefined ? undefined : resolve(c.FLAGSHIP_ADMIN_UI_DIR),
    secretKey: c.FLAGSHIP_SECRET_KEY,
    auditSigningKey: c.FLAGSHIP_AUDIT_SIGNING_KEY,
    webhookTimeoutMs: c.FLAGSHIP_WEBHOOK_TIMEOUT_MS,
    webhookConcurrency: c.FLAGSHIP_WEBHOOK_CONCURRENCY,
    webhookPollMs: c.FLAGSHIP_WEBHOOK_POLL_MS,
    webhookRetentionDays: c.FLAGSHIP_WEBHOOK_RETENTION_DAYS,
    retentionDays: {
      exposures: c.FLAGSHIP_RETENTION_EXPOSURE_DAYS,
      events: c.FLAGSHIP_RETENTION_EVENT_DAYS,
      audit: c.FLAGSHIP_RETENTION_AUDIT_DAYS,
    },
    webhookAllowedTargets: c.FLAGSHIP_WEBHOOK_ALLOWED_TARGETS,
    otlpEndpoint: c.FLAGSHIP_OTLP_ENDPOINT,
    otlpHeaders: c.FLAGSHIP_OTLP_HEADERS,
    traceSampleRatio: c.FLAGSHIP_TRACE_SAMPLE_RATIO,
    serviceName: c.FLAGSHIP_SERVICE_NAME,
    oidc:
      c.FLAGSHIP_OIDC_ISSUER !== undefined &&
      c.FLAGSHIP_OIDC_CLIENT_ID !== undefined &&
      c.FLAGSHIP_OIDC_REDIRECT_URL !== undefined
        ? {
            issuer: c.FLAGSHIP_OIDC_ISSUER,
            clientId: c.FLAGSHIP_OIDC_CLIENT_ID,
            clientSecret: c.FLAGSHIP_OIDC_CLIENT_SECRET,
            redirectUrl: c.FLAGSHIP_OIDC_REDIRECT_URL,
            scopes: c.FLAGSHIP_OIDC_SCOPES,
            groupsClaim: c.FLAGSHIP_OIDC_GROUPS_CLAIM,
            roleMap: c.FLAGSHIP_OIDC_ROLE_MAP,
            defaultRole:
              c.FLAGSHIP_OIDC_DEFAULT_ROLE === 'none' ? null : c.FLAGSHIP_OIDC_DEFAULT_ROLE,
            name: c.FLAGSHIP_OIDC_NAME,
            allowHttp: c.FLAGSHIP_OIDC_ALLOW_HTTP,
          }
        : undefined,
  };
}
