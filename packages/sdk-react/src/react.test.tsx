import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserClient, type Bootstrap, type Value } from '@flagship/browser';
import type { Flag, Ruleset } from '@flagship/core';
import { FlagshipClient, serializeBootstrap } from '@flagship/node';
import { act, cleanup, render } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  FlagshipProvider,
  useFlag,
  useFlagDetail,
  useFlags,
  useFlagship,
  type FlagSource,
} from './index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clients: BrowserClient[] = [];
afterEach(() => {
  cleanup();
  for (const c of clients.splice(0)) c.close();
  document.body.innerHTML = '';
});

function offline(values: Record<string, Value>): BrowserClient {
  const c = new BrowserClient({ offline: values, context: { key: 'alice' } });
  clients.push(c);
  return c;
}

/** Counts its renders in `renders[name]` and shows one flag. */
function counter(renders: Record<string, number>) {
  return function Show({ name, fallback }: { name: string; fallback: Value }) {
    renders[name] = (renders[name] ?? 0) + 1;
    const v = useFlag(name, fallback);
    return <span data-flag={name}>{JSON.stringify(v)}</span>;
  };
}

function text(root: ParentNode, name: string): string | null | undefined {
  return root.querySelector(`[data-flag="${name}"]`)?.textContent;
}

describe('useFlag', () => {
  it('re-renders only the components whose flags changed', async () => {
    const c = offline({ checkout: true, banner: 'Hi', limits: { n: 1 } });
    const renders: Record<string, number> = {};
    const Show = counter(renders);
    const view = render(
      <FlagshipProvider client={c}>
        <Show name="checkout" fallback={false} />
        <Show name="banner" fallback="" />
        <Show name="limits" fallback={{}} />
      </FlagshipProvider>,
    );
    expect(text(view.container, 'banner')).toBe('"Hi"');
    expect(renders).toEqual({ checkout: 1, banner: 1, limits: 1 });

    act(() => {
      c.setOverrides({ banner: 'Hello' });
    });
    expect(text(view.container, 'banner')).toBe('"Hello"');
    expect(renders).toEqual({ checkout: 1, banner: 2, limits: 1 });

    // An equal object under a new identity is not a change.
    act(() => {
      c.setOverrides({ banner: 'Hello', limits: { n: 1 } });
    });
    expect(renders).toEqual({ checkout: 1, banner: 2, limits: 1 });

    act(() => {
      c.setOverrides({ limits: { n: 2 } });
    });
    expect(text(view.container, 'limits')).toBe('{"n":2}');
    expect(text(view.container, 'banner')).toBe('"Hi"');
    expect(renders).toEqual({ checkout: 1, banner: 3, limits: 2 });
  });

  it('serves the fallback for a missing flag or another type', () => {
    const c = offline({ checkout: true });
    function Probe() {
      const missing = useFlag('missing', 'none');
      const wrongType = useFlag('checkout', 3);
      const d = useFlagDetail('checkout', 'x');
      const ok = useFlagDetail('checkout', false);
      return <p>{JSON.stringify([missing, wrongType, d, ok])}</p>;
    }
    const view = render(
      <FlagshipProvider client={c}>
        <Probe />
      </FlagshipProvider>,
    );
    expect(JSON.parse(view.container.textContent)).toEqual([
      'none',
      3,
      { value: 'x', reason: 'ERROR', errorCode: 'TYPE_MISMATCH' },
      { value: true, reason: 'OFFLINE' },
    ]);
  });

  it('needs a provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Bare() {
      return <>{String(useFlag('a', false))}</>;
    }
    expect(() => render(<Bare />)).toThrow(/FlagshipProvider/);
    vi.restoreAllMocks();
  });

  it('follows the client under StrictMode, and catches changes made before it subscribed', () => {
    const c = offline({ banner: 'Hi' });
    const renders: Record<string, number> = {};
    const Show = counter(renders);
    function Early() {
      // A change during the first render, before any effect has subscribed.
      const [done, setDone] = useState(false);
      if (!done) {
        c.setOverrides({ banner: 'Early' });
        setDone(true);
      }
      return null;
    }
    const view = render(
      <StrictMode>
        <FlagshipProvider client={c}>
          <Show name="banner" fallback="" />
          <Early />
        </FlagshipProvider>
      </StrictMode>,
    );
    expect(text(view.container, 'banner')).toBe('"Early"');
    act(() => {
      c.setOverrides({ banner: 'Later' });
    });
    expect(text(view.container, 'banner')).toBe('"Later"');
    view.unmount();
    // Unmounted: the provider no longer listens.
    c.setOverrides({ banner: 'Gone' });
  });
});

describe('useFlags', () => {
  it('returns the listed flags and re-renders only when one of them changes', () => {
    const c = offline({ a: 1, b: 2, c: 3 });
    let renders = 0;
    function List() {
      renders++;
      const v = useFlags(['a', 'b', 'missing', 'a']);
      return <p>{JSON.stringify(v)}</p>;
    }
    const view = render(
      <FlagshipProvider client={c}>
        <List />
      </FlagshipProvider>,
    );
    expect(JSON.parse(view.container.textContent)).toEqual({ a: 1, b: 2 });
    act(() => {
      c.setOverrides({ c: 30 });
    });
    expect(renders).toBe(1);
    act(() => {
      c.setOverrides({ c: 30, b: 20 });
    });
    expect(JSON.parse(view.container.textContent)).toEqual({ a: 1, b: 20 });
    expect(renders).toBe(2);
  });

  it('returns every flag with no keys, and re-renders on any change', () => {
    const c = offline({ a: 1, b: 2 });
    function All() {
      return <p>{JSON.stringify(useFlags())}</p>;
    }
    const view = render(
      <FlagshipProvider client={c}>
        <All />
      </FlagshipProvider>,
    );
    expect(JSON.parse(view.container.textContent)).toEqual({ a: 1, b: 2 });
    act(() => {
      c.setOverrides({ z: true });
    });
    expect(JSON.parse(view.container.textContent)).toEqual({ a: 1, b: 2, z: true });
  });
});

describe('exposures', () => {
  it('records one exposure when a value is shown and one each time it changes', () => {
    const c = offline({ banner: 'Hi', other: 1 });
    const expose = vi.spyOn(c, 'expose');
    const peek = vi.spyOn(c, 'peek');
    let bump: () => void = () => undefined;
    function Show() {
      const [n, setN] = useState(0);
      bump = () => {
        setN(n + 1);
      };
      return (
        <>
          {useFlag('banner', '')}
          {useFlag('missing', '')}
          {JSON.stringify(useFlags(['other']))}
          {n}
        </>
      );
    }
    render(
      <FlagshipProvider client={c}>
        <Show />
      </FlagshipProvider>,
    );
    expect(expose.mock.calls).toEqual([['banner'], ['other']]);
    act(() => {
      bump();
    });
    act(() => {
      bump();
    });
    expect(expose).toHaveBeenCalledTimes(2);
    act(() => {
      c.setOverrides({ banner: 'Hello' });
    });
    expect(expose.mock.calls).toEqual([['banner'], ['other'], ['banner']]);
    // Values are cached: renders read the client once per change, not once per render.
    expect(peek.mock.calls.filter(([k]) => k === 'banner').length).toBeLessThanOrEqual(3);
  });

  it('hands out the client for track()', () => {
    const c = offline({});
    let got: FlagSource | undefined;
    function Grab() {
      got = useFlagship();
      return null;
    }
    render(
      <FlagshipProvider client={c}>
        <Grab />
      </FlagshipProvider>,
    );
    expect(got).toBe(c);
  });
});

const rulesetDir = mkdtempSync(join(tmpdir(), 'flagship-react-'));
afterAll(() => {
  rmSync(rulesetDir, { recursive: true, force: true });
});

function flag(key: string, extra: Partial<Flag>): Flag {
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
    clientSide: true,
    version: 1,
    ...extra,
  };
}

/** What a Node server would embed in the page for `contextKey`, made by @flagship/node. */
async function serverBootstrap(contextKey: string): Promise<{ boot: Bootstrap; json: string }> {
  const rs: Ruleset = {
    environment: 'development',
    version: 4,
    flags: {
      checkout: flag('checkout', {
        fallthrough: {
          rollout: {
            variants: [
              { variant: 'on', weight: 50_000 },
              { variant: 'off', weight: 50_000 },
            ],
          },
        },
      }),
      banner: flag('banner', {
        type: 'string',
        variants: [
          { key: 'a', value: 'Hi </script><!--' },
          { key: 'b', value: 'Hello' },
        ],
        offVariant: 'b',
        fallthrough: { variant: 'a' },
      }),
      secret: flag('secret', { clientSide: false }),
    },
    segments: {},
  };
  const path = join(rulesetDir, `${contextKey}.json`);
  writeFileSync(path, JSON.stringify(rs));
  const node = new FlagshipClient({ offlineFile: path, watchFiles: false });
  try {
    const boot = node.bootstrap({ key: contextKey });
    if (boot === undefined) throw new Error('no ruleset');
    return { boot, json: serializeBootstrap(boot) };
  } finally {
    await node.close();
  }
}

/** A fetch whose /evaluate answer waits until `release(answer)`. */
function pendingServer() {
  let release: (answer: unknown) => void = () => undefined;
  const answer = new Promise<unknown>((r) => (release = r));
  const fetchFn = vi.fn(async (url: string) => {
    if (url.endsWith('/sdk/v1/events')) return new Response('{}', { status: 202 });
    return new Response(JSON.stringify(await answer), { status: 200 });
  });
  return { release, fetch: fetchFn as unknown as typeof fetch };
}

/** The markup as the DOM serializes it, for comparing with what hydration left. */
function normalize(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div.innerHTML;
}

describe('server rendering and hydration', () => {
  function App({ renders }: { renders: Record<string, number> }) {
    const Show = counter(renders);
    return (
      <main>
        <Show name="checkout" fallback={false} />
        <Show name="banner" fallback="" />
        <Show name="secret" fallback="server only" />
      </main>
    );
  }

  async function serverRender() {
    const { boot, json } = await serverBootstrap('alice');
    const html = renderToString(
      <FlagshipProvider bootstrap={boot}>
        <App renders={{}} />
      </FlagshipProvider>,
    );
    // As a page would carry it: the markup, and the bootstrap in a JSON script.
    document.body.innerHTML = `<div id="root">${html}</div><script type="application/json" id="flags">${json}</script>`;
    const read = JSON.parse(document.getElementById('flags')!.textContent) as Bootstrap;
    return { boot, read, html };
  }

  async function hydrate(client: BrowserClient | undefined, bootstrap: Bootstrap) {
    const renders: Record<string, number> = {};
    const errors: unknown[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args);
    });
    const root = document.getElementById('root')!;
    await act(async () => {
      hydrateRoot(
        root,
        <FlagshipProvider client={client} bootstrap={bootstrap}>
          <App renders={renders} />
        </FlagshipProvider>,
        {
          onRecoverableError: (e) => errors.push(e),
        },
      );
    });
    consoleError.mockRestore();
    return { root, renders, errors };
  }

  it('renders on the server with the bootstrap values and hydrates without a mismatch or a second render', async () => {
    const { boot, read, html } = await serverRender();
    expect(read).toEqual(boot);
    expect(html).toContain('server only');
    expect(text(document, 'banner')).toBe('"Hi </script><!--"');
    const s = pendingServer();
    const client = new BrowserClient({
      clientKey: 'fsc_test',
      baseUrl: 'https://flags.example',
      context: { key: 'alice' },
      streaming: false,
      bootstrap: read,
      fetch: s.fetch,
    });
    clients.push(client);
    const { root, renders, errors } = await hydrate(client, read);
    expect(errors).toEqual([]);
    expect(renders).toEqual({ checkout: 1, banner: 1, secret: 1 });
    expect(root.innerHTML).toBe(normalize(html));

    // The first live answer changes the banner only.
    await act(async () => {
      s.release({
        version: 5,
        flags: { ...boot.flags, banner: { value: 'Hello', variant: 'b', reason: 'DEFAULT' } },
      });
      await client.ready();
      await vi.waitFor(() => {
        expect(text(root, 'banner')).toBe('"Hello"');
      });
    });
    expect(renders).toEqual({ checkout: 1, banner: 2, secret: 1 });
  });

  it('hydrates with the bootstrap values and then shows live values that differ', async () => {
    const { read, html } = await serverRender();
    const live = offline({ checkout: !read.flags['checkout']!.value, banner: 'Hi </script><!--' });
    const { root, renders, errors } = await hydrate(live, read);
    expect(errors).toEqual([]);
    expect(root.innerHTML).not.toBe(normalize(html));
    expect(text(root, 'checkout')).toBe(JSON.stringify(!read.flags['checkout']!.value));
    expect(renders).toEqual({ checkout: 2, banner: 1, secret: 1 });
  });

  it('renders fallbacks on the server with no bootstrap, and hydrates to match', async () => {
    const html = renderToString(
      <FlagshipProvider>
        <App renders={{}} />
      </FlagshipProvider>,
    );
    expect(html).toContain('false');
    document.body.innerHTML = `<div id="root">${html}</div>`;
    const renders: Record<string, number> = {};
    const errors: unknown[] = [];
    const live = offline({ checkout: true });
    await act(async () => {
      hydrateRoot(
        document.getElementById('root')!,
        <FlagshipProvider client={live}>
          <App renders={renders} />
        </FlagshipProvider>,
        { onRecoverableError: (e) => errors.push(e) },
      );
    });
    expect(errors).toEqual([]);
    expect(text(document, 'checkout')).toBe('true');
  });
});
