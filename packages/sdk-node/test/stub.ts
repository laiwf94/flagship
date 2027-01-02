import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { rulesetChecksum, type Flag, type Ruleset, type Segment } from '@flagship/core';

/**
 * A stand-in flagship server over real HTTP: ruleset with ETags, an SSE
 * stream that can be fed events, and an events endpoint that records what it
 * gets (and can be told to answer 429).
 */
export class StubServer {
  private current!: Ruleset;
  /** Every ruleset the stub has held, by version, so it can answer `?since=`. */
  private readonly history = new Map<number, Ruleset>();
  /** Answer `?since=` with a delta when the version is known, as the real server does. */
  deltas = true;
  /** Rewrites a delta before it is sent, to simulate a broken one. */
  mangleDelta: ((delta: Record<string, unknown>) => unknown) | undefined;
  /** The path and query of every ruleset request. */
  readonly rulesetUrls: string[] = [];
  readonly streams = new Set<http.ServerResponse>();
  readonly events: unknown[] = [];
  /** Every accepted events request body, whole. */
  readonly bodies: { events?: unknown[]; exposures?: unknown[]; conversions?: unknown[] }[] = [];
  readonly lastEventIds: (string | undefined)[] = [];
  eventsStatus = 202;
  /** Every heartbeat request body, with its user agent. */
  readonly heartbeats: { body: { instances: Record<string, unknown>[] }; userAgent: string }[] = [];
  heartbeatStatus = 202;
  /** Every context catalog report the stub accepted. */
  readonly contexts: { kinds: { kind: string; attributes: Record<string, unknown>[] }[] }[] = [];
  /** What the stub answers context catalog reports with; 404 plays an older server. */
  contextsStatus = 202;
  /** The interval the stub asks for in heartbeat answers; undefined leaves it out. */
  heartbeatInterval: number | undefined = 60;
  streamStatus = 200;
  rulesetRequests = 0;
  /**
   * What the server says about the key's environment in the
   * x-flagship-environment-protected header; undefined sends none, as a
   * server from before the header did.
   */
  protected: boolean | undefined = false;
  /** Send checksums with snapshots and patches, as the real server does. */
  checksums = true;
  /** Replaces the checksum sent with snapshots, to simulate a corrupted one. */
  snapshotChecksum: string | undefined;
  /** Membership files the stub serves, by SHA-256. */
  readonly segmentFiles = new Map<string, Uint8Array>();
  /** The hash of every membership file request. */
  readonly segmentFileRequests: string[] = [];
  /** While set, membership file answers wait for it. */
  segmentFileGate: Promise<void> | undefined;
  /** Replaces the bytes of every membership file answer, to simulate a corrupted one. */
  segmentFileBody: Uint8Array | undefined;
  private server: http.Server | null = null;
  port = 0;

  constructor(
    ruleset: Ruleset,
    readonly key = `fss_${'k'.repeat(43)}`,
  ) {
    this.ruleset = ruleset;
  }

  get ruleset(): Ruleset {
    return this.current;
  }

  set ruleset(next: Ruleset) {
    this.current = next;
    this.history.set(next.version, next);
  }

  /** Forgets every version but the current one, as a server that pruned its history. */
  forgetHistory(): void {
    this.history.clear();
    this.history.set(this.current.version, this.current);
  }

  /** What `?since=<from>` gets: the entries that differ, with the checksum of the whole. */
  delta(from: Ruleset): Record<string, unknown> {
    const diff = <T>(a: Record<string, T>, b: Record<string, T>) => {
      const out: Record<string, T | null> = {};
      for (const [k, v] of Object.entries(b)) {
        if (JSON.stringify(a[k]) !== JSON.stringify(v)) out[k] = v;
      }
      for (const k of Object.keys(a)) if (!Object.hasOwn(b, k)) out[k] = null;
      return out;
    };
    return {
      environment: this.ruleset.environment,
      from: from.version,
      version: this.ruleset.version,
      flags: diff(from.flags, this.ruleset.flags),
      segments: diff(from.segments, this.ruleset.segments),
      checksum: this.snapshotChecksum ?? rulesetChecksum(this.ruleset),
    };
  }

  /** What the server sends as a snapshot: the ruleset and, unless turned off, its checksum. */
  snapshot(): Ruleset {
    if (!this.checksums) return this.ruleset;
    return { ...this.ruleset, checksum: this.snapshotChecksum ?? rulesetChecksum(this.ruleset) };
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(port = 0): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(port, '127.0.0.1', resolve);
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.authorization !== `Bearer ${this.key}`) {
      res.writeHead(401).end();
      return;
    }
    const env: Record<string, string> =
      this.protected === undefined
        ? {}
        : { 'x-flagship-environment-protected': String(this.protected) };
    const url = new URL(req.url ?? '/', 'http://stub');
    if (url.pathname.startsWith('/sdk/v1/segment-files/')) {
      const sha256 = url.pathname.slice('/sdk/v1/segment-files/'.length);
      this.segmentFileRequests.push(sha256);
      await this.segmentFileGate;
      const bytes = this.segmentFileBody ?? this.segmentFiles.get(sha256);
      if (bytes === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      res
        .writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          etag: `"${sha256}"`,
        })
        .end(bytes);
      return;
    }
    if (url.pathname === '/sdk/v1/ruleset') {
      this.rulesetRequests++;
      this.rulesetUrls.push(`${url.pathname}${url.search}`);
      const etag = `"${this.ruleset.version}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, env).end();
        return;
      }
      const since = url.searchParams.get('since');
      const from = since === null ? undefined : this.history.get(Number(since));
      if (this.deltas && from !== undefined && this.checksums) {
        const delta = this.delta(from);
        res
          .writeHead(200, {
            'content-type': 'application/json',
            etag,
            'x-flagship-ruleset': 'delta',
            ...env,
          })
          .end(JSON.stringify(this.mangleDelta === undefined ? delta : this.mangleDelta(delta)));
        return;
      }
      res
        .writeHead(200, {
          'content-type': 'application/json',
          etag,
          ...(this.deltas ? { 'x-flagship-ruleset': 'full' } : {}),
          ...env,
        })
        .end(JSON.stringify(this.snapshot()));
      return;
    }
    if (req.url === '/sdk/v1/stream') {
      this.lastEventIds.push(req.headers['last-event-id'] as string | undefined);
      if (this.streamStatus !== 200) {
        res.writeHead(this.streamStatus).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', ...env });
      res.write(
        `id: ${this.ruleset.version}\nevent: put\ndata: ${JSON.stringify(this.snapshot())}\n\n`,
      );
      this.streams.add(res);
      req.on('close', () => this.streams.delete(res));
      return;
    }
    if (req.url === '/sdk/v1/heartbeat' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      this.heartbeats.push({
        body: JSON.parse(body) as StubServer['heartbeats'][number]['body'],
        userAgent: req.headers['user-agent'] ?? '',
      });
      res
        .writeHead(this.heartbeatStatus, { 'content-type': 'application/json' })
        .end(
          JSON.stringify(
            this.heartbeatInterval === undefined ? {} : { intervalSeconds: this.heartbeatInterval },
          ),
        );
      return;
    }
    if (req.url === '/sdk/v1/contexts' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      if (this.contextsStatus === 202) {
        this.contexts.push(JSON.parse(body) as StubServer['contexts'][number]);
      }
      res
        .writeHead(this.contextsStatus, this.contextsStatus === 429 ? { 'retry-after': '1' } : {})
        .end('{}');
      return;
    }
    if (req.url === '/sdk/v1/events' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      if (this.eventsStatus === 202) {
        const parsed = JSON.parse(body) as StubServer['bodies'][number];
        this.bodies.push(parsed);
        this.events.push(...(parsed.events ?? []));
      }
      res
        .writeHead(this.eventsStatus, this.eventsStatus === 429 ? { 'retry-after': '1' } : {})
        .end('{}');
      return;
    }
    res.writeHead(404).end();
  }

  /** Changes the ruleset and pushes a patch for one flag to every open stream. */
  patchFlag(key: string, change: Partial<Flag> | null): void {
    const current = this.ruleset.flags[key];
    this.patch(
      'flag',
      key,
      change === null || current === undefined ? null : { ...current, ...change },
    );
  }

  /**
   * Replaces (or with null removes) one entry, bumps the version and pushes
   * the patch. `send: false` changes the ruleset without telling anyone, as if
   * the patch were lost; `checksum` overrides the one sent, and `traceparent`
   * is sent as a traced fan-out sends it.
   */
  patch(
    kind: 'flag' | 'segment',
    key: string,
    value: Flag | Segment | null,
    options: { send?: boolean; checksum?: string; traceparent?: string } = {},
  ): void {
    const version = this.ruleset.version + 1;
    const flags = { ...this.ruleset.flags };
    const segments = { ...this.ruleset.segments };
    const entries: Record<string, Flag | Segment> = kind === 'flag' ? flags : segments;
    if (value === null) Reflect.deleteProperty(entries, key);
    else entries[key] = value;
    this.ruleset = { ...this.ruleset, version, flags, segments };
    if (options.send === false) return;
    const data: Record<string, unknown> = { kind, key, value };
    if (this.checksums) data.checksum = options.checksum ?? rulesetChecksum(this.ruleset);
    if (options.traceparent !== undefined) data.traceparent = options.traceparent;
    this.send(`id: ${version}\nevent: patch\ndata: ${JSON.stringify(data)}\n\n`);
  }

  send(raw: string): void {
    for (const s of this.streams) s.write(raw);
  }

  dropStreams(): void {
    for (const s of this.streams) s.destroy();
    this.streams.clear();
  }

  async stop(): Promise<void> {
    this.dropStreams();
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}

export async function until(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
