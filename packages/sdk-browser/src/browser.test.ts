import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogReport } from './catalog.js';
import { canonicalJson, sha256Hex } from './checksum.js';
import {
  BrowserClient,
  SDK_VERSION,
  browserRuntime,
  contextKey,
  createClient,
  heartbeatInterval,
  type Context,
  type ContextAttributes,
} from './client.js';

type Flags = Record<
  string,
  { value?: unknown; variant?: string; reason: string; errorCode?: string }
>;

class FakeEventSource {
  static last: FakeEventSource | undefined;
  readonly listeners = new Map<string, ((e: MessageEvent<string>) => void)[]>();
  closed = false;
  readyState = 1;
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

interface Beat {
  id: string;
  sdk: string;
  version: string;
  runtime?: string;
  connection: string;
  rulesetVersion: number | null;
  startedAt: number;
}

/**
 * A fake server: answers /evaluate from `answer(context)`, records /events
 * posts, and records heartbeats apart from `fetch`, so tests that count
 * requests count only evaluations and events.
 */
function fakeServer(
  answer: (
    ctx: ContextAttributes,
  ) => { version: number; flags: Flags; checksum?: string } | 'fail' | number,
) {
  const events: unknown[] = [];
  const bodies: Record<string, unknown[]>[] = [];
  const heartbeats: { authorization: string | undefined; instances: Beat[] }[] = [];
  const contexts: CatalogReport[] = [];
  const state: {
    eventsStatus: number;
    heartbeatStatus: number;
    heartbeatInterval: number | undefined;
    /** What catalog reports are answered with; a Retry-After of 30 s goes with 429. */
    contextsStatus: number;
  } = { eventsStatus: 202, heartbeatStatus: 202, heartbeatInterval: 60, contextsStatus: 202 };
  const pending: (() => void)[] = [];
  let hold = false;
  const calls = vi.fn(async (url: string, init?: RequestInit) => {
    const u = url;
    const body = JSON.parse(init?.body as string) as { context?: Context; events?: unknown[] };
    if (u.endsWith('/sdk/v1/events')) {
      if (state.eventsStatus !== 202) return new Response('{}', { status: state.eventsStatus });
      events.push(...(body.events ?? []));
      bodies.push(body as Record<string, unknown[]>);
      return new Response('{}', { status: 202 });
    }
    if (hold) await new Promise<void>((r) => pending.push(r));
    const a = answer(body.context as ContextAttributes);
    if (a === 'fail') throw new TypeError('network down');
    if (typeof a === 'number') return new Response('{}', { status: a });
    return new Response(JSON.stringify(a), { status: 200 });
  });
  const route = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/sdk/v1/contexts')) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers['authorization'] !== 'Bearer fsc_test')
        return new Response('{}', { status: 401 });
      if (state.contextsStatus !== 202) {
        const h: Record<string, string> =
          state.contextsStatus === 429 ? { 'retry-after': '30' } : {};
        return new Response('{}', { status: state.contextsStatus, headers: h });
      }
      contexts.push(JSON.parse(init?.body as string) as CatalogReport);
      return new Response('{"accepted":1}', { status: 202 });
    }
    if (!url.endsWith('/sdk/v1/heartbeat')) return calls(url, init);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(init?.body as string) as { instances: Beat[] };
    heartbeats.push({ authorization: headers['authorization'], instances: body.instances });
    if (state.heartbeatStatus !== 202) return new Response('{}', { status: state.heartbeatStatus });
    return new Response(
      JSON.stringify({ accepted: body.instances.length, intervalSeconds: state.heartbeatInterval }),
      { status: 202 },
    );
  };
  return {
    fetch: route as unknown as typeof fetch,
    /** Every request but heartbeats and catalog reports. */
    calls,
    events,
    contexts,
    bodies,
    heartbeats,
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
    expect(server.calls).toHaveBeenCalledTimes(1);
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
    // The catalog report the server never took goes too.
    expect(beacons).toEqual([
      'https://flags.example/sdk/v1/events?key=fsc_test',
      'https://flags.example/sdk/v1/contexts?key=fsc_test',
    ]);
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
    // A refused events beacon keeps the catalog report back too; then both go.
    await vi.waitFor(() => {
      expect(sent).toHaveLength(3);
    });
    expect(sent[1]?.url).toBe('https://flags.example/sdk/v1/events?key=fsc_test');
    expect(JSON.parse(sent[1]?.body ?? '')).toEqual({
      events: [{ flag: 'checkout', variant: 'on', count: 1 }],
    });
    expect(sent[2]?.url).toBe('https://flags.example/sdk/v1/contexts?key=fsc_test');
    expect(JSON.parse(sent[2]?.body ?? '')).toEqual({
      kinds: [{ kind: 'user', attributes: [{ name: 'key', types: ['string'] }] }],
    });
    c.close();
    c.close();
    expect(FakeEventSource.last?.closed).toBe(true);
    c.boolVariation('checkout', false);
    expect(sent).toHaveLength(3);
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

  it('identifies a multi-kind context in events by its canonical key', async () => {
    const server = fakeServer(() => ({ version: 1, flags: splitFlags('on') }));
    const c = make(server, {
      context: { kind: 'multi', user: { key: 'alice' }, device: { key: 'd%1' } },
    });
    await c.ready();
    c.boolVariation('exp', false);
    expect(c.track('purchase')).toBe(true);
    await c.identify({ kind: 'multi', user: { key: '' } });
    expect(c.track('purchase')).toBe(false);
    await c.flush();
    const sent = server.bodies.flatMap((b) => [
      ...((b.exposures ?? []) as { key: string }[]),
      ...((b.conversions ?? []) as { key: string }[]),
    ]);
    expect(sent.map((e) => e.key)).toEqual(['device:d%251:user:alice', 'device:d%251:user:alice']);
  });

  it('computes the canonical key as the core does', () => {
    expect(contextKey({ key: 'alice' })).toBe('alice');
    expect(contextKey({ key: 'alice', kind: 'multi' })).toBe('alice');
    expect(contextKey({ kind: 'multi', user: { key: 'alice' } })).toBe('alice');
    expect(contextKey({ kind: 'multi', user: { key: 'u:1' }, organization: { key: 'acme' } })).toBe(
      'organization:acme:user:u%3A1',
    );
    expect(contextKey({ key: '' })).toBeUndefined();
    expect(contextKey({ kind: 'multi' })).toBeUndefined();
    expect(contextKey({ kind: 'multi', user: { key: '' } })).toBeUndefined();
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
    // Events, and the context catalog.
    expect(beacon).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
});

describe('the context catalog', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the kinds and attributes of each context with the flush, private ones without values', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server, {
      context: {
        kind: 'multi',
        user: { key: 'u1', plan: 'pro', email: 'a@example.com', privateAttributes: ['email'] },
        organization: { key: 'acme', seats: 250, phone: '555-0100' },
      },
      privateAttributes: ['phone'],
    });
    await c.ready();
    await c.flush();
    expect(server.contexts).toEqual([
      {
        kinds: [
          {
            kind: 'user',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'plan', types: ['string'], samples: ['pro'] },
              { name: 'email', types: ['string'], private: true },
            ],
          },
          {
            kind: 'organization',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'seats', types: ['number'], samples: [250] },
              { name: 'phone', types: ['string'], private: true },
            ],
          },
        ],
      },
    ]);
    for (const secret of ['a@example.com', '555-0100', 'u1', 'acme']) {
      expect(JSON.stringify(server.contexts)).not.toContain(secret);
    }
    // Nothing new: no request.
    await c.flush();
    expect(server.contexts).toHaveLength(1);
    await c.identify({ key: 'u2', plan: 'free', beta: true });
    await c.flush();
    expect(server.contexts[1]).toEqual({
      kinds: [
        {
          kind: 'user',
          attributes: [
            { name: 'plan', types: ['string'], samples: ['free'] },
            { name: 'beta', types: ['boolean'], samples: [true] },
          ],
        },
      ],
    });
  });

  it('names attributes only with allAttributesPrivate, and sends nothing when off or offline', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server, {
      context: { key: 'u1', country: 'NZ' },
      allAttributesPrivate: true,
    });
    await c.flush();
    expect(server.contexts).toEqual([
      {
        kinds: [
          {
            kind: 'user',
            attributes: [
              { name: 'key', types: ['string'] },
              { name: 'country', types: ['string'], private: true },
            ],
          },
        ],
      },
    ]);
    const off = make(server, { sendContextCatalog: false });
    await off.flush();
    const beacons: string[] = [];
    const offline = new BrowserClient({
      context: { key: 'u1', plan: 'pro' },
      offline: {},
      sendBeacon: (url) => beacons.push(url) > 0,
    });
    clients.push(offline);
    await offline.flush();
    offline.close();
    expect(server.contexts).toHaveLength(1);
    expect(beacons).toEqual([]);
  });

  it('keeps a report the server could not take, honouring Retry-After, and drops one it refuses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server, { context: { key: 'u1', plan: 'pro' } });
    await c.ready();
    server.state.contextsStatus = 429;
    await c.flush();
    // The server asked for 30 s: flushes before then send nothing.
    server.state.contextsStatus = 202;
    vi.advanceTimersByTime(29_000);
    await c.flush();
    expect(server.contexts).toEqual([]);
    vi.advanceTimersByTime(1000);
    server.state.contextsStatus = 503;
    await c.flush();
    expect(server.contexts).toEqual([]);
    server.state.contextsStatus = 202;
    const fetch = (c as unknown as { o: { fetch: typeof globalThis.fetch } }).o;
    const real = fetch.fetch;
    fetch.fetch = vi.fn(async () => {
      throw new TypeError('offline');
    });
    await c.flush();
    fetch.fetch = real;
    await c.flush();
    expect(server.contexts).toHaveLength(1);
    expect(server.contexts[0]?.kinds[0]?.attributes).toHaveLength(2);
    // A refusal would be refused again: the report counts as sent.
    server.state.contextsStatus = 400;
    await c.identify({ key: 'u2', region: 'eu' });
    await c.flush();
    server.state.contextsStatus = 202;
    await c.flush();
    expect(server.contexts).toHaveLength(1);
  });

  it('stops against a server without the endpoint, and offers everything again after a day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server, { context: { key: 'u1', plan: 'pro' } });
    await c.ready();
    await c.flush();
    expect(server.contexts).toHaveLength(1);
    vi.advanceTimersByTime(86_400_000);
    await c.flush();
    expect(server.contexts[1]).toEqual(server.contexts[0]);

    const old = make(server, { context: { key: 'u1', plan: 'pro' } });
    server.state.contextsStatus = 404;
    await old.flush();
    server.state.contextsStatus = 202;
    await old.identify({ key: 'u2', region: 'eu' });
    await old.flush();
    const beacons: string[] = [];
    (old as unknown as { o: { sendBeacon: (u: string) => boolean } }).o.sendBeacon = (u) =>
      beacons.push(u) > 0;
    old.close();
    expect(server.contexts).toHaveLength(2);
    expect(beacons).toEqual([]);
  });

  it('keeps a report the browser would not queue as a beacon', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const urls: string[] = [];
    const c = make(server, {
      context: { key: 'u1', plan: 'pro' },
      sendBeacon: (url) => {
        urls.push(url);
        return !url.includes('/contexts');
      },
    });
    await c.ready();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(urls).toEqual(['https://flags.example/sdk/v1/contexts?key=fsc_test']);
    await c.flush();
    expect(server.contexts[0]?.kinds[0]?.attributes.map((a) => a.name)).toEqual(['key', 'plan']);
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
    const calls = server.calls.mock.calls;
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
      if (url.endsWith('/sdk/v1/heartbeat')) return Response.json({ accepted: 1 }, { status: 202 });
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
      if (url.endsWith('/sdk/v1/heartbeat')) return real(url);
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

describe('heartbeats', () => {
  it('reports the client with its first answer, and keeps the interval the server asks for', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const server = fakeServer(() => ({ version: 7, flags: flags(true) }));
      server.state.heartbeatInterval = 20;
      const c = make(server, { heartbeatMs: 300_000 });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => {
        expect(c.heartbeats).toBe(1);
      });
      expect(server.heartbeats).toEqual([
        {
          authorization: 'Bearer fsc_test',
          instances: [
            {
              id: c.instanceId,
              sdk: 'browser',
              version: SDK_VERSION,
              runtime: browserRuntime(navigator.userAgent),
              connection: 'stream',
              rulesetVersion: 7,
              startedAt: expect.any(Number) as number,
            },
          ],
        },
      ]);
      // The id passes the server's check: 8 to 64 letters, digits, - or _.
      expect(c.instanceId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      // The server asked for 20 s, not the 300 s configured.
      await vi.advanceTimersByTimeAsync(19_000);
      expect(server.heartbeats).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => {
        expect(c.heartbeats).toBe(2);
      });
      // Without an interval in the answer, the configured one applies.
      server.state.heartbeatInterval = undefined;
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => {
        expect(c.heartbeats).toBe(3);
      });
      await vi.advanceTimersByTimeAsync(299_000);
      expect(server.heartbeats).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => {
        expect(c.heartbeats).toBe(4);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('says it is not streaming when the stream is down or off', async () => {
    const server = fakeServer(() => ({ version: 3, flags: flags(true) }));
    const c = make(server, { streaming: false });
    await vi.waitFor(() => {
      expect(c.heartbeats).toBe(1);
    });
    expect(server.heartbeats[0]?.instances[0]?.connection).toBe('poll');

    const other = fakeServer(() => ({ version: 3, flags: flags(true) }));
    const d = make(other);
    (FakeEventSource.last as FakeEventSource).readyState = 0;
    await vi.waitFor(() => {
      expect(d.heartbeats).toBe(1);
    });
    expect(other.heartbeats[0]?.instances[0]?.connection).toBe('poll');
  });

  it('beats without a version when no answer arrives, and keeps beating through failures', async () => {
    const server = fakeServer(() => 'fail');
    server.state.heartbeatStatus = 503;
    const c = make(server, { heartbeatMs: 20, streaming: false });
    await vi.waitFor(() => {
      expect(server.heartbeats.length).toBeGreaterThanOrEqual(2);
    });
    expect(c.heartbeats).toBe(0);
    expect(server.heartbeats[0]?.instances[0]?.rulesetVersion).toBeNull();
    server.state.heartbeatStatus = 202;
    await vi.waitFor(() => {
      expect(c.heartbeats).toBeGreaterThanOrEqual(1);
    });
  });

  it('survives a network error', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    // Without an interval in the answer, beats keep the configured 20 ms.
    server.state.heartbeatInterval = undefined;
    const c = make(server, { heartbeatMs: 20 });
    await c.ready();
    const real = server.fetch;
    let failed = 0;
    (c as unknown as { o: { fetch: typeof fetch } }).o.fetch = (async (
      url: string,
      init?: RequestInit,
    ) => {
      if (url.endsWith('/sdk/v1/heartbeat') && failed++ < 2) throw new TypeError('network down');
      return real(url, init);
    }) as typeof fetch;
    await vi.waitFor(() => {
      expect(failed).toBeGreaterThanOrEqual(3);
    });
    await vi.waitFor(() => {
      expect(c.heartbeats).toBeGreaterThanOrEqual(2);
    });
  });

  it('sends none when turned off, and stops at close', async () => {
    const server = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const c = make(server, { sendHeartbeats: false, heartbeatMs: 10 });
    await c.ready();
    await new Promise((r) => setTimeout(r, 60));
    expect(server.heartbeats).toEqual([]);

    const other = fakeServer(() => ({ version: 1, flags: flags(true) }));
    const d = make(other, { heartbeatMs: 20 });
    await vi.waitFor(() => {
      expect(d.heartbeats).toBe(1);
    });
    d.close();
    const after = other.heartbeats.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(other.heartbeats).toHaveLength(after);
  });

  it('carries the version in package.json', () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as {
      version: string;
    };
    expect(SDK_VERSION).toBe(pkg.version);
  });
});

describe('heartbeatInterval', () => {
  it('holds the answer to 10 s to 1 h and falls back without one', () => {
    expect(heartbeatInterval({ intervalSeconds: 60 }, 5)).toBe(60_000);
    expect(heartbeatInterval({ intervalSeconds: 1 }, 5)).toBe(10_000);
    expect(heartbeatInterval({ intervalSeconds: 7200 }, 5)).toBe(3_600_000);
    expect(heartbeatInterval({ intervalSeconds: Number.NaN }, 5)).toBe(5);
    expect(heartbeatInterval({ intervalSeconds: '60' }, 5)).toBe(5);
    expect(heartbeatInterval(null, 5)).toBe(5);
    expect(heartbeatInterval([], 5)).toBe(5);
  });
});

describe('browserRuntime', () => {
  it('names the browser and its major version only', () => {
    const ua = {
      chrome:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36',
      edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.70',
      opera:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0',
      samsung:
        'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36',
      firefox:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0',
      firefoxIos:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
      chromeIos:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
      safari:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      safariIos:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    };
    expect(browserRuntime(ua.chrome)).toBe('chrome 131');
    expect(browserRuntime(ua.edge)).toBe('edge 131');
    expect(browserRuntime(ua.opera)).toBe('opera 115');
    expect(browserRuntime(ua.samsung)).toBe('samsung 27');
    expect(browserRuntime(ua.firefox)).toBe('firefox 133');
    expect(browserRuntime(ua.firefoxIos)).toBe('firefox 133');
    expect(browserRuntime(ua.chromeIos)).toBe('chrome 131');
    expect(browserRuntime(ua.safari)).toBe('safari 18');
    expect(browserRuntime(ua.safariIos)).toBe('safari 18');
    expect(browserRuntime('curl/8.5.0')).toBeUndefined();
    expect(browserRuntime(undefined)).toBeUndefined();
  });
});
