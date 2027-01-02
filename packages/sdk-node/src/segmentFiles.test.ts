import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  encodeBigSegment,
  rulesetChecksum,
  type Flag,
  type Ruleset,
  type Segment,
} from '@flagship/core';
import { afterEach, describe, expect, it } from 'vitest';
import { StubServer, until } from '../test/stub.js';
import { FlagshipClient, SegmentFileError, type ChangeEvent } from './client.js';

/**
 * Large segments in the Node SDK: the membership files a ruleset names are
 * fetched, checked and attached before the ruleset goes into use.
 */

const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function memberFile(keys: string[]) {
  const bytes = encodeBigSegment(keys);
  return { bytes, sha256: hex(bytes) };
}

const beta: Flag = {
  key: 'beta',
  type: 'boolean',
  variants: [
    { key: 'on', value: true },
    { key: 'off', value: false },
  ],
  enabled: true,
  offVariant: 'off',
  prerequisites: [],
  rules: [
    {
      id: 'r1',
      clauses: [{ operator: 'inSegment', segments: ['testers'] }],
      serve: { variant: 'on' },
    },
  ],
  fallthrough: { variant: 'off' },
  salt: 'beta',
  clientSide: false,
  version: 1,
};

function segment(extra: Partial<Segment> = {}): Segment {
  return {
    key: 'testers',
    included: ['inlist'],
    excluded: ['banned'],
    rules: [],
    version: 1,
    ...extra,
  };
}

function ruleset(seg: Segment = segment(), version = 10): Ruleset {
  return { environment: 'production', version, flags: { beta }, segments: { testers: seg } };
}

const open: (FlagshipClient | StubServer)[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) {
    if (x instanceof FlagshipClient) await x.close();
    else await x.stop();
  }
});

async function setup(
  rs: Ruleset,
  files: { bytes: Uint8Array; sha256: string }[] = [],
  options: Partial<ConstructorParameters<typeof FlagshipClient>[0]> = {},
) {
  const stub = new StubServer(rs);
  for (const f of files) stub.segmentFiles.set(f.sha256, f.bytes);
  await stub.start();
  const client = new FlagshipClient({
    sdkKey: stub.key,
    baseUrl: stub.url,
    reconnectMs: { initial: 20, max: 50 },
    pollIntervalMs: 50,
    exposureFlushMs: 60_000,
    sendHeartbeats: false,
    sendContextCatalog: false,
    ...options,
  });
  open.push(client, stub);
  return { stub, client };
}

const on = (client: FlagshipClient, key: string) => client.boolVariation('beta', { key }, false);

/** A promise the test resolves when it likes. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('large segments in the Node SDK', () => {
  it('fetches the file the first ruleset names and is ready only once it is attached', async () => {
    const file = memberFile(['alice', 'bob', 'banned']);
    const { stub, client } = await setup(ruleset(segment({ memberFile: file.sha256 })), [file]);
    expect(await client.ready()).toBe(true);
    expect(stub.segmentFileRequests).toEqual([file.sha256]);
    expect(client.segmentFiles).toBe(1);
    expect(on(client, 'alice')).toBe(true);
    expect(on(client, 'bob')).toBe(true);
    expect(on(client, 'inlist')).toBe(true);
    // The exclude list still wins over the file.
    expect(on(client, 'banned')).toBe(false);
    expect(on(client, 'carol')).toBe(false);
  });

  it('keeps the ruleset in use until the file a patch names arrives, then swaps with one change', async () => {
    const first = memberFile(['alice']);
    const second = memberFile(['alice', 'bob']);
    const { stub, client } = await setup(ruleset(segment({ memberFile: first.sha256 })), [
      first,
      second,
    ]);
    expect(await client.ready()).toBe(true);
    const changes: ChangeEvent[] = [];
    client.on('change', (c) => changes.push(c));

    const held = gate();
    stub.segmentFileGate = held.promise;
    stub.patch('segment', 'testers', segment({ memberFile: second.sha256, version: 2 }));
    await until(() => stub.segmentFileRequests.includes(second.sha256));
    // A flag patch meanwhile waits too: it applies on top of the waiting ruleset.
    stub.patchFlag('beta', { fallthrough: { variant: 'off' }, version: 2 });
    await until(() => client.checksum === rulesetChecksum(stub.ruleset));
    expect(client.version).toBe(10);
    expect(on(client, 'alice')).toBe(true);
    expect(on(client, 'bob')).toBe(false);
    expect(changes).toEqual([]);

    held.open();
    await until(() => client.version === 12);
    expect(on(client, 'alice')).toBe(true);
    expect(on(client, 'bob')).toBe(true);
    expect(changes).toEqual([{ version: 12, flags: ['beta'], segments: ['testers'] }]);
  });

  it('attaches a held file to the new segment object a patch brings', async () => {
    const file = memberFile(['alice']);
    const { stub, client } = await setup(ruleset(segment({ memberFile: file.sha256 })), [file]);
    expect(await client.ready()).toBe(true);
    stub.patch(
      'segment',
      'testers',
      segment({ memberFile: file.sha256, included: [], version: 2 }),
    );
    await until(() => client.version === 11);
    expect(on(client, 'alice')).toBe(true);
    expect(on(client, 'inlist')).toBe(false);
    // Nothing was fetched again.
    expect(stub.segmentFileRequests).toEqual([file.sha256]);
  });

  it('fetches files named by a polled delta and a polled snapshot', async () => {
    const first = memberFile(['alice']);
    const second = memberFile(['bob']);
    const { stub, client } = await setup(
      ruleset(segment({ memberFile: first.sha256 })),
      [first, second],
      {
        streaming: false,
      },
    );
    expect(await client.ready()).toBe(true);
    stub.ruleset = ruleset(segment({ memberFile: second.sha256, version: 2 }), 11);
    await until(() => client.version === 11);
    expect(client.deltas).toBeGreaterThan(0);
    expect(on(client, 'alice')).toBe(false);
    expect(on(client, 'bob')).toBe(true);

    // A snapshot (no history to make a delta from) names the first file again.
    stub.forgetHistory();
    stub.ruleset = ruleset(segment({ memberFile: first.sha256, version: 3 }), 12);
    stub.forgetHistory();
    await until(() => client.version === 12);
    expect(on(client, 'alice')).toBe(true);
    expect(on(client, 'bob')).toBe(false);
    expect(stub.segmentFileRequests).toEqual([first.sha256, second.sha256, first.sha256]);
  });

  it('refuses a file that does not match its hash and retries until a good one comes', async () => {
    const file = memberFile(['alice']);
    const { stub, client } = await setup(ruleset(segment({ memberFile: file.sha256 })), [file]);
    stub.segmentFileBody = memberFile(['mallory']).bytes;
    const errors: Error[] = [];
    client.on('error', (e) => errors.push(e));
    await until(() => stub.segmentFileRequests.length >= 2);
    expect(client.status).toBe('initializing');
    expect(errors[0]).toBeInstanceOf(SegmentFileError);
    expect(errors[0]?.message).toMatch(/does not match its hash/);
    stub.segmentFileBody = undefined;
    expect(await client.ready()).toBe(true);
    expect(on(client, 'alice')).toBe(true);
    expect(on(client, 'mallory')).toBe(false);
  });

  it('goes ahead without a file it cannot get after segmentFileWaitMs and attaches it later', async () => {
    const file = memberFile(['alice']);
    const { stub, client } = await setup(ruleset(segment({ memberFile: file.sha256 })), [], {
      segmentFileWaitMs: 100,
    });
    const errors: Error[] = [];
    client.on('error', (e) => errors.push(e));
    expect(await client.ready(2000)).toBe(true);
    expect(errors.some((e) => /without 1 membership file/.test(e.message))).toBe(true);
    // The lists and rules apply; the file includes nobody until it arrives.
    expect(on(client, 'inlist')).toBe(true);
    expect(on(client, 'alice')).toBe(false);

    // A later patch does not wait for the file again.
    stub.patchFlag('beta', { version: 2 });
    await until(() => client.version === 11);

    const changes: ChangeEvent[] = [];
    client.on('change', (c) => changes.push(c));
    stub.segmentFiles.set(file.sha256, file.bytes);
    await until(() => on(client, 'alice'));
    expect(changes).toEqual([{ version: 11, flags: [], segments: ['testers'] }]);
  });

  it('forgets files no ruleset names and stops fetching them', async () => {
    const file = memberFile(['alice']);
    const { stub, client } = await setup(ruleset(segment({ memberFile: file.sha256 })), [], {
      segmentFileWaitMs: 50,
      reconnectMs: { initial: 30, max: 30 },
    });
    expect(await client.ready(2000)).toBe(true);
    stub.patch('segment', 'testers', segment({ version: 2 }));
    await until(() => client.version === 11);
    const asked = stub.segmentFileRequests.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(stub.segmentFileRequests.length).toBeLessThanOrEqual(asked + 1);
  });

  it('fetches nothing offline: a file a saved ruleset names includes nobody', () => {
    const file = memberFile(['alice']);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'flagship-offline-'));
    const saved = path.join(dir, 'ruleset.json');
    writeFileSync(saved, JSON.stringify(ruleset(segment({ memberFile: file.sha256 }))));
    const client = new FlagshipClient({ offlineFile: saved, watchFiles: false });
    open.push(client);
    expect(client.status).toBe('ready');
    expect(on(client, 'inlist')).toBe(true);
    expect(on(client, 'alice')).toBe(false);
  });
});
