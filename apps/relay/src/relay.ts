import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  contextSchema,
  evaluateAnswer,
  evaluationChecksum,
  type Flag,
  type Segment,
} from '@flagship/core';
import {
  ENCODING_SUFFIX,
  Hub,
  PROTECTED_HEADER,
  RULESET_HEADER,
  STREAM_PREAMBLE,
  compressJson,
  etagMatches,
  parseLastEventId,
  pickEncoding,
  streamHeaders,
  type CompressedBodies,
  type KeyKind,
} from '@flagship/streaming';
import { z } from 'zod';
import type { RelayConfig } from './config.js';
import { EnvironmentFeed } from './feed.js';
import { KeyCache, keyId, upstreamLookup, UpstreamError, type KeyInfo } from './keys.js';
import type { Logger } from './log.js';

const sha256 = (text: string): Uint8Array => createHash('sha256').update(text, 'utf8').digest();

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const unavailable = (message: string) =>
  new HttpError(503, 'unavailable', message, { 'retry-after': '5' });

const evaluateBody = z.strictObject({ context: contextSchema });

interface Bodies {
  version: number;
  bodies: Promise<CompressedBodies>;
}

interface Tracked {
  feed: EnvironmentFeed;
  /** Kept subscribed even when idle: its key was configured. */
  pinned: boolean;
  lastUsed: number;
  bodies?: Bodies;
}

export interface Relay {
  server: http.Server;
  hub: Hub;
  keys: KeyCache;
  /** Upstream subscriptions by environment (`<project>/<environment>`). */
  feeds: ReadonlyMap<string, { feed: EnvironmentFeed; pinned: boolean }>;
  /** Where the relay listens, once it does. */
  url: string;
  /** Checks keys with open streams and drops idle environments now, as the timers do. */
  sweep: () => Promise<void>;
  close: () => Promise<void>;
}

export interface RelayDeps {
  logger: Logger;
  now?: () => number;
}

/**
 * Starts a relay: an SDK-facing server that answers like a flagship server
 * for streams, rulesets, evaluations and events, from one upstream
 * subscription per environment.
 *
 * Keys are checked with the upstream once and remembered (see KeyCache).
 * A server key also gives the relay something to subscribe with: the first
 * one seen for an environment (or one from FLAGSHIP_RELAY_SERVER_KEYS)
 * opens that environment's upstream stream, and the shared Hub from
 * @flagship/streaming fans what it brings out to every SDK stream. Client
 * keys are served for an environment once the relay holds a server key for
 * it. Events are passed through to the upstream.
 */
export async function startRelay(config: RelayConfig, deps: RelayDeps): Promise<Relay> {
  const { logger } = deps;
  const now = deps.now ?? Date.now;
  const tracked = new Map<string, Tracked>();
  const pinnedKeys = new Set(config.serverKeys);

  const hub: Hub = new Hub({
    source: {
      snapshot: async (environmentId) => {
        const t = tracked.get(environmentId);
        if (t === undefined) throw new Error(`the relay does not follow ${environmentId}`);
        await t.feed.ready(config.upstreamTimeoutMs);
        return t.feed.snapshot();
      },
      changesSince: async (environmentId, version) =>
        tracked.get(environmentId)?.feed.changesSince(version),
    },
    logger,
    heartbeatMs: config.heartbeatMs,
    maxStreams: config.maxStreams,
    maxStreamsPerKey: config.maxStreamsPerKey,
    onEnvironment: (environmentId) => {
      const t = tracked.get(environmentId);
      if (t !== undefined) t.lastUsed = now();
    },
  });

  const keys: KeyCache = new KeyCache({
    lookup: upstreamLookup(config.upstream, config.upstreamTimeoutMs),
    ttlMs: config.keyTtlMs,
    negativeTtlMs: config.negativeKeyTtlMs,
    maxEntries: config.maxKeys,
    now,
    inUse: (id) => hub.streamsFor(id) > 0 || feedKeyIds.has(id),
    onRevoked: (info, raw) => {
      logger.info(
        { key: info.keyId.slice(0, 12), environment: info.environmentId },
        'upstream no longer accepts a key; closing its streams',
      );
      hub.revoke(info.keyId);
      feedKeyIds.delete(info.keyId);
      tracked.get(info.environmentId)?.feed.removeKey(raw);
    },
  });
  /** Keys some feed subscribes with, which are checked on every sweep. */
  const feedKeyIds = new Set<string>();

  const stopFeed = (environmentId: string) => {
    const t = tracked.get(environmentId);
    if (t === undefined) return;
    tracked.delete(environmentId);
    t.feed.stop();
    hub.drop(environmentId);
  };

  const follow = (info: KeyInfo, raw: string): Tracked => {
    let t = tracked.get(info.environmentId);
    if (t === undefined) {
      const environmentId = info.environmentId;
      const feed = new EnvironmentFeed({
        upstream: config.upstream,
        environmentId,
        logger,
        historyLimit: config.historyLimit,
        idleTimeoutMs: config.upstreamIdleMs,
        reconnectMs: config.reconnectMs,
        onUpdate: () => {
          const current = tracked.get(environmentId);
          if (current !== undefined) delete current.bodies;
          hub.notify(environmentId);
        },
        onKeyRejected: (rejected) => {
          feedKeyIds.delete(keyId(rejected));
          void keys.sweep([keyId(rejected)]);
        },
        onKeyless: () => {
          logger.warn({ environment: environmentId }, 'no server key left for an environment');
          stopFeed(environmentId);
        },
      });
      t = { feed, pinned: false, lastUsed: now() };
      tracked.set(environmentId, t);
      logger.info({ environment: environmentId }, 'subscribing to an environment upstream');
    }
    t.lastUsed = now();
    if (info.kind === 'server') {
      if (pinnedKeys.has(raw)) t.pinned = true;
      feedKeyIds.add(info.keyId);
      t.feed.addKey(raw);
    }
    return t;
  };

  for (const raw of config.serverKeys) {
    try {
      const info = await keys.get(raw);
      if (info === undefined)
        logger.warn({}, 'a key in FLAGSHIP_RELAY_SERVER_KEYS was refused upstream');
      else follow(info, raw);
    } catch (err) {
      logger.warn(
        { err },
        'could not check a configured server key; it will be tried on first use',
      );
    }
  }

  const sweep = async () => {
    await keys.sweep(feedKeyIds);
    const cutoff = now() - config.idleEnvironmentMs;
    const active = new Set(hub.environments());
    for (const [environmentId, t] of [...tracked]) {
      if (!t.pinned && !active.has(environmentId) && t.lastUsed < cutoff) {
        logger.info({ environment: environmentId }, 'unsubscribing from an idle environment');
        stopFeed(environmentId);
      }
    }
  };
  const sweeper = setInterval(
    () => {
      void sweep().catch((err: unknown) => {
        logger.warn({ err }, 'relay sweep failed');
      });
    },
    Math.min(config.keyTtlMs, 30_000),
  );
  sweeper.unref();

  // ---- requests ----

  const authenticate = async (
    req: http.IncomingMessage,
    url: URL,
    allowed: readonly KeyKind[],
    allowQuery: boolean,
  ): Promise<{ raw: string; info: KeyInfo }> => {
    const header = req.headers.authorization;
    let raw: string | undefined;
    if (typeof header === 'string' && header.startsWith('Bearer ')) raw = header.slice(7).trim();
    else if (allowQuery) {
      const q = url.searchParams.get('key');
      if (q?.startsWith('fsc_') === true) raw = q;
    }
    if (raw === undefined) throw new HttpError(401, 'unauthenticated', 'an SDK key is required');
    let info: KeyInfo | undefined;
    try {
      info = await keys.get(raw);
    } catch (err) {
      if (err instanceof UpstreamError) {
        throw unavailable('the relay cannot check this key with the upstream right now');
      }
      throw err;
    }
    if (info === undefined)
      throw new HttpError(401, 'unauthenticated', 'unknown or revoked SDK key');
    if (!allowed.includes(info.kind)) {
      throw new HttpError(
        403,
        'permission_denied',
        info.kind === 'client'
          ? 'this endpoint needs a server key; client keys only get evaluated values'
          : 'this endpoint needs a client key',
      );
    }
    // Every server key the relay sees is one it can subscribe with.
    if (info.kind === 'server') follow(info, raw);
    return { raw, info };
  };

  /** The environment's feed once it holds a verified ruleset. */
  const ready = async (info: KeyInfo, raw: string) => {
    const t = follow(info, raw);
    if (!t.feed.hasKey) {
      throw unavailable(
        'the relay holds no server key for this environment yet; give it one in FLAGSHIP_RELAY_SERVER_KEYS',
      );
    }
    try {
      const state = await t.feed.ready(config.upstreamTimeoutMs);
      return { t, state };
    } catch {
      throw unavailable('the relay has not received this environment from the upstream yet');
    }
  };

  const envTag = (environmentId: string) =>
    createHash('sha256').update(environmentId).digest('hex').slice(0, 8);

  const readBody = (req: http.IncomingMessage, limit: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length'] ?? 0);
      if (declared > limit) {
        reject(new HttpError(413, 'payload_too_large', 'request body is too large'));
        req.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          reject(new HttpError(413, 'payload_too_large', 'request body is too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        resolve(Buffer.concat(chunks));
      });
      req.on('error', reject);
    });

  const parseJson = (body: Buffer): unknown => {
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid_argument', 'request body is not valid JSON');
    }
  };

  const json = (
    res: http.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      ...headers,
    });
    res.end(text);
  };

  const stream = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    kind: KeyKind,
    requestId: string,
  ) => {
    const { raw, info } = await authenticate(req, url, [kind], kind === 'client');
    await ready(info, raw);
    const refused = hub.canAccept(info);
    if (refused !== undefined) {
      throw new HttpError(429, 'resource_exhausted', refused, { 'retry-after': '5' });
    }
    res.writeHead(200, streamHeaders(requestId, info.environmentProtected));
    res.write(STREAM_PREAMBLE);
    const state: { gone: boolean; unsubscribe?: () => void } = { gone: false };
    res.on('close', () => {
      state.gone = true;
      state.unsubscribe?.();
    });
    try {
      state.unsubscribe = await hub.subscribe(
        { kind: info.kind, keyId: info.keyId, environmentId: info.environmentId },
        res,
        parseLastEventId(req.headers['last-event-id']),
      );
      if (state.gone) state.unsubscribe();
    } catch (err) {
      logger.warn({ err, requestId }, 'could not start stream');
      res.end();
    }
  };

  const ruleset = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const { raw, info } = await authenticate(req, url, ['server'], false);
    const sinceRaw = url.searchParams.get('since');
    if (sinceRaw !== null && !/^\d{1,15}$/.test(sinceRaw)) {
      throw new HttpError(400, 'invalid_argument', 'since must be a ruleset version');
    }
    const { t, state } = await ready(info, raw);
    const encoding = pickEncoding(req.headers['accept-encoding']);
    const tag = `${envTag(info.environmentId)}-${state.version}`;
    const headers: Record<string, string> = {
      'cache-control': 'no-cache',
      vary: 'accept-encoding',
      [PROTECTED_HEADER]: String(info.environmentProtected),
    };
    if (etagMatches(req.headers['if-none-match'], tag)) {
      res.writeHead(304, { ...headers, etag: `"${tag}${ENCODING_SUFFIX[encoding]}"` });
      res.end();
      return;
    }
    if (sinceRaw !== null && state.checksummed) {
      const since = Number(sinceRaw);
      const changes = t.feed.changesSince(since);
      if (changes !== undefined) {
        // The last change of each flag or segment wins.
        const flags: Record<string, Flag | null> = {};
        const segments: Record<string, Segment | null> = {};
        for (const c of changes) {
          if (c.kind === 'flag') flags[c.key] = c.value as Flag | null;
          else segments[c.key] = c.value as Segment | null;
        }
        const delta = {
          environment: state.ruleset.environment,
          from: since,
          version: state.version,
          flags,
          segments,
          checksum: state.ruleset.checksum,
        };
        // Deltas are small; they go out as they are, with the identity tag.
        json(res, 200, delta, { ...headers, etag: `"${tag}"`, [RULESET_HEADER]: 'delta' });
        return;
      }
    }
    const snapshot = t.feed.snapshot();
    headers[RULESET_HEADER] = 'full';
    headers.etag = `"${tag}${ENCODING_SUFFIX[encoding]}"`;
    headers['content-type'] = 'application/json; charset=utf-8';
    if (encoding === 'identity') {
      res.writeHead(200, {
        ...headers,
        'content-length': String(Buffer.byteLength(snapshot.json)),
      });
      res.end(snapshot.json);
      return;
    }
    if (t.bodies?.version !== snapshot.version) {
      t.bodies = { version: snapshot.version, bodies: compressJson(snapshot.json) };
    }
    const body = (await t.bodies.bodies)[encoding];
    res.writeHead(200, {
      ...headers,
      'content-encoding': encoding,
      'content-length': String(body.length),
    });
    res.end(body);
  };

  const evaluate = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const { raw, info } = await authenticate(req, url, ['client', 'server'], false);
    const parsed = evaluateBody.safeParse(parseJson(await readBody(req, 64 * 1024)));
    if (!parsed.success) {
      throw new HttpError(
        400,
        'invalid_argument',
        `evaluation request is not valid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    const { state } = await ready(info, raw);
    const include = info.kind === 'client' ? (flag: Flag) => flag.clientSide : () => true;
    const flags = evaluateAnswer(state.ruleset, parsed.data.context, include);
    // `since` and `base` are ignored: a full answer is always a valid reply,
    // and the browser SDK takes one in place of a delta.
    json(
      res,
      200,
      {
        version: state.version,
        protected: info.environmentProtected,
        flags,
        checksum: evaluationChecksum(flags, sha256),
      },
      { 'cache-control': 'no-store', [PROTECTED_HEADER]: String(info.environmentProtected) },
    );
  };

  const events = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    await authenticate(req, url, ['client', 'server'], true);
    const body = await readBody(req, 256 * 1024);
    const headers: Record<string, string> = {
      'content-type': req.headers['content-type'] ?? 'application/json',
    };
    if (typeof req.headers.authorization === 'string') {
      headers.authorization = req.headers.authorization;
    }
    let upstream: Response;
    try {
      upstream = await fetch(new URL(`/sdk/v1/events${url.search}`, config.upstream), {
        method: 'POST',
        headers,
        // Events are JSON (or JSON sent as text/plain by sendBeacon).
        body: body.toString('utf8'),
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch {
      throw unavailable('the relay cannot reach the upstream to deliver events');
    }
    const text = await upstream.text();
    const out: Record<string, string> = {
      'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
    };
    const retry = upstream.headers.get('retry-after');
    if (retry !== null) out['retry-after'] = retry;
    res.writeHead(upstream.status, out);
    res.end(text);
  };

  const metrics = (res: http.ServerResponse) => {
    const counts = hub.counts();
    let connected = 0;
    for (const t of tracked.values()) if (t.feed.connected) connected++;
    const lines = [
      '# HELP flagship_sse_connections Open Server-Sent Events connections.',
      '# TYPE flagship_sse_connections gauge',
      `flagship_sse_connections{kind="server"} ${counts.server}`,
      `flagship_sse_connections{kind="client"} ${counts.client}`,
      '# HELP flagship_relay_environments Environments the relay follows upstream.',
      '# TYPE flagship_relay_environments gauge',
      `flagship_relay_environments ${tracked.size}`,
      '# HELP flagship_relay_upstream_connected Upstream streams currently connected.',
      '# TYPE flagship_relay_upstream_connected gauge',
      `flagship_relay_upstream_connected ${connected}`,
      '# HELP flagship_relay_key_checks_total Key checks by outcome.',
      '# TYPE flagship_relay_key_checks_total counter',
      `flagship_relay_key_checks_total{result="cached"} ${keys.stats.hits}`,
      `flagship_relay_key_checks_total{result="upstream"} ${keys.stats.lookups}`,
      `flagship_relay_key_checks_total{result="refused"} ${keys.stats.rejected}`,
      `flagship_relay_key_checks_total{result="failed"} ${keys.stats.failures}`,
      '',
    ];
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(lines.join('\n'));
  };

  const route = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    requestId: string,
  ) => {
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (path.startsWith('/sdk/v1/')) {
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader(
        'access-control-expose-headers',
        `etag, retry-after, x-request-id, ${PROTECTED_HEADER}, ${RULESET_HEADER}`,
      );
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers':
            'authorization, content-type, last-event-id, if-none-match',
          'access-control-max-age': '86400',
        });
        res.end();
        return;
      }
    }
    const endpoint = `${method} ${path}`;
    switch (endpoint) {
      case 'GET /sdk/v1/stream':
        return stream(req, res, url, 'server', requestId);
      case 'GET /sdk/v1/client-stream':
        return stream(req, res, url, 'client', requestId);
      case 'GET /sdk/v1/ruleset':
        return ruleset(req, res, url);
      case 'POST /sdk/v1/evaluate':
        return evaluate(req, res, url);
      case 'POST /sdk/v1/events':
        return events(req, res, url);
      case 'GET /sdk/v1/environment': {
        const { info } = await authenticate(req, url, ['server', 'client'], false);
        json(res, 200, {
          project: info.project,
          environment: info.environment,
          keyKind: info.kind,
          protected: info.environmentProtected,
        });
        return;
      }
      case 'GET /healthz':
        json(res, 200, { status: hub.isClosed ? 'stopping' : 'ok' });
        return;
      case 'GET /readyz': {
        // Ready once every configured environment has its ruleset.
        const waiting = [...tracked.values()].filter(
          (t) => t.pinned && t.feed.current === undefined,
        );
        json(res, waiting.length === 0 && !hub.isClosed ? 200 : 503, {
          environments: tracked.size,
          waiting: waiting.length,
        });
        return;
      }
      case 'GET /metrics':
        metrics(res);
        return;
      default:
        throw new HttpError(404, 'not_found', `no route for ${method} ${path}`);
    }
  };

  const server = http.createServer((req, res) => {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://relay');
    } catch {
      json(res, 400, {
        error: { code: 'invalid_argument', message: 'bad request URL', request_id: requestId },
      });
      return;
    }
    route(req, res, url, requestId).catch((err: unknown) => {
      const known =
        err instanceof HttpError
          ? err
          : new HttpError(500, 'internal', 'the relay could not answer this request');
      if (known.status >= 500 && !(err instanceof HttpError)) {
        logger.error({ err, requestId }, 'request failed');
      }
      if (res.headersSent) {
        res.end();
        return;
      }
      json(
        res,
        known.status,
        { error: { code: known.code, message: known.message, request_id: requestId } },
        known.headers,
      );
    });
  });
  hub.startHeartbeat();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  logger.info({ port: address.port, upstream: config.upstream }, 'relay listening');

  return {
    server,
    hub,
    keys,
    feeds: tracked,
    url: `http://${host === '0.0.0.0' || host === '[::]' ? '127.0.0.1' : host}:${address.port}`,
    sweep,
    close: async () => {
      clearInterval(sweeper);
      await hub.close();
      for (const t of tracked.values()) t.feed.stop();
      tracked.clear();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
