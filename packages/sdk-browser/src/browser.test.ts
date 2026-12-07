import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256Hex } from './checksum.js';
import { BrowserClient, createClient, type Context } from './client.js';

type Flags = Record<
  string,
  { value?: unknown; variant?: string; reason: string; errorCode?: string }
>;

class FakeEventSource {
  static last: FakeEventSource | undefined;
  readonly listeners = new Map<string, ((e: MessageEvent<string>) => void)[]>();
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, fn: (e: MessageEvent<string>) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  emit(name: string, data: unknown): void {
    for (const fn of this.listeners.get(name) ?? [])
      fn({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
  close(): void {
    this.closed = true;
  }
}

/** A fake server: answers /evaluate from `answer(context)` and records /events posts. */
function fakeServer(
  answer: (ctx: Context) => { version: number; flags: Flags; checksum?: string } | 'fail' | number,
) {
  const events: unknown[] = [];
  const bodies: Record<string, unknown[]>[] = [];
  const state = { eventsStatus: 202 };
  const pending: (() => void)[] = [];
  let hold = false;
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const u = url;
    const body = JSON.parse(init?.body as string) as { context?: Context; events?: unknown[] };
    if (u.endsWith('/sdk/v1/events')) {
      if (state.eventsStatus !== 202) return new Response('{}', { status: state.eventsStatus });
      events.push(...(body.events ?? []));
      bodies.push(body as Record<string, unknown[]>);
      return new Response('{}', { status: 202 });
    }
    if (hold) await new Promise<void>((r) => pending.push(r));
    const a = answer(body.context as Context);
    if (a === 'fail') throw new TypeError('network down');
    if (typeof a === 'number') return new Response('{}', { status: a });
    return new Response(JSON.stringify(a), { status: 200 });
  });
  return {
    fetch: fetchFn as unknown as typeof fetch,
    events,
    bodies,
    state,
    hold: () => {
      hold = true;
    },
    release: () => {
      hold = false;
      for (const r of pending.splice(0)) r();
    },
  };
}

const flags = (on: boolean): Flags => ({
  checkout: { value: on, variant: on ? 'on' : 'off', reason: 'DEFAULT' },
  banner: { value: 'Hello', variant: 'b', reason: 'TARGETING_MATCH' },
  limits: { value: { max: 3 }, variant: 'x', reason: 'DEFAULT' },
  broken: { reason: 'ERROR', errorCode: 'MALFORMED_FLAG' },
});

const clients: BrowserClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
});

function make(
  server: ReturnType<typeof fakeServer>,
  extra: Partial<ConstructorParameters<typeof BrowserClient>[0]> = {},
) {
  const c = createClient({
    clientKey: 'fsc_test',
    baseUrl: 'https://flags.example/',
    context: { key: 'alice' },
    fetch: server.fetch,
    EventSource: FakeEventSource as unknown as typeof EventSource,
    exposureFlushMs: 60_000,
    ...extra,
  });
  clients.push(c);
  return c;
}

describe('BrowserClient', () => {
  it('returns defaults until ready, then cached values synchronously', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server);
    expect(c.detail('checkout', false)).toEqual({
      value: false,
      reason: 'ERROR',
      errorCode: 'PROVIDER_NOT_READY',
    });
    expect(await c.ready()).toBe(true);
    expect(await c.ready()).toBe(true);
    expect(c.boolVariation('checkout', false)).toBe(true);
    expect(c.stringVariation('banner', 'x')).toBe('Hello');
    expect(c.jsonVariation('limits', {})).toEqual({ max: 3 });
    expect(c.numberVariation('banner', 1)).toBe(1);
    expect(c.detail('banner', 1, (v) => typeof v === 'number').errorCode).toBe('TYPE_MISMATCH');
    expect(c.detail('nope', true)).toEqual({
      value: true,
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND',
    });
    expect(c.detail('broken', true).errorCode).toBe('MALFORMED_FLAG');
    expect(c.all()).toEqual({ checkout: true, banner: 'Hello', limits: { max: 3 } });
    expect(FakeEventSource.last?.url).toBe(
      'https://flags.example/sdk/v1/client-stream?key=fsc_test',
    );
  });

  it('refetches when the stream reports a newer version and tells listeners what changed', async () => {
    let on = false;
    let version = 1;
    const server = fakeServer(() => ({ version, flags: flags(on) }));
    const c = make(server);
    await c.ready();
    const changes: string[][] = [];
    c.on((keys) => changes.push(keys));
    FakeEventSource.last?.emit('version', { version: 1 });
    await Promise.resolve();
    expect(server.fetch).toHaveBeenCalledTimes(1);
    on = true;
    version = 2;
    FakeEventSource.last?.emit('version', { version: 2 });
    await vi.waitFor(() => {
      expect(c.boolVariation('checkout', false)).toBe(true);
    });
    expect(changes).toEqual([['checkout']]);
  });

  it('ignores a slow response for a user it has since switched away from', async () => {
    const server = fakeServer((ctx) => ({ version: 1, flags: flags(ctx.key === 'bob') }));
    const c = make(server, { streaming: false });
    await c.ready();
    server.hold();
    const toCarol = c.identify({ key: 'carol' });
    server.release();
    server.hold();
    const toBob = c.identify({ key: 'bob' });
    server.release();
    await Promise.all([toCarol, toBob]);
    expect(c.boolVariation('checkout', false)).toBe(true);
  });

  it('keeps defaults or last values when the server is unreachable or refuses', async () => {
    let mode: 'fail' | 'ok' | 500 = 'fail';
    const server = fakeServer(() => (mode === 'ok' ? { version: 1, flags: flags(true) } : mode));
    const c = make(server, { streaming: false });
    expect(await c.ready(50)).toBe(false);
    expect(c.boolVariation('checkout', false)).toBe(false);
    mode = 'ok';
    await c.identify({ key: 'alice' });
    mode = 500;
    await c.identify({ key: 'alice' });
    expect(c.boolVariation('checkout', false)).toBe(true);
  });

  it('counts exposures, flushes them, and keeps them through a failure', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server, { maxExposureKeys: 2 });
    await c.ready();
    c.boolVariation('checkout', false);
    c.boolVariation('checkout', false);
    c.stringVariation('banner', '');
    c.jsonVariation('limits', {});
    await c.flush();
    expect(server.events).toEqual([
      { flag: 'checkout', variant: 'on', count: 2 },
      { flag: 'banner', variant: 'b', count: 1 },
    ]);
    await c.flush();
    expect(server.events).toHaveLength(2);

    const failing = vi.fn(async () => new Response('{}', { status: 503 }));
    const d = make(fakeServer(() => ({ version: 1, flags: flags(true) })));
    await d.ready();
    d.boolVariation('checkout', false);
    (d as unknown as { o: { fetch: typeof fetch } }).o.fetch = failing;
    await d.flush();
    (d as unknown as { o: { fetch: typeof fetch } }).o.fetch = vi.fn(async () => {
      throw new TypeError('offline');
    });
    await d.flush();
    const beacons: string[] = [];
    (d as unknown as { o: { sendBeacon: (u: string, b: Blob) => boolean } }).o.sendBeacon = (u) => {
      beacons.push(u);
      return true;
    };
    d.close();
    expect(beacons).toEqual(['https://flags.example/sdk/v1/events?key=fsc_test']);
  });

  it('sends a beacon when the page is hidden and on close', async () => {
    const sent: { url: string; body: string }[] = [];
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    let accept = false;
    const c = make(server, {
      sendBeacon: (url, blob) => {
        void blob.text().then((body) => sent.push({ url, body }));
        return accept;
      },
    });
    await c.ready();
    c.boolVariation('checkout', false);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    accept = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(JSON.parse(sent[1]?.body ?? '')).toEqual({
      events: [{ flag: 'checkout', variant: 'on', count: 1 }],
    });
    c.close();
    c.close();
    expect(FakeEventSource.last?.closed).toBe(true);
    c.boolVariation('checkout', false);
    expect(sent).toHaveLength(2);
  });

  const splitFlags = (variant: string): Flags => ({
    exp: { value: variant === 'on', variant, reason: 'SPLIT' },
    checkout: { value: true, variant: 'on', reason: 'DEFAULT' },
  });

  it('reports a first exposure once per user, only for split flags, and tracks conversions', async () => {
    const server = fakeServer((ctx) => ({
      version: 1,
      flags: splitFlags(ctx.key === 'alice' ? 'on' : 'off'),
    }));
    const c = make(server);
    await c.ready();
    for (let i = 0; i < 3; i++) {
      c.boolVariation('exp', false);
      c.boolVariation('checkout', false);
    }
    expect(c.track('purchase', 30)).toBe(true);
    await c.identify({ key: 'bob' });
    c.boolVariation('exp', false);
    expect(c.track('signup')).toBe(true);
    await c.flush();
    expect(server.bodies).toHaveLength(1);
    const body = server.bodies[0] ?? {};
    expect(body.exposures).toEqual([
      { flag: 'exp', variant: 'on', key: 'alice', at: expect.any(Number) },
      { flag: 'exp', variant: 'off', key: 'bob', at: expect.any(Number) },
    ]);
    expect(body.conversions).toEqual([
      {
        id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/),
        event: 'purchase',
        key: 'alice',
        value: 30,
        at: expect.any(Number),
      },
      {
        id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/),
        event: 'signup',
        key: 'bob',
        at: expect.any(Number),
      },
    ]);
    // Alice again: already reported.
    await c.identify({ key: 'alice' });
    c.boolVariation('exp', false);
    await c.flush();
    expect(server.bodies.slice(1).flatMap((b) => b.exposures ?? [])).toEqual([]);
  });

  it('keeps events through a 429, refuses invalid conversions and bounds the buffer', async () => {
    const server = fakeServer(() => ({ version: 1, flags: splitFlags('on') }));
    const c = make(server, { maxEvents: 2, sendExposures: false });
    await c.ready();
    c.boolVariation('exp', false); // sendExposures: false reports no exposures
    expect(c.track('../bad')).toBe(false);
    expect(c.track('purchase', Number.POSITIVE_INFINITY)).toBe(false);
    expect(c.track('purchase', 1)).toBe(true);
    expect(c.track('purchase', 2)).toBe(true);
    expect(c.track('purchase', 3)).toBe(false);
    expect(c.droppedEvents).toBe(1);
    server.state.eventsStatus = 429;
    await c.flush();
    expect(server.bodies).toEqual([]);
    server.state.eventsStatus = 202;
    await c.flush();
    expect(server.bodies).toEqual([
      {
        conversions: [
          expect.objectContaining({ event: 'purchase', value: 1 }),
          expect.objectContaining({ event: 'purchase', value: 2 }),
        ],
      },
    ]);
    c.close();
    expect(c.track('purchase')).toBe(false);
  });

  it('splits a large beacon into several under the browser limit', async () => {
    const sent: string[] = [];
    const server = fakeServer((ctx) => ({ version: 1, flags: splitFlags(ctx.key.slice(0, 1)) }));
    const c = make(server, {
      maxEvents: 500,
      sendBeacon: (_url, blob) => {
        void blob.text().then((body) => sent.push(body));
        return sent.length < 100;
      },
    });
    await c.ready();
    const long = 'k'.repeat(1000);
    for (let i = 0; i < 200; i++) {
      await c.identify({ key: `${long}${String(i).padStart(3, '0')}` });
      c.boolVariation('exp', false);
    }
    c.close();
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThan(1);
    });
    const parsed = sent.map((b) => JSON.parse(b) as { exposures?: { key: string }[] });
    for (const b of sent) expect(b.length).toBeLessThan(64 * 1024);
    expect(parsed.flatMap((b) => b.exposures ?? [])).toHaveLength(200);
  });

  it('puts back unsent requests when a beacon is refused or the network fails', async () => {
    const server = fakeServer(() => ({ version: 1, flags: splitFlags('on') }));
    let accept = false;
    const c = make(server, { sendBeacon: () => accept });
    await c.ready();
    c.boolVariation('exp', false);
    c.track('purchase');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    accept = true;
    (c as unknown as { o: { fetch: typeof fetch } }).o.fetch = vi.fn(async () => {
      throw new TypeError('offline');
    });
    await c.flush();
    (c as unknown as { o: { fetch: typeof fetch } }).o.fetch = server.fetch;
    await c.flush();
    expect(server.bodies).toEqual([
      {
        events: [expect.objectContaining({ flag: 'exp' })],
        exposures: [expect.objectContaining({ key: 'alice' })],
        conversions: [expect.objectContaining({ event: 'purchase' })],
      },
    ]);
  });

  it('makes conversion ids without crypto.randomUUID', async () => {
    const server = fakeServer(() => ({ version: 1, flags: splitFlags('on') }));
    const c = make(server);
    await c.ready();
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', {
      getRandomValues: real.getRandomValues.bind(real),
      subtle: real.subtle,
    });
    c.track('a');
    vi.stubGlobal('crypto', undefined);
    c.track('b');
    vi.unstubAllGlobals();
    await c.flush();
    const ids = (server.bodies[0]?.conversions as { id: string }[]).map((x) => x.id);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('refuses server keys', () => {
    expect(() =>
      createClient({ clientKey: 'fss_x', baseUrl: 'https://x', context: { key: 'a' } }),
    ).toThrow(/client key/);
  });

  it('uses the browser globals by default', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    vi.stubGlobal('fetch', server.fetch);
    vi.stubGlobal('EventSource', FakeEventSource);
    const beacon = vi.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const c = createClient({ clientKey: 'fsc_x', baseUrl: 'https://x', context: { key: 'a' } });
    clients.push(c);
    expect(await c.ready()).toBe(true);
    c.boolVariation('checkout', false);
    c.close();
    expect(beacon).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

/** What the real server sends: SHA-256 of the canonical JSON of the flags. */
const checksumOf = (f: Flags) => createHash('sha256').update(canonicalJson(f)).digest('hex');

describe('answer checksums', () => {
  it('match the conformance vectors for canonical JSON and SHA-256', async () => {
    const file = join(import.meta.dirname, '..', '..', 'conformance', 'cases', 'checksums.json');
    const vectors = (
      JSON.parse(readFileSync(file, 'utf8')) as {
        canonical: { value: unknown; json: string; sha256: string }[];
      }
    ).canonical;
    expect(vectors.length).toBeGreaterThan(0);
    for (const v of vectors) {
      expect(canonicalJson(v.value)).toBe(v.json);
      expect(await sha256Hex(v.json, globalThis.crypto.subtle)).toBe(v.sha256);
    }
    expect(canonicalJson([undefined, { a: undefined, b: 1 }])).toBe('[null,{"b":1}]');
    expect(() => canonicalJson(Number.NaN)).toThrow(/no JSON form/);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(/function has no JSON form/);
    expect(await sha256Hex('abc', undefined)).toBeUndefined();
  });

  it('applies verified answers and refetches, backing off, while they do not match', async () => {
    let corrupt = false;
    let on = false;
    const server = fakeServer(() => {
      const f = flags(on);
      return { version: on ? 2 : 1, flags: f, checksum: corrupt ? '0'.repeat(64) : checksumOf(f) };
    });
    const c = make(server, { retryMs: { initial: 40, max: 80 } });
    expect(await c.ready()).toBe(true);
    expect(c.resyncs).toBe(0);
    corrupt = true;
    on = true;
    const started = Date.now();
    FakeEventSource.last?.emit('version', { version: 2 });
    await vi.waitFor(() => {
      expect(c.resyncs).toBeGreaterThanOrEqual(3);
    });
    // The refetches wait 40, 80, 80 ms, and the old values stay meanwhile.
    expect(Date.now() - started).toBeGreaterThanOrEqual(110);
    expect(c.boolVariation('checkout', true)).toBe(false);
    corrupt = false;
    await vi.waitFor(() => {
      expect(c.boolVariation('checkout', false)).toBe(true);
    });
    const after = c.resyncs;
    await new Promise((r) => setTimeout(r, 120));
    expect(c.resyncs).toBe(after);
  });

  it('never applies an unverified first answer, so callers keep their defaults', async () => {
    let corrupt = true;
    const server = fakeServer(() => {
      const f = flags(true);
      return { version: 1, flags: f, checksum: corrupt ? checksumOf(flags(false)) : checksumOf(f) };
    });
    const c = make(server, { retryMs: { initial: 10, max: 10 }, streaming: false });
    expect(await c.ready(50)).toBe(false);
    expect(c.detail('checkout', false).errorCode).toBe('PROVIDER_NOT_READY');
    corrupt = false;
    expect(await c.ready()).toBe(true);
    expect(c.boolVariation('checkout', false)).toBe(true);
  });

  it('stops retrying once closed, and an identify replaces a pending retry', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true), checksum: 'f'.repeat(64) }));
    const calls = (server.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls;
    const c = make(server, { retryMs: { initial: 200, max: 200 }, streaming: false });
    await vi.waitFor(
      () => {
        expect(c.resyncs).toBe(1);
      },
      { interval: 5 },
    );
    await c.identify({ key: 'bob' });
    expect(c.resyncs).toBe(2);
    expect(calls).toHaveLength(2);
    c.close();
    // Both the retry identify replaced and the one it scheduled are gone.
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toHaveLength(2);
  });

  it('accepts answers without a checksum, and skips the check where WebCrypto is missing', async () => {
    const plain = make(fakeServer(() => ({ version: 1, flags: flags(true) })));
    expect(await plain.ready()).toBe(true);
    vi.stubGlobal('crypto', {});
    try {
      const server = fakeServer(() => ({
        version: 1,
        flags: flags(true),
        checksum: 'f'.repeat(64),
      }));
      const c = make(server);
      expect(await c.ready()).toBe(true);
      expect(c.resyncs).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('answer deltas', () => {
  type Mode = 'ok' | 'bad-checksum' | 'full' | Record<string, unknown>;

  /** A server holding every version's answer for one context, answering deltas like the real one. */
  function deltaServer(start: Flags) {
    const history = new Map<number, Flags>([[1, start]]);
    const state = { version: 1, mode: 'ok' as Mode };
    const urls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      urls.push(url);
      const flagsNow = history.get(state.version) as Flags;
      const checksum = checksumOf(flagsNow);
      const q = new URL(url).searchParams;
      const since = q.get('since');
      const old = since === null ? undefined : history.get(Number(since));
      if (state.mode === 'full' || old === undefined || checksumOf(old) !== q.get('base')) {
        return Response.json({
          version: state.version,
          protected: true,
          flags: flagsNow,
          checksum,
        });
      }
      const changed: Flags = {};
      for (const [k, v] of Object.entries(flagsNow)) {
        if (JSON.stringify(old[k]) !== JSON.stringify(v)) changed[k] = v;
      }
      const removed = Object.keys(old).filter((k) => !(k in flagsNow));
      const body: Record<string, unknown> = {
        version: state.version,
        from: Number(since),
        protected: true,
        changed,
        removed,
        checksum: state.mode === 'bad-checksum' ? 'f'.repeat(64) : checksum,
      };
      return Response.json(typeof state.mode === 'object' ? { ...body, ...state.mode } : body);
    });
    return {
      fetch: fetchFn as unknown as typeof fetch,
      urls,
      state,
      publish(next: Flags): void {
        state.version++;
        history.set(state.version, next);
      },
    };
  }

  function deltaClient(server: ReturnType<typeof deltaServer>, extra = {}) {
    const c = createClient({
      clientKey: 'fsc_test',
      baseUrl: 'https://flags.example',
      context: { key: 'alice' },
      fetch: server.fetch,
      streaming: false,
      sendExposures: false,
      ...extra,
    });
    clients.push(c);
    return c;
  }

  const refresh = (c: BrowserClient) => (c as unknown as { refresh(): Promise<void> }).refresh();
  const query = (url: string | undefined) => (url === undefined ? '' : new URL(url).search);

  it('asks for what changed since the verified answer, and applies it', async () => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server);
    await c.ready();
    expect(query(server.urls[0])).toBe('');
    const changes: string[][] = [];
    c.on((keys) => changes.push(keys));

    const { broken: _gone, ...rest } = flags(true);
    server.publish({ ...rest, fresh: { value: 7, variant: 'seven', reason: 'DEFAULT' } });
    await refresh(c);
    expect(query(server.urls[1])).toBe(`?since=1&base=${checksumOf(flags(false))}`);
    expect(c.deltas).toBe(1);
    expect(c.resyncs).toBe(0);
    expect(c.boolVariation('checkout', false)).toBe(true);
    expect(c.numberVariation('fresh', 0)).toBe(7);
    expect(c.detail('broken', true).errorCode).toBe('FLAG_NOT_FOUND');
    expect(changes.map((k) => [...k].sort())).toEqual([['broken', 'checkout', 'fresh']]);

    // Next time it starts from the merged answer, at the new version.
    await refresh(c);
    expect(query(server.urls[2])).toMatch(/^\?since=2&base=[0-9a-f]{64}$/);
    expect(c.deltas).toBe(2);
    expect(changes).toHaveLength(1);
  });

  it('asks again in full, in the same refresh, when the merged answer fails its checksum', async () => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server);
    await c.ready();
    server.publish(flags(true));
    server.state.mode = 'bad-checksum';
    await refresh(c);
    expect(server.urls.map(query)).toEqual(['', `?since=1&base=${checksumOf(flags(false))}`, '']);
    expect(c.resyncs).toBe(1);
    expect(c.deltas).toBe(0);
    expect(c.boolVariation('checkout', false)).toBe(true);
    // The full answer is verified, so deltas resume from it.
    server.state.mode = 'ok';
    await refresh(c);
    expect(query(server.urls[3])).toBe(`?since=2&base=${checksumOf(flags(true))}`);
    expect(c.deltas).toBe(1);
  });

  it.each([
    ['another starting version', { from: 9 }],
    ['a version that is not an integer', { version: 2.5 }],
    ['changed that is not an object', { changed: [] }],
    ['an entry that is not an object', { changed: { checkout: true } }],
    ['an entry without a reason', { changed: { checkout: { value: true } } }],
    ['a bad flag key', { changed: { 'bad key': { reason: 'DEFAULT' } } }],
    ['removed that is not a list', { removed: 'checkout' }],
    ['removing a flag it never had', { removed: ['nope'] }],
    ['removing something that is not a key', { removed: [42] }],
  ])('refuses a delta with %s and asks in full', async (_name, patch) => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server);
    await c.ready();
    server.publish(flags(true));
    server.state.mode = patch;
    await refresh(c);
    expect(server.urls.map(query)[2]).toBe('');
    expect(c.resyncs).toBe(1);
    expect(c.boolVariation('checkout', false)).toBe(true);
  });

  it('keeps its values when the full answer after a bad delta fails too', async () => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server, { retryMs: { initial: 60_000, max: 60_000 } });
    await c.ready();
    server.publish(flags(true));
    server.state.mode = 'bad-checksum';
    const real = server.fetch;
    let n = 0;
    (c as unknown as { o: { fetch: typeof fetch } }).o.fetch = (async (url: string) => {
      if (++n === 2) throw new TypeError('network down');
      return real(url);
    }) as typeof fetch;
    await refresh(c);
    expect(c.resyncs).toBe(1);
    expect(c.boolVariation('checkout', true)).toBe(false);
  });

  it('takes a full answer to a delta request whole', async () => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server);
    await c.ready();
    server.publish(flags(true));
    server.state.mode = 'full';
    await refresh(c);
    expect(server.urls).toHaveLength(2);
    expect(query(server.urls[1])).not.toBe('');
    expect(c.deltas).toBe(0);
    expect(c.boolVariation('checkout', false)).toBe(true);
  });

  it('asks in full for another context, and after starting from bootstrap values', async () => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server, {
      bootstrap: { version: 1, contextKey: 'alice', flags: flags(false) },
    });
    await vi.waitFor(() => {
      expect(server.urls).toHaveLength(1);
    });
    expect(query(server.urls[0])).toBe('');
    await c.identify({ key: 'bob' });
    expect(query(server.urls[1])).toBe('');
    await c.identify({ key: 'bob', plan: 'pro' });
    expect(query(server.urls[2])).toBe('');
    await c.identify({ plan: 'pro', key: 'bob' });
    expect(query(server.urls[3])).toMatch(/^\?since=1&base=/);
  });

  it('never asks for deltas without WebCrypto, since it could not verify them', async () => {
    const server = deltaServer(flags(false));
    const c = deltaClient(server, { subtle: undefined });
    (c as unknown as { o: { subtle: undefined } }).o.subtle = undefined;
    await c.ready();
    server.publish(flags(true));
    await refresh(c);
    expect(server.urls.map(query)).toEqual(['', '']);
    expect(c.boolVariation('checkout', false)).toBe(true);
  });
});
