import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { evaluate, type Flag, type Ruleset } from '@flagship/core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { serializeBootstrap, type Bootstrap } from './bootstrap.js';
import { FlagshipClient } from './client.js';

function flag(key: string, extra: Partial<Flag> = {}): Flag {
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

const rs: Ruleset = {
  environment: 'development',
  version: 9,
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
        { key: 'a', value: '</script><script>alert(1)</script>' },
        { key: 'b', value: 'line\u2028break & <!-- more -->' },
      ],
      offVariant: 'a',
      fallthrough: { variant: 'b' },
    }),
    serverOnly: flag('serverOnly', { clientSide: false }),
  },
  segments: {},
};

const dir = mkdtempSync(join(tmpdir(), 'flagship-sdk-bootstrap-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const open: FlagshipClient[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

function offline(ruleset: Ruleset, options: { overrides?: Record<string, boolean> } = {}) {
  const path = join(dir, `${open.length}-${Math.random()}.json`);
  writeFileSync(path, JSON.stringify(ruleset));
  const c = new FlagshipClient({ offlineFile: path, watchFiles: false, ...options });
  open.push(c);
  return c;
}

describe('bootstrap', () => {
  it('evaluates the client-side flags for a context as the server would answer a browser', () => {
    const c = offline(rs);
    const alice = { key: 'alice', plan: 'pro' };
    const b = c.bootstrap(alice);
    const split = evaluate(rs, 'checkout', alice);
    expect(split.reason).toBe('SPLIT');
    expect(b).toEqual({
      version: 9,
      contextKey: 'alice',
      flags: {
        checkout: {
          value: split.reason === 'ERROR' ? null : split.value,
          variant: split.reason === 'ERROR' ? '' : split.variant,
          reason: 'SPLIT',
        },
        banner: { value: 'line\u2028break & <!-- more -->', variant: 'b', reason: 'DEFAULT' },
      },
    });
    // The field order matches the server's answers, which the browser compares as JSON.
    expect(Object.keys(b!.flags['banner']!)).toEqual(['value', 'variant', 'reason']);
  });

  it('reports a failed evaluation as an error code with no value', () => {
    const b = offline(rs).bootstrap({ key: '' })!;
    expect(b.flags['banner']).toEqual({ reason: 'ERROR', errorCode: 'INVALID_CONTEXT' });
    expect(Object.keys(b.flags).sort()).toEqual(['banner', 'checkout']);
  });

  it('leaves out overrides and records no exposures', async () => {
    const c = offline(rs, { overrides: { checkout: false } });
    expect(c.boolDetail('checkout', { key: 'x' }, true).reason).toBe('OVERRIDE');
    const pending = c as unknown as {
      exposures: Map<string, number>;
      firstExposures: Map<string, unknown>;
    };
    pending.exposures.clear();
    for (const key of ['alice', 'bob', 'carol']) {
      expect(c.bootstrap({ key })!.flags['checkout']).toMatchObject({ reason: 'SPLIT' });
    }
    expect(pending.exposures.size).toBe(0);
    expect(pending.firstExposures.size).toBe(0);
  });

  it('is undefined until a ruleset has loaded', async () => {
    const c = new FlagshipClient({
      sdkKey: `fss_${'x'.repeat(43)}`,
      baseUrl: 'http://127.0.0.1:9',
      streaming: false,
      fetch: () => new Promise<Response>(() => undefined),
    });
    open.push(c);
    expect(c.bootstrap({ key: 'alice' })).toBeUndefined();
  });

  it('keeps a flag named like an Object.prototype member as data', () => {
    const c = offline({ ...rs, flags: { constructor: flag('constructor') } });
    const b = c.bootstrap({ key: 'a' })!;
    expect(Object.keys(b.flags)).toEqual(['constructor']);
    expect(Object.getPrototypeOf(b.flags)).toBe(Object.prototype);
  });
});

describe('serializeBootstrap', () => {
  const b: Bootstrap = {
    version: 1,
    contextKey: '</script>',
    flags: {
      banner: { value: '</script><!--<script>\u2028\u2029&amp;', variant: 'a', reason: 'DEFAULT' },
      gated: { reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' },
    },
  };

  it('reads back unchanged as JSON and as a JavaScript expression', () => {
    const text = serializeBootstrap(b);
    expect(JSON.parse(text)).toEqual(b);
    expect(runInNewContext(`(${text})`)).toEqual(b);
  });

  it('cannot close the script element it sits in or open a comment', () => {
    const text = serializeBootstrap(b);
    expect(text).not.toMatch(/[<>&\u2028\u2029]/);
    expect(text).toContain('\\u003c/script\\u003e');
  });

  it('serializes what bootstrap() returns', () => {
    const c = offline(rs);
    const boot = c.bootstrap({ key: 'alice' })!;
    expect(JSON.parse(serializeBootstrap(boot))).toEqual(boot);
  });
});
