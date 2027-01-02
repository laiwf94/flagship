import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  catalogReportSchema,
  contextSchema,
  evaluateAnswer,
  evaluationChecksum,
  heartbeatRequestSchema,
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
import { readBundle, verifyingKey, type Bundle } from './bundle.js';
import { EventBuffer, type BufferedEvents, type Delivery } from './buffer.js';
import type { RelayConfig } from './config.js';
import { EnvironmentFeed } from './feed.js';
import { HeartbeatCollector, type HeartbeatDelivery } from './heartbeats.js';
import {
  KeyCache,
  keyId,
  upstreamLookup,
  UpstreamError,
  type KeyInfo,
  type KeyLookup,
} from './keys.js';
import type { Logger } from './log.js';
import { renderRelayMetrics, type RelayEventStats } from './metrics.js';
import { SegmentFileCache, SHA256_HEX } from './segmentFiles.js';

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
  /** The offline bundle the relay started from, if any. */
  bundle: Bundle | undefined;
  /** Events waiting for the upstream, when FLAGSHIP_RELAY_EVENT_BUFFER_DIR is set. */
  eventBuffer: EventBuffer | undefined;
  /** Offers buffered events to the upstream now, as the timer does. */
  drainEvents: () => Promise<void>;
  /** SDK heartbeats waiting to go upstream, one batch per key per interval. */
  heartbeats: HeartbeatCollector;
  /** Large segment membership files kept for SDKs. */
  segmentFiles: SegmentFileCache;
  /** Resolves once the files the followed rulesets name have been fetched or given up on. */
  segmentFilesSettled: () => Promise<void>;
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
  // A bad bundle stops the relay: it was asked to start from it.
  const bundle =
    config.bundle === undefined
      ? undefined
      : await readBundle(config.bundle.file, verifyingKey(config.bundle.publicKey), now());
  if (bundle !== undefined) {
    logger.info(
      {
        signer: bundle.signer,
        createdAt: bundle.createdAt,
        expiresAt: bundle.expiresAt,
        environments: bundle.environments.length,
        keys: bundle.keys.length,
      },
      'starting from a signed offline bundle',
    );
  }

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

  const upstream = upstreamLookup(config.upstream, config.upstreamTimeoutMs);
  // While the upstream can't be asked, keys in the bundle are taken as it describes them.
  // Once it answers, its word wins: a key revoked since the bundle was made is refused.
  const lookup: KeyLookup =
    bundle === undefined
      ? upstream
      : async (raw) => {
          try {
            return await upstream(raw);
          } catch (err) {
            const known = bundle.details.get(keyId(raw));
            if (known === undefined) throw err;
            bundleKeyUses++;
            return known;
          }
        };
  let bundleKeyUses = 0;
  const keys: KeyCache = new KeyCache({
    lookup,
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
      heartbeats.forget(info.keyId);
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
    segmentFiles.forgetEnvironment(environmentId);
  };

  const segmentFiles = new SegmentFileCache({
    maxBytes: config.segmentFileCacheBytes,
    fetch: (sha256, raw, ifNoneMatch) =>
      fetch(new URL(`/sdk/v1/segment-files/${sha256}`, config.upstream), {
        headers: {
          authorization: `Bearer ${raw}`,
          ...(ifNoneMatch ? { 'if-none-match': `"${sha256}"` } : {}),
        },
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      }),
  });
  const prefetching = new Set<Promise<unknown>>();

  /**
   * Fetches the files an environment's ruleset names that the relay does not
   * hold yet, with the key its feed subscribes with, so SDKs that swap to the
   * ruleset find them here, even if the upstream goes down meanwhile.
   */
  const prefetchSegmentFiles = (environmentId: string) => {
    if (config.segmentFileCacheBytes === 0) return;
    const t = tracked.get(environmentId);
    const raw = t?.feed.key;
    const state = t?.feed.current;
    if (raw === undefined || state === undefined) return;
    for (const segment of Object.values(state.ruleset.segments)) {
      const sha256 = segment.memberFile;
      if (sha256 === undefined || segmentFiles.holds(environmentId, sha256)) continue;
      const p = segmentFiles.get(environmentId, sha256, raw).then((result) => {
        if (result.kind !== 'file') {
          logger.warn(
            {
              environment: environmentId,
              file: sha256.slice(0, 12),
              result: result.kind,
              ...(result.kind === 'unavailable' ? { reason: result.reason } : {}),
            },
            'could not fetch a membership file ahead of SDKs',
          );
        }
      });
      prefetching.add(p);
      void p.finally(() => prefetching.delete(p));
    }
  };

  const track = (environmentId: string): Tracked => {
    let t = tracked.get(environmentId);
    if (t === undefined) {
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
          prefetchSegmentFiles(environmentId);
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
    return t;
  };

  const follow = (info: KeyInfo, raw: string): Tracked => {
    const t = track(info.environmentId);
    t.lastUsed = now();
    if (info.kind === 'server') {
      if (pinnedKeys.has(raw)) t.pinned = true;
      feedKeyIds.add(info.keyId);
      t.feed.addKey(raw);
    }
    return t;
  };

  // Bundled environments are served from the start and kept, whether or not the
  // upstream is reachable; a server key (configured or from an SDK) brings them up to date.
  for (const e of bundle?.environments ?? []) {
    const t = track(`${e.project}/${e.environment}`);
    t.pinned = true;
    t.feed.seed(e.ruleset);
  }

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
    // An environment from the bundle is served from it until a server key brings updates.
    if (!t.feed.hasKey && t.feed.current === undefined) {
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

  /**
   * A membership file a segment of the key's environment names (server keys
   * only), from the relay's cache or the upstream. The bytes are checked
   * against the hash before they are passed on or kept.
   */
  const segmentFile = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    sha256: string,
  ) => {
    const { raw, info } = await authenticate(req, url, ['server'], false);
    if (!SHA256_HEX.test(sha256)) {
      throw new HttpError(400, 'invalid_argument', 'sha256 must be 64 lowercase hex digits');
    }
    const result = await segmentFiles.get(info.environmentId, sha256, raw);
    if (result.kind === 'missing') {
      throw new HttpError(
        404,
        'not_found',
        'this environment holds no membership file with that hash',
      );
    }
    if (result.kind === 'unavailable') {
      logger.warn(
        { file: sha256.slice(0, 12), reason: result.reason },
        'could not fetch a membership file',
      );
      throw unavailable('the relay cannot get this membership file from the upstream right now');
    }
    if (result.kind === 'refused') {
      res.writeHead(result.status, { 'content-type': result.contentType });
      res.end(result.body);
      return;
    }
    const headers = {
      etag: `"${sha256}"`,
      'cache-control': 'private, max-age=31536000, immutable',
    };
    if (etagMatches(req.headers['if-none-match'], sha256)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      'content-type': 'application/octet-stream',
      'content-length': String(result.bytes.length),
    });
    res.end(result.bytes);
  };

  const eventStats: RelayEventStats = {
    forwarded: 0,
    buffered: 0,
    replayed: 0,
    dropped: 0,
    full: 0,
  };

  /** Items in an events body, or undefined when it can't be one the server takes. */
  const countEvents = (body: string): number | undefined => {
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      return undefined;
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
    let n = 0;
    for (const [field, value] of Object.entries(data)) {
      if (!['events', 'exposures', 'conversions'].includes(field) || !Array.isArray(value)) {
        return undefined;
      }
      n += value.length;
    }
    return n >= 1 && n <= 1000 ? n : undefined;
  };

  const buffer = async (
    res: http.ServerResponse,
    info: KeyInfo,
    contentType: string,
    body: string,
  ): Promise<void> => {
    const n = countEvents(body);
    if (n === undefined) {
      throw new HttpError(400, 'invalid_argument', 'events request is not valid');
    }
    const record: BufferedEvents = { at: now(), keyId: info.keyId, contentType, body };
    if (eventBuffer === undefined || !(await eventBuffer.append(record))) {
      eventStats.full++;
      throw unavailable('the relay cannot reach the upstream and its event buffer is full');
    }
    eventStats.buffered++;
    scheduleDrain(config.eventRetryMs);
    // What the server answers; anything it would refuse is dropped when replayed.
    json(res, 202, { accepted: n, dropped: 0 });
  };

  const events = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const { info } = await authenticate(req, url, ['client', 'server'], true);
    // Events are JSON (or JSON sent as text/plain by sendBeacon).
    const body = (await readBody(req, 256 * 1024)).toString('utf8');
    const contentType = req.headers['content-type'] ?? 'application/json';
    // While anything is buffered, new events queue behind it rather than overtake it.
    if (eventBuffer !== undefined && (eventBuffer.pending > 0 || eventBuffer.isDraining)) {
      await buffer(res, info, contentType, body);
      return;
    }
    const headers: Record<string, string> = { 'content-type': contentType };
    if (typeof req.headers.authorization === 'string') {
      headers.authorization = req.headers.authorization;
    }
    let upstream: Response | undefined;
    try {
      upstream = await fetch(new URL(`/sdk/v1/events${url.search}`, config.upstream), {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch {
      upstream = undefined;
    }
    if (upstream === undefined || upstream.status >= 500) {
      await upstream?.body?.cancel();
      if (eventBuffer !== undefined) {
        await buffer(res, info, contentType, body);
        return;
      }
      throw unavailable('the relay cannot reach the upstream to deliver events');
    }
    eventStats.forwarded++;
    const text = await upstream.text();
    const out: Record<string, string> = {
      'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
    };
    const retry = upstream.headers.get('retry-after');
    if (retry !== null) out['retry-after'] = retry;
    res.writeHead(upstream.status, out);
    res.end(text);
  };

  /** Sends one key's batch of heartbeats upstream under that key. */
  const sendHeartbeats = async (
    raw: string,
    instances: readonly unknown[],
  ): Promise<HeartbeatDelivery> => {
    let upstream: Response;
    try {
      upstream = await fetch(new URL('/sdk/v1/heartbeat', config.upstream), {
        method: 'POST',
        headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
        body: JSON.stringify({ instances }),
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch {
      return { result: 'retry' };
    }
    if (upstream.status >= 500 || upstream.status === 429) {
      await upstream.body?.cancel();
      return { result: 'retry' };
    }
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return { result: 'refused', status: upstream.status };
    }
    let intervalSeconds: number | undefined;
    try {
      const answer = (await upstream.json()) as { intervalSeconds?: unknown };
      const n = answer.intervalSeconds;
      if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 3600) intervalSeconds = n;
    } catch {
      // Delivered all the same; the interval stays as it was.
    }
    return intervalSeconds === undefined
      ? { result: 'delivered' }
      : { result: 'delivered', intervalSeconds };
  };

  const heartbeats = new HeartbeatCollector({
    send: sendHeartbeats,
    logger,
    limit: config.sdkHeartbeats.limit,
    firstDelayMs: config.sdkHeartbeats.firstDelayMs,
    intervalSeconds: config.sdkHeartbeats.intervalSeconds,
    now,
  });

  /**
   * Takes an SDK heartbeat and answers at once; the collector sends the
   * beats of every SDK using the same key upstream together, once per
   * interval, so the upstream sees one request per key rather than per SDK.
   */
  const heartbeat = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const { raw, info } = await authenticate(req, url, ['client', 'server'], true);
    // JSON, or JSON sent as text/plain by sendBeacon.
    const parsed = heartbeatRequestSchema.safeParse(parseJson(await readBody(req, 256 * 1024)));
    if (!parsed.success) {
      throw new HttpError(
        400,
        'invalid_argument',
        `heartbeat request is not valid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    const { instances } = parsed.data;
    const interval = String(heartbeats.intervalSeconds);
    if (!heartbeats.offer(info.keyId, raw, instances)) {
      throw new HttpError(429, 'resource_exhausted', 'too many SDK instances, retry later', {
        'retry-after': interval,
      });
    }
    json(res, 202, { accepted: instances.length, intervalSeconds: heartbeats.intervalSeconds });
  };

  /**
   * Passes a context catalog report on under the SDK's key, after checking
   * it against the schema the server uses, so a bad report gets its 400 here.
   * Nothing is buffered: an SDK keeps a report the relay could not deliver
   * and offers it again with its next one.
   */
  const contexts = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const { raw } = await authenticate(req, url, ['client', 'server'], true);
    // JSON, or JSON sent as text/plain by sendBeacon.
    const body = await readBody(req, 256 * 1024);
    const parsed = catalogReportSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      throw new HttpError(
        400,
        'invalid_argument',
        `context catalog is not valid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    let upstream: Response;
    try {
      upstream = await fetch(new URL('/sdk/v1/contexts', config.upstream), {
        method: 'POST',
        headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch {
      throw unavailable('the relay cannot reach the upstream to deliver the context catalog');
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

  /** Sends one buffered record with its key, if the relay holds that key again. */
  const replay = async (record: BufferedEvents): Promise<Delivery> => {
    const known = keys.peek(record.keyId);
    if (known === undefined) return 'later';
    let upstream: Response;
    try {
      upstream = await fetch(new URL('/sdk/v1/events', config.upstream), {
        method: 'POST',
        headers: { authorization: `Bearer ${known.raw}`, 'content-type': record.contentType },
        body: record.body,
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch {
      return 'retry';
    }
    await upstream.body?.cancel();
    if (upstream.status >= 500 || upstream.status === 429) return 'retry';
    if (upstream.ok) {
      eventStats.replayed++;
      return 'delivered';
    }
    eventStats.dropped++;
    logger.warn(
      { status: upstream.status, key: record.keyId.slice(0, 12) },
      'the upstream refused buffered events; dropping them',
    );
    return 'refused';
  };

  let drainTimer: NodeJS.Timeout | null = null;
  let closing = false;
  const drainEvents = async (): Promise<void> => {
    if (eventBuffer === undefined || eventBuffer.pending === 0) return;
    const result = await eventBuffer.drain(replay);
    eventStats.dropped += result.expired;
    if (result.delivered + result.refused + result.expired > 0 || result.stopped) {
      logger.info({ ...result, pending: eventBuffer.pending }, 'replayed buffered events');
    }
    if (eventBuffer.pending > 0) scheduleDrain(config.eventRetryMs);
  };
  const scheduleDrain = (delayMs: number) => {
    if (drainTimer !== null || closing) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      void drainEvents().catch((err: unknown) => {
        logger.warn({ err }, 'could not replay buffered events');
        scheduleDrain(config.eventRetryMs);
      });
    }, delayMs);
    drainTimer.unref();
  };

  const metrics = (res: http.ServerResponse) => {
    const counts = hub.counts();
    let connected = 0;
    for (const t of tracked.values()) if (t.feed.connected) connected++;
    const { accepted, refused, forwarded, dropped, requests } = heartbeats.stats;
    const body = renderRelayMetrics({
      streams: { server: counts.server, client: counts.client },
      environments: tracked.size,
      upstreamConnected: connected,
      keyChecks: {
        cached: keys.stats.hits,
        upstream: keys.stats.lookups,
        refused: keys.stats.rejected,
        failed: keys.stats.failures,
        bundle: bundleKeyUses,
      },
      events: eventStats,
      heartbeats: { accepted, refused, forwarded, dropped },
      heartbeatRequests: requests,
      heartbeatInstances: heartbeats.size,
      eventsBuffered: eventBuffer?.pending ?? 0,
      segmentFiles: { ...segmentFiles.stats },
      segmentFileBytes: segmentFiles.bytes,
    });
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(body);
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
    if (method === 'GET' && path.startsWith('/sdk/v1/segment-files/')) {
      return segmentFile(req, res, url, path.slice('/sdk/v1/segment-files/'.length));
    }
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
      case 'POST /sdk/v1/heartbeat':
        return heartbeat(req, res, url);
      case 'POST /sdk/v1/contexts':
        return contexts(req, res, url);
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
  const eventBuffer =
    config.eventBuffer === undefined ? undefined : await EventBuffer.open(config.eventBuffer);
  if (eventBuffer !== undefined && eventBuffer.pending > 0) {
    logger.info({ pending: eventBuffer.pending }, 'events from before a restart are waiting');
    scheduleDrain(config.eventRetryMs);
  }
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
    bundle,
    eventBuffer,
    drainEvents,
    heartbeats,
    segmentFiles,
    segmentFilesSettled: async () => {
      while (prefetching.size > 0) await Promise.all([...prefetching]);
    },
    close: async () => {
      clearInterval(sweeper);
      heartbeats.close();
      closing = true;
      if (drainTimer !== null) clearTimeout(drainTimer);
      await eventBuffer?.close();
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
