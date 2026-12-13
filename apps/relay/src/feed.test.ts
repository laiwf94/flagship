import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeUpstream, flag, patch, patchChecksum, put, ruleset } from '../test/upstream.js';
import { EnvironmentFeed, type FeedOptions } from './feed.js';

const KEY_A = `fss_${'a'.repeat(43)}`;
const KEY_B = `fss_${'b'.repeat(43)}`;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function setup(extra: Partial<FeedOptions> = {}) {
  const upstream = await fakeUpstream();
  const warnings: string[] = [];
  const updates = vi.fn();
  const rejected = vi.fn();
  const keyless = vi.fn();
  const feed = new EnvironmentFeed({
    upstream: upstream.url,
    environmentId: 'shop/production',
    logger: { info: () => undefined, warn: (_obj, msg) => warnings.push(msg) },
    historyLimit: 3,
    idleTimeoutMs: 10_000,
    reconnectMs: { initial: 10, max: 20 },
    onUpdate: updates,
    onKeyRejected: rejected,
    onKeyless: keyless,
    ...extra,
  });
  cleanup.push(
    () => upstream.close(),
    () => {
      feed.stop();
    },
  );
  return { upstream, feed, warnings, updates, rejected, keyless };
}

describe('EnvironmentFeed', () => {
  it('subscribes once, passes on the put verbatim and applies verified patches', async () => {
    const { upstream, feed, updates } = await setup();
    feed.addKey(KEY_A);
    feed.addKey(KEY_A);
    const c = await upstream.connection(1);
    expect(c.headers.authorization).toBe(`Bearer ${KEY_A}`);
    expect(c.headers['last-event-id']).toBeUndefined();
    const base = ruleset(5, flag('a'), flag('b'));
    c.send(put(base));
    const state = await feed.ready(2000);
    expect(state.version).toBe(5);
    expect(feed.snapshot().json).toBe(JSON.stringify(base));
    // One object per version, so the hub encodes the put once for every stream.
    const first = feed.snapshot();
    expect(feed.snapshot()).toBe(first);
    expect(first.version).toBe(5);
    expect(feed.connected).toBe(true);

    const a2 = flag('a', { enabled: false, version: 2 });
    c.send(patch(6, a2, patchChecksum(base, a2)));
    await vi.waitFor(() => {
      expect(feed.current?.version).toBe(6);
    });
    const after = { ...base, flags: { ...base.flags, a: a2 } };
    c.send(patch(7, null, patchChecksum(after, null, 'b'), 'b'));
    await vi.waitFor(() => {
      expect(feed.current?.version).toBe(7);
    });
    expect(Object.keys(feed.current!.ruleset.flags)).toEqual(['a']);
    expect(feed.current!.ruleset.flags['a']?.enabled).toBe(false);
    expect(feed.changesSince(5)?.map((ch) => ch.version)).toEqual([6, 7]);
    expect(feed.changesSince(7)).toEqual([]);
    expect(feed.changesSince(8)).toBeUndefined();
    // The put made after patches has the same form and checksum the server's would.
    const latest = feed.snapshot();
    expect(latest).not.toBe(first);
    expect(latest.version).toBe(7);
    expect(feed.snapshot()).toBe(latest);
    const snap = JSON.parse(latest.json);
    expect(snap).toEqual(ruleset(7, a2));
    expect(updates).toHaveBeenCalledTimes(3);
    expect(upstream.connections).toHaveLength(1);
  });

  it('keeps the last changes only, and answers older resumes with undefined', async () => {
    const { upstream, feed } = await setup();
    feed.addKey(KEY_A);
    const c = await upstream.connection(1);
    let current = ruleset(1, flag('a'));
    c.send(put(current));
    for (let v = 2; v <= 6; v++) {
      const next = flag('a', { version: v, enabled: v % 2 === 0 });
      c.send(patch(v, next, patchChecksum(current, next)));
      current = ruleset(v, next);
    }
    await vi.waitFor(() => {
      expect(feed.current?.version).toBe(6);
    });
    expect(feed.changesSince(3)?.map((ch) => ch.version)).toEqual([4, 5, 6]);
    expect(feed.changesSince(2)).toBeUndefined();
  });

  it('reconnects with Last-Event-ID after the upstream drops, and takes a put with nothing new quietly', async () => {
    const { upstream, feed, updates } = await setup();
    feed.addKey(KEY_A);
    const first = await upstream.connection(1);
    const base = ruleset(3, flag('a'));
    first.send(put(base));
    await feed.ready(2000);
    first.end();
    const second = await upstream.connection(2);
    expect(second.headers['last-event-id']).toBe('3');
    second.send(put(base));
    const a2 = flag('a', { version: 2 });
    second.send(patch(4, a2, patchChecksum(base, a2)));
    await vi.waitFor(() => {
      expect(feed.current?.version).toBe(4);
    });
    expect(updates).toHaveBeenCalledTimes(2);
    // The changes before the reconnect are still on record.
    expect(feed.changesSince(3)).toHaveLength(1);
  });

  it.each([
    [
      'a patch whose checksum does not match',
      () => patch(4, flag('a', { version: 9 }), 'f'.repeat(64)),
    ],
    [
      'a skipped version',
      (b: ReturnType<typeof ruleset>) =>
        patch(5, flag('a', { version: 9 }), patchChecksum(b, flag('a', { version: 9 }))),
    ],
    [
      'an invalid flag',
      () =>
        `id: 4\nevent: patch\ndata: ${JSON.stringify({ kind: 'flag', key: 'a', value: { key: 'a' } })}\n\n`,
    ],
    ['a flag filed under another key', () => patch(4, flag('b'), 'f'.repeat(64), 'a')],
    ['a patch without kind', () => `id: 4\nevent: patch\ndata: {"key":"a"}\n\n`],
    ['a patch that is not an object', () => `id: 4\nevent: patch\ndata: 7\n\n`],
    [
      'a malformed checksum',
      () =>
        `id: 4\nevent: patch\ndata: ${JSON.stringify({ kind: 'flag', key: 'a', value: null, checksum: 7 })}\n\n`,
    ],
    ['data that is not JSON', () => `id: 4\nevent: patch\ndata: {nope\n\n`],
    [
      'a put whose checksum does not match',
      (b: ReturnType<typeof ruleset>) =>
        put({ ...ruleset(4, flag('a', { version: 3 })), checksum: b.checksum! }),
    ],
    ['an invalid put', () => `id: 4\nevent: put\ndata: {"environment":"production"}\n\n`],
  ])('keeps its ruleset and asks for a whole one after %s', async (_name, bad) => {
    const { upstream, feed, warnings } = await setup();
    feed.addKey(KEY_A);
    const c = await upstream.connection(1);
    const base = ruleset(3, flag('a'));
    c.send(put(base));
    await feed.ready(2000);
    c.send(bad(base));
    const again = await upstream.connection(2);
    expect(again.headers['last-event-id']).toBeUndefined();
    expect(feed.current?.version).toBe(3);
    expect(feed.resyncs).toBe(1);
    expect(warnings.some((w) => w.endsWith('asking the upstream for the whole ruleset'))).toBe(
      true,
    );
    // The fresh put replaces the history, so older resumes get a put downstream.
    const fresh = ruleset(9, flag('a', { version: 4 }));
    again.send(put(fresh));
    await vi.waitFor(() => {
      expect(feed.current?.version).toBe(9);
    });
    expect(feed.changesSince(3)).toBeUndefined();
    expect(feed.changesSince(9)).toEqual([]);
  });

  it('refuses a patch before any put', async () => {
    const { upstream, feed } = await setup();
    feed.addKey(KEY_A);
    const c = await upstream.connection(1);
    c.send(patch(1, flag('a'), 'f'.repeat(64)));
    await upstream.connection(2);
    expect(feed.resyncs).toBe(1);
    expect(() => feed.snapshot()).toThrow('no ruleset');
  });

  it('moves to another key when the upstream refuses one, and says so when none is left', async () => {
    const { upstream, feed, rejected, keyless } = await setup();
    upstream.setRespond((req, res) => {
      if (req.headers.authorization !== `Bearer ${KEY_A}`) return false;
      res.writeHead(401).end();
      return true;
    });
    feed.addKey(KEY_A);
    feed.addKey(KEY_B);
    const c = await upstream.connection(1);
    expect(c.headers.authorization).toBe(`Bearer ${KEY_B}`);
    expect(rejected).toHaveBeenCalledWith(KEY_A);
    feed.removeKey(KEY_A);
    feed.removeKey(KEY_B);
    await vi.waitFor(() => {
      expect(keyless).toHaveBeenCalledTimes(1);
    });
    expect(feed.hasKey).toBe(false);
  });

  it('backs off and retries while the upstream fails', async () => {
    const { upstream, feed, warnings } = await setup();
    let failures = 0;
    upstream.setRespond((_req, res) => {
      if (failures >= 2) return false;
      failures++;
      res.writeHead(503).end();
      return true;
    });
    feed.addKey(KEY_A);
    const c = await upstream.connection(1);
    c.send(put(ruleset(1, flag('a'))));
    await feed.ready(2000);
    expect(feed.connects).toBe(3);
    expect(warnings.filter((w) => w === 'upstream stream failed; reconnecting')).toHaveLength(2);
  });

  it('reconnects when the upstream stream goes quiet', async () => {
    const { upstream, feed, warnings } = await setup({ idleTimeoutMs: 150 });
    feed.addKey(KEY_A);
    const c = await upstream.connection(1);
    c.send(put(ruleset(1, flag('a'))));
    const again = await upstream.connection(2);
    expect(again.headers['last-event-id']).toBe('1');
    expect(warnings).toContain('upstream stream went quiet; reconnecting');
  });

  it('gives up waiting for a first ruleset after the timeout, and on stop', async () => {
    const { feed } = await setup();
    await expect(feed.ready(50)).rejects.toThrow('no ruleset for this environment yet');
    const waiting = feed.ready(10_000);
    feed.stop();
    await expect(waiting).rejects.toThrow('no ruleset');
    // A stopped feed never connects.
    feed.addKey(KEY_A);
    expect(feed.connects).toBe(0);
  });
});
