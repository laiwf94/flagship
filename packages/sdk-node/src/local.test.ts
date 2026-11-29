import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rulesetChecksum, type Flag, type Ruleset } from '@flagship/core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { StubServer, until } from '../test/stub.js';
import {
  ChecksumError,
  FlagshipClient,
  LocalFileError,
  OverrideRefusedError,
  type ChangeEvent,
  type ClientOptions,
} from './client.js';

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
    clientSide: false,
    version: 1,
    ...extra,
  };
}

const banner = flag('banner', {
  type: 'string',
  variants: [
    { key: 'a', value: 'Hi' },
    { key: 'b', value: 'Hello' },
  ],
  offVariant: 'a',
  fallthrough: { variant: 'a' },
});

function ruleset(version: number, ...flags: Flag[]): Ruleset {
  return {
    environment: 'development',
    version,
    flags: Object.fromEntries(flags.map((f) => [f.key, f])),
    segments: {},
  };
}

const alice = { key: 'alice' };
const dir = mkdtempSync(join(tmpdir(), 'flagship-sdk-local-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const open: (FlagshipClient | StubServer)[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) {
    if (x instanceof FlagshipClient) await x.close();
    else await x.stop();
  }
});

let files = 0;
function file(name: string, content: string): string {
  const path = join(dir, `${files++}-${name}`);
  writeFileSync(path, content);
  return path;
}

async function online(
  rs: Ruleset,
  options: Partial<ClientOptions> = {},
  configure: (s: StubServer) => void = () => undefined,
) {
  const stub = new StubServer(rs);
  configure(stub);
  await stub.start();
  const client = new FlagshipClient({
    sdkKey: stub.key,
    baseUrl: stub.url,
    reconnectMs: { initial: 20, max: 50 },
    pollIntervalMs: 50,
    exposureFlushMs: 60_000,
    ...options,
  });
  open.push(client, stub);
  return { stub, client };
}

function offline(path: string, options: Partial<ClientOptions> = {}): FlagshipClient {
  const client = new FlagshipClient({ offlineFile: path, watchIntervalMs: 20, ...options });
  open.push(client);
  return client;
}

describe('local overrides', () => {
  it('serves overrides for every context once the server says the environment is not protected', async () => {
    const { stub, client } = await online(ruleset(10, flag('checkout'), banner), {
      overrides: { checkout: false, banner: 'Hello', 'not-created-yet': { a: [1] } },
    });
    expect(await client.ready()).toBe(true);
    expect(client.overridesActive).toBe(true);
    expect(client.boolDetail('checkout', alice, true)).toEqual({
      value: false,
      variant: 'off',
      reason: 'OVERRIDE',
    });
    expect(client.stringDetail('banner', { key: 'bob' }, 'x')).toEqual({
      value: 'Hello',
      variant: 'b',
      reason: 'OVERRIDE',
    });
    // A flag that doesn't exist yet can be overridden; there is no variant to name.
    expect(client.jsonDetail('not-created-yet', alice, null)).toEqual({
      value: { a: [1] },
      reason: 'OVERRIDE',
    });
    // The type check still applies to overridden values.
    expect(client.numberDetail('checkout', alice, 3)).toEqual({
      value: 3,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH',
    });
    // Flags without an override evaluate as usual, even with an invalid context for an override.
    expect(client.getOverrides()).toEqual({
      checkout: false,
      banner: 'Hello',
      'not-created-yet': { a: [1] },
    });

    // Overridden values send no exposures: they would skew results.
    client.boolVariation('checkout', alice, true);
    await client.flush();
    expect(stub.events).toEqual([]);
  });

  it('refuses overrides for a protected environment and evaluates the rules instead', async () => {
    const errors: Error[] = [];
    const messages: string[] = [];
    const { client } = await online(
      ruleset(10, flag('checkout')),
      {
        overrides: { checkout: false },
        logger: {
          warn: () => undefined,
          error: (m) => messages.push(m),
        },
      },
      (s) => {
        s.protected = true;
      },
    );
    client.on('error', (e) => errors.push(e));
    await client.ready();
    expect(client.overridesActive).toBe(false);
    expect(client.boolDetail('checkout', alice, false)).toEqual({
      value: true,
      variant: 'on',
      reason: 'DEFAULT',
    });
    await until(() => errors.length > 0);
    expect(errors[0]).toBeInstanceOf(OverrideRefusedError);
    expect(messages.join('\n')).toMatch(/protected environment/);

    // Setting more overrides later is refused the same way.
    client.setOverrides({ checkout: false, other: 1 });
    expect(errors.filter((e) => e instanceof OverrideRefusedError)).toHaveLength(2);
    expect(client.boolVariation('checkout', alice, false)).toBe(true);
  });

  it('treats a server that says nothing about protection as protected', async () => {
    const { client } = await online(
      ruleset(10, flag('checkout')),
      { overrides: { checkout: false }, streaming: false },
      (s) => {
        s.protected = undefined;
      },
    );
    await client.ready();
    expect(client.overridesActive).toBe(false);
    expect(client.boolVariation('checkout', alice, false)).toBe(true);
  });

  it('notices on the next poll when an environment becomes protected, and back again', async () => {
    const { stub, client } = await online(ruleset(10, flag('checkout')), {
      overrides: { checkout: false },
      streaming: false,
    });
    await client.ready();
    expect(client.boolVariation('checkout', alice, true)).toBe(false);
    const changes: ChangeEvent[] = [];
    client.on('change', (c) => changes.push(c));

    stub.protected = true;
    await until(() => !client.overridesActive);
    expect(client.boolVariation('checkout', alice, false)).toBe(true);
    expect(changes).toEqual([{ version: 10, flags: ['checkout'], segments: [] }]);

    stub.protected = false;
    await until(() => client.overridesActive);
    expect(client.boolVariation('checkout', alice, true)).toBe(false);
    expect(changes).toHaveLength(2);
  });

  it('learns protection from every stream connection', async () => {
    const { stub, client } = await online(ruleset(10, flag('checkout')), {
      overrides: { checkout: false },
    });
    await client.ready();
    expect(client.overridesActive).toBe(true);
    stub.protected = true;
    stub.dropStreams();
    await until(() => !client.overridesActive);
    expect(client.boolVariation('checkout', alice, false)).toBe(true);
  });

  it('serves nothing overridden before the server has answered', () => {
    const client = new FlagshipClient({
      sdkKey: `fss_${'x'.repeat(43)}`,
      baseUrl: 'http://127.0.0.1:1',
      overrides: { checkout: false },
      reconnectMs: { initial: 1000, max: 1000 },
    });
    open.push(client);
    expect(client.overridesActive).toBe(false);
    expect(client.boolDetail('checkout', alice, true).errorCode).toBe('PROVIDER_NOT_READY');
  });

  it('replaces code overrides with setOverrides and reports what changed', async () => {
    const { client } = await online(ruleset(10, flag('checkout'), banner), {
      overrides: { checkout: false },
    });
    await client.ready();
    const changes: ChangeEvent[] = [];
    client.on('change', (c) => changes.push(c));
    client.setOverrides({ checkout: false, banner: 'Hello' });
    client.setOverrides({ banner: 'Hello' });
    client.setOverrides({ banner: 'Hello' });
    expect(changes).toEqual([
      { version: 10, flags: ['banner'], segments: [] },
      { version: 10, flags: ['checkout'], segments: [] },
    ]);
    expect(client.boolVariation('checkout', alice, false)).toBe(true);
    expect(client.stringVariation('banner', alice, 'x')).toBe('Hello');
  });

  it('rejects invalid overrides', () => {
    const base = { sdkKey: `fss_${'x'.repeat(43)}`, baseUrl: 'http://127.0.0.1:1' };
    expect(() => new FlagshipClient({ ...base, overrides: { 'bad key': true } })).toThrow(
      /not a valid flag key/,
    );
    expect(() => new FlagshipClient({ ...base, overrides: { x: Number.NaN } })).toThrow(/not JSON/);
    expect(
      () =>
        new FlagshipClient({
          ...base,
          overrides: { x: new Date() as unknown as string },
        }),
    ).toThrow(/not JSON/);
    expect(
      () => new FlagshipClient({ ...base, overrides: [] as unknown as Record<string, boolean> }),
    ).toThrow(/must map flag keys/);
  });

  it('reads overrides from a YAML or JSON file and follows edits to it', async () => {
    const yaml = file(
      'overrides.yaml',
      '# local values\ncheckout: false\nbanner: Hello\nlimits:\n  max: 3\n',
    );
    const { client } = await online(ruleset(10, flag('checkout'), banner), {
      overrides: { checkout: true, extra: 'code' },
      overridesFile: yaml,
      watchIntervalMs: 20,
    });
    await client.ready();
    // The file wins over code overrides.
    expect(client.getOverrides()).toEqual({
      checkout: false,
      extra: 'code',
      banner: 'Hello',
      limits: { max: 3 },
    });
    expect(client.boolVariation('checkout', alice, true)).toBe(false);

    const changes: ChangeEvent[] = [];
    client.on('change', (c) => changes.push(c));
    writeFileSync(yaml, 'checkout: true\n');
    await until(() => client.boolVariation('checkout', alice, false));
    expect(changes.at(-1)?.flags.sort()).toEqual(['banner', 'checkout', 'limits']);
    expect(client.stringVariation('banner', alice, 'x')).toBe('Hi');

    // A broken edit keeps the last good overrides.
    const errors: Error[] = [];
    client.on('error', (e) => errors.push(e));
    writeFileSync(yaml, 'checkout: [unclosed\n');
    await until(() => errors.length > 0);
    expect(errors.every((e) => e instanceof LocalFileError)).toBe(true);
    expect(client.boolVariation('checkout', alice, false)).toBe(true);

    // An empty file means no file overrides.
    writeFileSync(yaml, 'banner: Hello\n');
    await until(() => client.stringVariation('banner', alice, 'x') === 'Hello');
    writeFileSync(yaml, '');
    await until(() => client.stringVariation('banner', alice, 'x') === 'Hi');
    expect(client.getOverrides()).toEqual({ checkout: true, extra: 'code' });

    const json = file('overrides.json', '{"checkout": false}');
    const second = offline(file('rs.json', JSON.stringify(ruleset(1, flag('checkout')))), {
      overridesFile: json,
    });
    expect(second.boolDetail('checkout', alice, true)).toEqual({
      value: false,
      variant: 'off',
      reason: 'OVERRIDE',
    });
  });

  it('fails at construction for an unreadable or invalid overrides file', () => {
    const rs = file('rs.json', JSON.stringify(ruleset(1)));
    expect(() => offline(rs, { overridesFile: join(dir, 'missing.yaml') })).toThrow(LocalFileError);
    expect(() => offline(rs, { overridesFile: file('a.json', '{') })).toThrow(LocalFileError);
    expect(() => offline(rs, { overridesFile: file('b.yaml', '- a list\n') })).toThrow(
      /must map flag keys/,
    );
    expect(() => offline(rs, { overridesFile: file('c.yaml', '"bad key": 1\n') })).toThrow(
      /not a valid flag key/,
    );
  });
});

describe('offline files', () => {
  it('evaluates a saved ruleset without a key or the network', async () => {
    let calls = 0;
    const client = offline(file('ruleset.json', JSON.stringify(ruleset(7, flag('checkout')))), {
      fetch: () => {
        calls++;
        return Promise.reject(new Error('no network'));
      },
    });
    expect(client.status).toBe('ready');
    expect(await client.ready(10)).toBe(true);
    expect(client.version).toBe(7);
    expect(client.overridesActive).toBe(true);
    expect(client.boolDetail('checkout', alice, false)).toEqual({
      value: true,
      variant: 'on',
      reason: 'DEFAULT',
    });
    expect(client.track('purchase', alice)).toBe(false);
    await client.poll();
    await client.flush();
    await client.close();
    expect(calls).toBe(0);
  });

  it('checks the checksum a saved ruleset carries', () => {
    const rs = ruleset(3, flag('checkout'));
    const good = offline(
      file('signed.json', JSON.stringify({ ...rs, checksum: rulesetChecksum(rs) })),
    );
    expect(good.checksum).toBe(rulesetChecksum(rs));
    expect(() =>
      offline(file('tampered.json', JSON.stringify({ ...rs, checksum: 'f'.repeat(64) }))),
    ).toThrow(/checksum/);
  });

  it('follows edits to the file and keeps the last good ruleset on a bad one', async () => {
    const path = file('live.json', JSON.stringify(ruleset(1, flag('checkout'))));
    const client = offline(path);
    const changes: ChangeEvent[] = [];
    const errors: Error[] = [];
    client.on('change', (c) => changes.push(c));
    client.on('error', (e) => errors.push(e));

    writeFileSync(path, JSON.stringify(ruleset(2, flag('checkout', { enabled: false }))));
    await until(() => client.version === 2);
    expect(changes).toEqual([{ version: 2, flags: ['checkout'], segments: [] }]);
    expect(client.boolVariation('checkout', alice, true)).toBe(false);

    writeFileSync(path, '{"environment": "half-writ');
    await until(() => errors.length > 0);
    expect(errors.every((e) => e instanceof LocalFileError)).toBe(true);
    writeFileSync(path, JSON.stringify({ ...ruleset(3), checksum: 'f'.repeat(64) }));
    await until(() => errors.some((e) => e instanceof ChecksumError));
    expect(client.version).toBe(2);
    expect(client.flagKeys()).toEqual(['checkout']);
  });

  it('does not watch when told not to', async () => {
    const path = file('still.json', JSON.stringify(ruleset(1, flag('checkout'))));
    const client = offline(path, { watchFiles: false });
    writeFileSync(path, JSON.stringify(ruleset(2, flag('checkout'))));
    await new Promise((r) => setTimeout(r, 100));
    expect(client.version).toBe(1);
  });

  it('refuses keys, missing files and invalid rulesets', () => {
    const path = file('ok.json', JSON.stringify(ruleset(1)));
    expect(
      () => new FlagshipClient({ offlineFile: path, sdkKey: `fss_${'x'.repeat(43)}` }),
    ).toThrow(/leave out sdkKey/);
    expect(() => new FlagshipClient({ offlineFile: path, baseUrl: 'http://x' })).toThrow(
      /leave out sdkKey and baseUrl/,
    );
    expect(() => offline(join(dir, 'nope.json'))).toThrow(/could not read/);
    expect(() => offline(file('bad.json', 'nope'))).toThrow(/not JSON/);
    expect(() => offline(file('wrong.json', '{"environment": 1}'))).toThrow(/not a valid ruleset/);
    expect(() => new FlagshipClient({ sdkKey: `fss_${'x'.repeat(43)}` })).toThrow(
      /baseUrl is required/,
    );
    expect(() => new FlagshipClient({ baseUrl: 'http://x' })).toThrow(/server key/);
  });
});
