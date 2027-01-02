import { z } from 'zod';

const int = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const schema = z
  .object({
    FLAGSHIP_UPSTREAM_URL: z.url({ protocol: /^https?$/ }),
    FLAGSHIP_HOST: z.string().min(1).default('0.0.0.0'),
    FLAGSHIP_PORT: int(0, 65_535, 8090),
    FLAGSHIP_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
    FLAGSHIP_RELAY_SERVER_KEYS: z
      .string()
      .default('')
      .transform((s) =>
        s
          .split(',')
          .map((k) => k.trim())
          .filter((k) => k !== ''),
      )
      .pipe(z.array(z.string().regex(/^fss_[A-Za-z0-9_-]{43}$/, 'must be server keys (fss_...)'))),
    FLAGSHIP_RELAY_KEY_TTL_SECONDS: int(1, 3600, 30),
    FLAGSHIP_RELAY_NEGATIVE_KEY_TTL_SECONDS: int(1, 3600, 5),
    FLAGSHIP_RELAY_MAX_KEYS: int(1, 10_000_000, 100_000),
    FLAGSHIP_RELAY_HISTORY: int(1, 1_000_000, 1000),
    FLAGSHIP_RELAY_IDLE_ENVIRONMENT_SECONDS: int(1, 86_400, 300),
    FLAGSHIP_RELAY_UPSTREAM_TIMEOUT_SECONDS: int(1, 300, 10),
    FLAGSHIP_MAX_STREAMS: int(1, 10_000_000, 100_000),
    FLAGSHIP_MAX_STREAMS_PER_KEY: int(1, 10_000_000, 10_000),
    FLAGSHIP_HEARTBEAT_SECONDS: int(1, 300, 15),
    FLAGSHIP_RELAY_BUNDLE: z.string().min(1).optional(),
    FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/, 'must be an Ed25519 public key (32 bytes in base64url)')
      .optional(),
    FLAGSHIP_RELAY_EVENT_BUFFER_DIR: z.string().min(1).optional(),
    FLAGSHIP_RELAY_EVENT_BUFFER_MAX_MB: int(1, 1_000_000, 64),
    FLAGSHIP_RELAY_EVENT_BUFFER_MAX_AGE_HOURS: int(1, 720, 24),
    FLAGSHIP_RELAY_HEARTBEAT_INSTANCES: int(1, 10_000_000, 100_000),
    FLAGSHIP_RELAY_SEGMENT_FILE_CACHE_MB: int(0, 1_000_000, 64),
  })
  .refine(
    (c) =>
      c.FLAGSHIP_RELAY_BUNDLE === undefined || c.FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY !== undefined,
    {
      path: ['FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY'],
      message:
        'is required with FLAGSHIP_RELAY_BUNDLE: a bundle is only used once its signature checks out',
    },
  );

export interface RelayConfig {
  /** The flagship server (or another relay) to subscribe to. */
  upstream: string;
  host: string;
  port: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  /** Server keys whose environments are subscribed at start and kept warm. */
  serverKeys: string[];
  keyTtlMs: number;
  negativeKeyTtlMs: number;
  maxKeys: number;
  /** Changes kept per environment for resuming streams and answering ?since=. */
  historyLimit: number;
  /** An environment nothing has used for this long is unsubscribed. */
  idleEnvironmentMs: number;
  /** Timeout for one upstream request, and for the first ruleset of an environment. */
  upstreamTimeoutMs: number;
  /** Reconnect an upstream stream that is silent this long. */
  upstreamIdleMs: number;
  reconnectMs: { initial: number; max: number };
  maxStreams: number;
  maxStreamsPerKey: number;
  heartbeatMs: number;
  /** A signed offline bundle to start from, and the public key it must be signed with. */
  bundle?: { file: string; publicKey: string };
  /** Where events wait while the upstream is down; without it they are refused with 503. */
  eventBuffer?: { dir: string; maxBytes: number; maxAgeMs: number };
  /** How often buffered events are offered to the upstream again. */
  eventRetryMs: number;
  /**
   * SDK heartbeats, collected and sent upstream once per key per interval:
   * the most instances held, how soon a key not sent lately goes out, and
   * the interval kept until the upstream names its own.
   */
  sdkHeartbeats: { limit: number; firstDelayMs: number; intervalSeconds: number };
  /**
   * Bytes of large segment membership files kept for SDKs, which also fetches
   * the files each followed ruleset names ahead of them; 0 passes requests through.
   */
  segmentFileCacheBytes: number;
}

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`invalid relay configuration:\n  ${lines.join('\n  ')}`);
  }
  const c = parsed.data;
  return {
    upstream: c.FLAGSHIP_UPSTREAM_URL.replace(/\/+$/, ''),
    host: c.FLAGSHIP_HOST,
    port: c.FLAGSHIP_PORT,
    logLevel: c.FLAGSHIP_LOG_LEVEL,
    serverKeys: c.FLAGSHIP_RELAY_SERVER_KEYS,
    keyTtlMs: c.FLAGSHIP_RELAY_KEY_TTL_SECONDS * 1000,
    negativeKeyTtlMs: c.FLAGSHIP_RELAY_NEGATIVE_KEY_TTL_SECONDS * 1000,
    maxKeys: c.FLAGSHIP_RELAY_MAX_KEYS,
    historyLimit: c.FLAGSHIP_RELAY_HISTORY,
    idleEnvironmentMs: c.FLAGSHIP_RELAY_IDLE_ENVIRONMENT_SECONDS * 1000,
    upstreamTimeoutMs: c.FLAGSHIP_RELAY_UPSTREAM_TIMEOUT_SECONDS * 1000,
    // The server pings every 15 s by default; four missed pings mean the connection is gone.
    upstreamIdleMs: 60_000,
    reconnectMs: { initial: 1000, max: 30_000 },
    maxStreams: c.FLAGSHIP_MAX_STREAMS,
    maxStreamsPerKey: c.FLAGSHIP_MAX_STREAMS_PER_KEY,
    heartbeatMs: c.FLAGSHIP_HEARTBEAT_SECONDS * 1000,
    ...(c.FLAGSHIP_RELAY_BUNDLE !== undefined && c.FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY !== undefined
      ? { bundle: { file: c.FLAGSHIP_RELAY_BUNDLE, publicKey: c.FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY } }
      : {}),
    ...(c.FLAGSHIP_RELAY_EVENT_BUFFER_DIR !== undefined
      ? {
          eventBuffer: {
            dir: c.FLAGSHIP_RELAY_EVENT_BUFFER_DIR,
            maxBytes: c.FLAGSHIP_RELAY_EVENT_BUFFER_MAX_MB * 1024 * 1024,
            maxAgeMs: c.FLAGSHIP_RELAY_EVENT_BUFFER_MAX_AGE_HOURS * 3_600_000,
          },
        }
      : {}),
    eventRetryMs: 5000,
    // The server's default; replaced by what the upstream answers to the first batch.
    sdkHeartbeats: {
      limit: c.FLAGSHIP_RELAY_HEARTBEAT_INSTANCES,
      firstDelayMs: 1000,
      intervalSeconds: 60,
    },
    segmentFileCacheBytes: c.FLAGSHIP_RELAY_SEGMENT_FILE_CACHE_MB * 1024 * 1024,
  };
}
