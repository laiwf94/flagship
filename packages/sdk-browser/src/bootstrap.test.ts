import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserClient, type Bootstrap, type BrowserClientOptions } from './client.js';

const clients: BrowserClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
});

interface Sent {
  events?: { flag: string; variant: string; count: number }[];
  exposures?: { flag: string; variant: string; key: string }[];
}

/** A server whose /evaluate answer is `answer` (or never arrives) and which keeps posted events. */
function server(answer: unknown) {
  const sent: Sent[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/sdk/v1/events')) {
      sent.push(JSON.parse(init?.body as string) as Sent);
      return new Response('{}', { status: 202 });
    }
    if (url.endsWith('/sdk/v1/contexts')) return new Response('{}', { status: 202 });
    await gate;
    return new Response(JSON.stringify(answer), { status: 200 });
  });
  return { sent, release, fetch: fetchFn as unknown as typeof fetch };
}

function make(options: Partial<BrowserClientOptions>): BrowserClient {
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

const boot: Bootstrap = {
  version: 3,
  contextKey: 'alice',
  flags: {
    checkout: { value: true, variant: 'on', reason: 'SPLIT' },
    banner: { value: 'Hi', variant: 'a', reason: 'DEFAULT' },
    broken: { reason: 'ERROR', errorCode: 'PREREQUISITE_CYCLE' },
  },
};

describe('bootstrap', () => {
  it('serves bootstrap values before the first answer arrives', async () => {
    const s = server({ version: 3, flags: boot.flags });
    const c = make({ bootstrap: boot, fetch: s.fetch });
    expect(await c.ready(0)).toBe(true);
    expect(c.boolVariation('checkout', false)).toBe(true);
    expect(c.detail('banner', 'x')).toEqual({ value: 'Hi', variant: 'a', reason: 'DEFAULT' });
    expect(c.detail('broken', 1)).toEqual({
      value: 1,
      reason: 'ERROR',
      errorCode: 'PREREQUISITE_CYCLE',
    });
    expect(c.detail('missing', 1).errorCode).toBe('FLAG_NOT_FOUND');
    s.release();
  });

  it('tells listeners only about the flags the first answer changes', async () => {
    const s = server({
      version: 4,
      flags: { ...boot.flags, banner: { value: 'Hello', variant: 'b', reason: 'DEFAULT' } },
    });
    const c = make({ bootstrap: boot, fetch: s.fetch });
    const changed: string[][] = [];
    c.on((keys) => changed.push(keys));
    s.release();
    await vi.waitFor(() => {
      expect(changed).toEqual([['banner']]);
    });
    expect(c.stringVariation('banner', '')).toBe('Hello');
  });

  it("ignores another user's values", () => {
    const s = server({ version: 3, flags: {} });
    const c = make({ bootstrap: { ...boot, contextKey: 'bob' }, fetch: s.fetch });
    expect(c.detail('checkout', false)).toEqual({
      value: false,
      reason: 'ERROR',
      errorCode: 'PROVIDER_NOT_READY',
    });
  });

  it('matches values made for a multi-kind context by its canonical key', async () => {
    const s = server({ version: 3, flags: boot.flags });
    const context = { kind: 'multi' as const, user: { key: 'u1' }, organization: { key: 'acme' } };
    const c = make({
      context,
      bootstrap: { ...boot, contextKey: 'organization:acme:user:u1' },
      fetch: s.fetch,
    });
    expect(await c.ready(0)).toBe(true);
    const other = make({
      context,
      bootstrap: { ...boot, contextKey: 'u1' },
      fetch: s.fetch,
    });
    expect(await other.ready(0)).toBe(false);
    s.release();
  });

  it('copies the values, so later edits by the caller do not leak in', () => {
    const s = server({ version: 3, flags: {} });
    const flags = { list: { value: [1, 2], variant: 'a', reason: 'DEFAULT' } };
    const c = make({ bootstrap: { version: 1, flags }, fetch: s.fetch });
    flags.list.value.push(3);
    expect(c.jsonVariation('list', [])).toEqual([1, 2]);
  });

  it('rejects what is not a bootstrap', () => {
    const bad: unknown[] = [
      null,
      [],
      { version: 1.5, flags: {} },
      { version: 1, contextKey: 7, flags: {} },
      { version: 1, flags: [] },
      { version: 1, flags: { 'bad key': { reason: 'DEFAULT' } } },
      { version: 1, flags: { a: 'on' } },
      { version: 1, flags: { a: { value: true } } },
      { version: 1, flags: { a: { value: () => 1, reason: 'DEFAULT' } } },
      { version: 1, flags: { a: { value: true, variant: 1, reason: 'DEFAULT' } } },
    ];
    for (const b of bad) {
      expect(() => make({ bootstrap: b as Bootstrap }), JSON.stringify(b)).toThrow(TypeError);
    }
    expect(
      () => new BrowserClient({ offline: {}, context: { key: 'a' }, bootstrap: boot }),
    ).toThrow(/one or the other/);
  });

  it('serves keys named like Object.prototype members as ordinary flags', () => {
    const s = server({ version: 3, flags: {} });
    const flags = JSON.parse('{"constructor":{"value":true,"variant":"on","reason":"DEFAULT"}}');
    const c = make({ bootstrap: { version: 1, flags }, fetch: s.fetch });
    expect(c.boolVariation('constructor', false)).toBe(true);
    expect(c.detail('toString', false).errorCode).toBe('FLAG_NOT_FOUND');
  });
});

describe('peek and expose', () => {
  it('peek records nothing; expose records once per call, first exposures once per user', async () => {
    const s = server({ version: 3, flags: boot.flags });
    const c = make({ bootstrap: boot, fetch: s.fetch });
    expect(c.peek('checkout', false)).toEqual({ value: true, variant: 'on', reason: 'SPLIT' });
    await c.flush();
    expect(s.sent).toEqual([]);
    c.expose('checkout');
    c.expose('checkout');
    c.expose('banner');
    c.expose('broken');
    c.expose('missing');
    await c.flush();
    expect(s.sent).toEqual([
      {
        events: [
          { flag: 'checkout', variant: 'on', count: 2 },
          { flag: 'banner', variant: 'a', count: 1 },
        ],
        exposures: [expect.objectContaining({ flag: 'checkout', variant: 'on', key: 'alice' })],
      },
    ]);
    s.release();
  });

  it('detail still records what it serves', async () => {
    const s = server({ version: 3, flags: boot.flags });
    const c = make({ bootstrap: boot, fetch: s.fetch });
    c.detail('banner', '');
    c.detail('banner', 0, (v) => typeof v === 'number');
    await c.flush();
    expect(s.sent).toEqual([{ events: [{ flag: 'banner', variant: 'a', count: 1 }] }]);
    s.release();
  });

  it('records nothing before values load, or for an overridden flag', async () => {
    const s = server({ version: 3, protected: false, flags: boot.flags });
    const c = make({ fetch: s.fetch, overrides: { banner: 'Yo' } });
    c.expose('banner');
    s.release();
    await c.ready();
    await vi.waitFor(() => {
      expect(c.overridesActive).toBe(true);
    });
    c.expose('banner');
    expect(c.peek('banner', '')).toEqual({ value: 'Yo', reason: 'OVERRIDE' });
    await c.flush();
    expect(s.sent).toEqual([]);
  });
});
