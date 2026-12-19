import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserClient, type BrowserClientOptions, type Value } from './client.js';

interface Answer {
  version: number;
  protected?: boolean;
  flags: Record<string, { value?: Value; variant?: string; reason: string }>;
}

/** Answers /evaluate with whatever `state.answer` holds, and counts every request but heartbeats. */
function server(answer: Answer) {
  const state = { answer, requests: 0, events: 0, heartbeats: 0 };
  const fetchFn = vi.fn((url: string) => {
    if (url.endsWith('/sdk/v1/heartbeat')) {
      state.heartbeats++;
      return Promise.resolve(new Response('{"accepted":1}', { status: 202 }));
    }
    state.requests++;
    if (url.endsWith('/sdk/v1/events')) {
      state.events++;
      return Promise.resolve(new Response('{}', { status: 202 }));
    }
    return Promise.resolve(new Response(JSON.stringify(state.answer), { status: 200 }));
  });
  return { state, fetch: fetchFn as unknown as typeof fetch };
}

const flags = (on: boolean): Answer['flags'] => ({
  checkout: { value: on, variant: on ? 'on' : 'off', reason: 'SPLIT' },
  banner: { value: 'Hi', variant: 'a', reason: 'DEFAULT' },
});

const clients: BrowserClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
});

function make(options: Partial<BrowserClientOptions> & { fetch?: typeof fetch }): BrowserClient {
  const c = new BrowserClient({
    clientKey: 'fsc_test',
    baseUrl: 'https://flags.example',
    context: { key: 'alice' },
    streaming: false,
    exposureFlushMs: 60_000,
    ...options,
  });
  clients.push(c);
  return c;
}

describe('overrides', () => {
  it('serves overrides once the server says the environment is not protected', async () => {
    const s = server({ version: 1, protected: false, flags: flags(true) });
    const c = make({
      fetch: s.fetch,
      overrides: { checkout: false, banner: 'Hi', later: [1, 2] },
      warn: () => undefined,
    });
    expect(c.overridesActive).toBe(false);
    expect(c.detail('checkout', true).errorCode).toBe('PROVIDER_NOT_READY');
    await c.ready();
    expect(c.overridesActive).toBe(true);
    expect(c.detail('checkout', true)).toEqual({ value: false, reason: 'OVERRIDE' });
    // The variant is named when the override equals what the server served.
    expect(c.detail('banner', 'x')).toEqual({ value: 'Hi', variant: 'a', reason: 'OVERRIDE' });
    expect(c.jsonVariation('later', null)).toEqual([1, 2]);
    expect(c.numberVariation('checkout', 3)).toBe(3);
    expect(c.all()).toEqual({ checkout: false, banner: 'Hi', later: [1, 2] });
    expect(c.getOverrides()).toEqual({ checkout: false, banner: 'Hi', later: [1, 2] });

    // Overridden flags record no exposures.
    await c.flush();
    expect(s.state.events).toBe(0);
  });

  it('refuses overrides for a protected environment, or a server that does not say', async () => {
    for (const answer of [
      { version: 1, protected: true, flags: flags(true) },
      { version: 1, flags: flags(true) },
    ]) {
      const warnings: string[] = [];
      const s = server(answer);
      const c = make({
        fetch: s.fetch,
        overrides: { checkout: false },
        warn: (m) => warnings.push(m),
      });
      await c.ready();
      expect(c.overridesActive).toBe(false);
      expect(c.detail('checkout', false)).toEqual({ value: true, variant: 'on', reason: 'SPLIT' });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/protected environment/);
      c.setOverrides({ checkout: false, other: 1 });
      expect(warnings).toHaveLength(2);
      expect(c.all()).toEqual({ checkout: true, banner: 'Hi' });
    }
  });

  it('follows the protection the server reports on each refresh', async () => {
    const s = server({ version: 1, protected: false, flags: flags(true) });
    const warnings: string[] = [];
    const c = make({
      fetch: s.fetch,
      overrides: { checkout: false },
      warn: (m) => warnings.push(m),
    });
    await c.ready();
    const changes: string[][] = [];
    c.on((keys) => changes.push(keys));

    s.state.answer = { version: 2, protected: true, flags: flags(true) };
    await c.identify({ key: 'bob' });
    expect(c.boolVariation('checkout', false)).toBe(true);
    expect(changes).toEqual([['checkout']]);
    expect(warnings).toHaveLength(1);

    s.state.answer = { version: 3, protected: false, flags: flags(true) };
    await c.identify({ key: 'bob' });
    expect(c.boolVariation('checkout', true)).toBe(false);
    expect(changes).toEqual([['checkout'], ['checkout']]);
  });

  it('replaces overrides and tells listeners what changed', async () => {
    const s = server({ version: 1, protected: false, flags: flags(true) });
    const c = make({ fetch: s.fetch });
    await c.ready();
    const changes: string[][] = [];
    c.on((keys) => changes.push(keys));
    c.setOverrides({ checkout: false });
    c.setOverrides({ checkout: false });
    c.setOverrides({ banner: 'Yo' });
    expect(changes).toEqual([['checkout'], ['checkout', 'banner']]);
    expect(c.boolVariation('checkout', false)).toBe(true);
    expect(c.stringVariation('banner', 'x')).toBe('Yo');

    // The client keeps its own copy of what it was given.
    const mine: Record<string, Value> = { banner: { a: 1 } };
    c.setOverrides(mine);
    (mine.banner as Record<string, Value>).a = 2;
    expect(c.jsonVariation('banner', null)).toEqual({ a: 1 });
  });

  it('rejects invalid overrides', () => {
    const s = server({ version: 1, flags: {} });
    expect(() => make({ fetch: s.fetch, overrides: { 'bad key': 1 } })).toThrow(/flag key/);
    expect(() => make({ fetch: s.fetch, overrides: { a: Infinity } })).toThrow(/not JSON/);
    expect(() => make({ fetch: s.fetch, overrides: { a: new Map() as unknown as Value } })).toThrow(
      /not JSON/,
    );
    expect(() =>
      make({ fetch: s.fetch, overrides: [] as unknown as Record<string, Value> }),
    ).toThrow(/must map flag keys/);
  });
});

describe('offline', () => {
  it('serves the given values with no key and no network', async () => {
    const s = server({ version: 1, flags: {} });
    const beacon = vi.fn(() => true);
    const c = new BrowserClient({
      context: { key: 'alice' },
      offline: { checkout: true, banner: 'Hello' },
      overrides: { banner: 'Local' },
      fetch: s.fetch,
      sendBeacon: beacon,
    });
    clients.push(c);
    expect(await c.ready(10)).toBe(true);
    expect(c.overridesActive).toBe(true);
    expect(c.detail('checkout', false)).toEqual({ value: true, reason: 'OFFLINE' });
    expect(c.detail('banner', 'x')).toEqual({ value: 'Local', reason: 'OVERRIDE' });
    expect(c.detail('missing', 1).errorCode).toBe('FLAG_NOT_FOUND');
    expect(c.track('purchase')).toBe(false);
    await c.identify({ key: 'bob' });
    expect(c.boolVariation('checkout', false)).toBe(true);
    await c.flush();
    document.dispatchEvent(new Event('visibilitychange'));
    c.close();
    expect(s.state.requests).toBe(0);
    expect(s.state.heartbeats).toBe(0);
    expect(beacon).not.toHaveBeenCalled();
  });

  it('takes no key or server, and checks the values', () => {
    const context = { key: 'a' };
    expect(() => new BrowserClient({ context, offline: {}, clientKey: 'fsc_x' })).toThrow(
      /leave out clientKey/,
    );
    expect(() => new BrowserClient({ context, offline: {}, baseUrl: 'https://x' })).toThrow(
      /leave out clientKey and baseUrl/,
    );
    expect(() => new BrowserClient({ context, offline: { 'no spaces': 1 } })).toThrow(/flag key/);
    expect(() => new BrowserClient({ context, clientKey: 'fsc_x' })).toThrow(/baseUrl is required/);
    expect(() => new BrowserClient({ context, baseUrl: 'https://x' })).toThrow(/client key/);
  });
});
