import {
  RulesetDigest,
  sha256Text,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core/evaluator';

export const KEY = 'fss_test';

export function flag(key: string, overrides: Partial<Flag> = {}): Flag {
  return {
    key,
    type: 'boolean',
    variants: [
      { key: 'on', value: true },
      { key: 'off', value: false },
    ],
    enabled: true,
    offVariant: 'off',
    prerequisites: [],
    rules: [],
    fallthrough: { variant: 'on' },
    salt: key,
    clientSide: false,
    version: 1,
    ...overrides,
  };
}

/** A 50/50 split, so evaluations record first exposures. */
export function split(key: string): Flag {
  return flag(key, {
    fallthrough: {
      rollout: {
        variants: [
          { variant: 'on', weight: 50_000 },
          { variant: 'off', weight: 50_000 },
        ],
      },
    },
  });
}

export function withChecksum(r: Ruleset): Ruleset {
  return { ...r, checksum: RulesetDigest.of(r, sha256Text).checksum };
}

export function ruleset(flags: Flag[], version = 1, segments: Segment[] = []): Ruleset {
  return withChecksum({
    environment: 'production',
    version,
    flags: Object.fromEntries(flags.map((f) => [f.key, f])),
    segments: Object.fromEntries(segments.map((s) => [s.key, s])),
  });
}

interface Stream {
  lastEventId: string | null;
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
}

/**
 * The SDK routes of a flagship server, answered in memory through a fetch
 * function: ETag polling, an SSE stream that tests push to, and an events
 * endpoint that records what it is sent.
 */
export class FakeServer {
  private current!: Ruleset;
  /** Every ruleset the fake has held, by version, so it can answer `?since=`. */
  private readonly history = new Map<number, Ruleset>();
  /** Answer `?since=` with a delta when the version is known, as the real server does. */
  deltas = true;
  /** Rewrites a delta before it is sent, to simulate a broken one. */
  mangleDelta: ((delta: Record<string, unknown>) => unknown) | undefined;
  /** The path and query of every ruleset request. */
  readonly rulesetUrls: string[] = [];
  /** Status the next ruleset requests answer with instead of the ruleset. */
  rulesetStatus: number[] = [];
  /** Status the next events requests answer with instead of 202. */
  eventsStatus: { status: number; retryAfter?: string }[] = [];
  /** Status the next stream requests answer with instead of opening. */
  streamStatus: number[] = [];
  /** Answer ruleset requests with network errors while true. */
  down = false;
  readonly requests: { path: string; headers: Headers }[] = [];
  readonly events: Record<string, unknown>[] = [];
  /** The instances of every heartbeat received. */
  readonly heartbeats: Record<string, unknown>[] = [];
  /** Every context catalog report received. */
  readonly contexts: { kinds: { kind: string; attributes: Record<string, unknown>[] }[] }[] = [];
  /** Status the next catalog reports answer with instead of 202; 404 plays an older server. */
  contextsStatus: { status: number; retryAfter?: string }[] = [];
  /** Status heartbeats answer with instead of 202. */
  heartbeatStatus = 202;
  /** The interval heartbeat answers ask for; undefined leaves it out. */
  heartbeatInterval: number | undefined = 60;
  readonly streams: Stream[] = [];
  private readonly encoder = new TextEncoder();
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;

  constructor(r: Ruleset) {
    this.ruleset = r;
  }

  get ruleset(): Ruleset {
    return this.current;
  }

  set ruleset(next: Ruleset) {
    this.current = next;
    this.history.set(next.version, next);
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
      checksum: this.ruleset.checksum,
    };
  }

  get etag(): string {
    return `"${this.ruleset.version}"`;
  }

  count(path: string): number {
    return this.requests.filter((r) => r.path === path).length;
  }

  /** Holds ruleset requests until `release()`. */
  hold(): void {
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
  }

  release(): void {
    this.openGate?.();
    this.gate = null;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(urlOf(input));
    const headers = new Headers(init?.headers);
    this.requests.push({ path: url.pathname, headers });
    if (headers.get('authorization') !== `Bearer ${KEY}`) {
      return new Response('{"error":"unauthenticated"}', { status: 401 });
    }
    switch (url.pathname) {
      case '/sdk/v1/ruleset':
        this.rulesetUrls.push(`${url.pathname}${url.search}`);
        return this.answerRuleset(
          headers,
          init?.signal ?? undefined,
          url.searchParams.get('since'),
        );
      case '/sdk/v1/events':
        return this.answerEvents(init);
      case '/sdk/v1/heartbeat':
        return this.answerHeartbeat(init);
      case '/sdk/v1/contexts':
        return this.answerContexts(init);
      case '/sdk/v1/stream':
        return this.answerStream(headers, init?.signal ?? undefined);
      default:
        return new Response('not found', { status: 404 });
    }
  };

  private async answerRuleset(
    headers: Headers,
    signal: AbortSignal | undefined,
    since: string | null,
  ): Promise<Response> {
    if (this.gate !== null) {
      const gate = this.gate;
      await new Promise<void>((resolve, reject) => {
        void gate.then(resolve);
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    if (this.down) throw new TypeError('fetch failed');
    const status = this.rulesetStatus.shift();
    if (status !== undefined) return new Response('{}', { status });
    if (headers.get('if-none-match') === this.etag) {
      return new Response(null, { status: 304, headers: { etag: this.etag } });
    }
    const from = since === null ? undefined : this.history.get(Number(since));
    if (this.deltas && from !== undefined) {
      const delta = this.delta(from);
      const body = this.mangleDelta === undefined ? delta : this.mangleDelta(delta);
      return new Response(JSON.stringify(body), {
        headers: {
          'content-type': 'application/json',
          etag: this.etag,
          'x-flagship-ruleset': 'delta',
        },
      });
    }
    return new Response(JSON.stringify(this.ruleset), {
      headers: {
        'content-type': 'application/json',
        etag: this.etag,
        ...(this.deltas ? { 'x-flagship-ruleset': 'full' } : {}),
      },
    });
  }

  private answerEvents(init: RequestInit | undefined): Response {
    this.events.push(JSON.parse(init?.body as string) as Record<string, unknown>);
    const next = this.eventsStatus.shift();
    if (next !== undefined) {
      const h: Record<string, string> = {};
      if (next.retryAfter !== undefined) h['retry-after'] = next.retryAfter;
      return new Response('{}', { status: next.status, headers: h });
    }
    return new Response('{"accepted":1}', { status: 202 });
  }

  private answerContexts(init: RequestInit | undefined): Response {
    const next = this.contextsStatus.shift();
    if (next !== undefined) {
      const h: Record<string, string> = {};
      if (next.retryAfter !== undefined) h['retry-after'] = next.retryAfter;
      return new Response('{}', { status: next.status, headers: h });
    }
    this.contexts.push(JSON.parse(init?.body as string) as FakeServer['contexts'][number]);
    return new Response('{"accepted":1}', { status: 202 });
  }

  private answerHeartbeat(init: RequestInit | undefined): Response {
    const body = JSON.parse(init?.body as string) as { instances: Record<string, unknown>[] };
    this.heartbeats.push(...body.instances);
    if (this.heartbeatStatus !== 202) return new Response('{}', { status: this.heartbeatStatus });
    return Response.json(
      { accepted: body.instances.length, intervalSeconds: this.heartbeatInterval },
      { status: 202 },
    );
  }

  private answerStream(headers: Headers, signal: AbortSignal | undefined): Response {
    const status = this.streamStatus.shift();
    if (status !== undefined) return new Response('{}', { status });
    let stream!: Stream;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stream = { lastEventId: headers.get('last-event-id'), controller, closed: false };
        this.streams.push(stream);
      },
      cancel: () => {
        stream.closed = true;
      },
    });
    signal?.addEventListener('abort', () => {
      if (stream.closed) return;
      stream.closed = true;
      stream.controller.error(new DOMException('aborted', 'AbortError'));
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }

  get stream(): Stream {
    const s = this.streams.at(-1);
    if (s === undefined) throw new Error('no stream yet');
    return s;
  }

  write(text: string, stream: Stream = this.stream): void {
    if (!stream.closed) stream.controller.enqueue(this.encoder.encode(text));
  }

  put(stream: Stream = this.stream, r: Ruleset = this.ruleset): void {
    this.write(`id: ${r.version}\nevent: put\ndata: ${JSON.stringify(r)}\n\n`, stream);
  }

  /** Changes the ruleset and sends the patch; `checksum` overrides the right one. */
  patch(
    kind: 'flag' | 'segment',
    key: string,
    value: Flag | Segment | null,
    checksum?: string,
  ): void {
    const r = this.ruleset;
    const next: Ruleset = {
      ...r,
      version: r.version + 1,
      flags: { ...r.flags },
      segments: { ...r.segments },
    };
    const map: Record<string, Flag | Segment> = kind === 'flag' ? next.flags : next.segments;
    if (value === null) Reflect.deleteProperty(map, key);
    else map[key] = value;
    delete next.checksum;
    this.ruleset = withChecksum(next);
    const data = { kind, key, value, checksum: checksum ?? this.ruleset.checksum };
    this.write(`id: ${next.version}\nevent: patch\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /** Ends the current stream as a dropped connection would. */
  drop(stream: Stream = this.stream): void {
    if (stream.closed) return;
    stream.closed = true;
    stream.controller.close();
  }
}

export function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

export async function until(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** A context's waitUntil that remembers what it was handed. */
export class Ctx {
  readonly pending: Promise<unknown>[] = [];
  waitUntil(p: Promise<unknown>): void {
    this.pending.push(p);
  }
  async settle(): Promise<void> {
    while (this.pending.length > 0) await Promise.all(this.pending.splice(0));
  }
}
