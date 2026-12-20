import type { HeartbeatInstance } from '@flagship/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeartbeatCollector, type HeartbeatDelivery } from './heartbeats.js';
import { createLogger } from './log.js';

const beat = (id: string, rulesetVersion: number | null = 1): HeartbeatInstance => ({
  id,
  sdk: 'node',
  version: '0.1.0',
  connection: 'stream',
  rulesetVersion,
  startedAt: 1_766_000_000_000,
});

interface Sent {
  raw: string;
  ids: string[];
  versions: (number | null)[];
}

function collector(
  answer: (sent: Sent) => HeartbeatDelivery | Promise<HeartbeatDelivery> = () => ({
    result: 'delivered',
  }),
  options: { limit?: number; firstDelayMs?: number; intervalSeconds?: number } = {},
) {
  let clock = 1_000_000;
  const sent: Sent[] = [];
  const logs: string[] = [];
  const c = new HeartbeatCollector({
    send: async (raw, instances) => {
      const s = {
        raw,
        ids: instances.map((i) => i.id),
        versions: instances.map((i) => i.rulesetVersion),
      };
      sent.push(s);
      return answer(s);
    },
    logger: createLogger('debug', (line) => logs.push(line)),
    limit: options.limit ?? 10_000,
    firstDelayMs: options.firstDelayMs ?? 1000,
    intervalSeconds: options.intervalSeconds ?? 60,
    now: () => clock,
  });
  return {
    c,
    sent,
    logs,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('HeartbeatCollector', () => {
  it('sends one request per key per interval for every SDK behind it, with the latest beat of each', async () => {
    const { c, sent, advance } = collector();
    for (let i = 0; i < 40; i++) expect(c.offer('key-a', 'raw-a', [beat(`sdk-a-${i}`)])).toBe(true);
    for (let i = 0; i < 10; i++) c.offer('key-b', 'raw-b', [beat(`sdk-b-${i}`)]);
    // A newer beat from the same instance replaces the one held.
    c.offer('key-a', 'raw-a', [beat('sdk-a-0', 7)]);
    expect(c.size).toBe(50);
    expect(c.stats.accepted).toBe(51);

    await c.flush();
    expect(sent).toHaveLength(0); // nothing is due before the first delay
    advance(1000);
    await c.flush();
    expect(sent.map((s) => [s.raw, s.ids.length])).toEqual([
      ['raw-a', 40],
      ['raw-b', 10],
    ]);
    expect(sent[0]?.versions[0]).toBe(7);
    expect(c.size).toBe(0);
    expect(c.stats.forwarded).toBe(50);

    // Every SDK beats again within the interval: still one request per key, at the interval.
    for (let i = 0; i < 40; i++) c.offer('key-a', 'raw-a', [beat(`sdk-a-${i}`)]);
    advance(30_000);
    await c.flush();
    expect(sent).toHaveLength(2);
    advance(30_000);
    await c.flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]?.ids).toHaveLength(40);
    expect(c.stats.requests).toEqual({ delivered: 3, retry: 0, refused: 0 });
  });

  it('splits more than 500 instances behind one key into requests of 500 in the same round', async () => {
    const { c, sent } = collector();
    const beats = Array.from({ length: 1200 }, (_, i) => beat(`instance-${i}`));
    for (let i = 0; i < beats.length; i += 500) c.offer('key', 'raw', beats.slice(i, i + 500));
    await c.flush(true);
    expect(sent.map((s) => s.ids.length)).toEqual([500, 500, 200]);
    expect(new Set(sent.flatMap((s) => s.ids)).size).toBe(1200);
  });

  it('keeps the interval the upstream names, and answers SDKs with it', async () => {
    const { c, sent, advance } = collector(() => ({ result: 'delivered', intervalSeconds: 10 }));
    expect(c.intervalSeconds).toBe(60);
    c.offer('key', 'raw', [beat('instance-1')]);
    await c.flush(true);
    expect(c.intervalSeconds).toBe(10);
    c.offer('key', 'raw', [beat('instance-1')]);
    advance(9_999);
    await c.flush();
    expect(sent).toHaveLength(1);
    advance(1);
    await c.flush();
    expect(sent).toHaveLength(2);
  });

  it('keeps beats through an outage, prefers newer ones, and drops those too old to send', async () => {
    let up = false;
    const { c, sent, advance } = collector(() =>
      up ? { result: 'delivered' } : { result: 'retry' },
    );
    c.offer('key', 'raw', [beat('old-1'), beat('old-2')]);
    await c.flush(true);
    expect(sent).toHaveLength(1);
    expect(c.size).toBe(2);
    expect(c.stats.requests.retry).toBe(1);

    // A newer beat from old-1 replaces the one kept.
    advance(60_000);
    c.offer('key', 'raw', [beat('old-1', 9)]);
    expect(c.size).toBe(2);
    await c.flush();
    expect(sent).toHaveLength(2);

    // old-2 has said nothing for over two intervals: sending it would make it look alive.
    advance(61_000);
    up = true;
    await c.flush();
    expect(sent[2]?.ids).toEqual(['old-1']);
    expect(sent[2]?.versions).toEqual([9]);
    expect(c.stats.dropped).toBe(1);
    expect(c.size).toBe(0);
  });

  it('treats a send that throws as one to retry', async () => {
    const { c } = collector(() => {
      throw new Error('boom');
    });
    c.offer('key', 'raw', [beat('instance-1')]);
    await c.flush(true);
    expect(c.size).toBe(1);
    expect(c.stats.requests.retry).toBe(1);
  });

  it('drops a batch the upstream refuses, and everything held for a revoked key', async () => {
    const { c, logs } = collector(() => ({ result: 'refused', status: 401 }));
    c.offer('key', 'raw', [beat('instance-1'), beat('instance-2')]);
    await c.flush(true);
    expect(c.size).toBe(0);
    expect(c.stats.dropped).toBe(2);
    expect(logs.join('')).toMatch(/refused SDK heartbeats/);

    c.offer('gone', 'raw-gone', [beat('instance-3')]);
    c.forget('gone');
    c.forget('never-seen');
    expect(c.size).toBe(0);
    expect(c.stats.dropped).toBe(3);
    expect(c.keyCount).toBe(1);
  });

  it('refuses new instances past the bound but still takes beats from those it holds', async () => {
    const { c } = collector(undefined, { limit: 3 });
    expect(c.offer('a', 'raw-a', [beat('instance-1'), beat('instance-2')])).toBe(true);
    expect(c.offer('b', 'raw-b', [beat('instance-3'), beat('instance-4')])).toBe(false);
    expect(c.offer('b', 'raw-b', [beat('instance-3')])).toBe(true);
    expect(c.offer('a', 'raw-a', [beat('instance-1'), beat('instance-2')])).toBe(true);
    expect(c.size).toBe(3);
    expect(c.stats.refused).toBe(2);
  });

  it('does not put back more than the bound after a failed round', async () => {
    let release: (d: HeartbeatDelivery) => void = () => undefined;
    const { c } = collector(
      () =>
        new Promise<HeartbeatDelivery>((r) => {
          release = r;
        }),
      {
        limit: 2,
      },
    );
    c.offer('a', 'raw-a', [beat('instance-1'), beat('instance-2')]);
    const flushing = c.flush(true);
    await vi.waitFor(() => {
      expect(c.size).toBe(0);
    });
    // While the batch is out, two new instances fill the bound.
    expect(c.offer('a', 'raw-a', [beat('instance-3'), beat('instance-4')])).toBe(true);
    // A second flush skips a key with a batch in flight.
    await c.flush(true);
    release({ result: 'retry' });
    await flushing;
    expect(c.size).toBe(2);
    expect(c.stats.dropped).toBe(2);
  });

  it('forgets keys that have been quiet for three intervals', async () => {
    const { c, advance } = collector();
    c.offer('key', 'raw', [beat('instance-1')]);
    await c.flush(true);
    expect(c.keyCount).toBe(1);
    advance(180_001);
    await c.flush();
    expect(c.keyCount).toBe(0);
  });

  it('sends on its own timer: soon for a new key, then once per interval', async () => {
    vi.useFakeTimers({ now: 0 });
    const sent: string[][] = [];
    const c = new HeartbeatCollector({
      send: async (_raw, instances) => {
        sent.push(instances.map((i) => i.id));
        return { result: 'delivered' };
      },
      logger: createLogger('silent', () => undefined),
      limit: 100,
      firstDelayMs: 1000,
      intervalSeconds: 10,
    });
    try {
      c.offer('key', 'raw', [beat('instance-1')]);
      await vi.advanceTimersByTimeAsync(999);
      expect(sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual([['instance-1']]);

      c.offer('key', 'raw', [beat('instance-1')]);
      c.offer('key', 'raw', [beat('instance-2')]);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent[1]).toEqual(['instance-1', 'instance-2']);

      // A second key, new to the collector, goes out after the first delay, not the interval.
      c.offer('other', 'raw-other', [beat('instance-3')]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent[2]).toEqual(['instance-3']);
    } finally {
      c.close();
    }
    c.offer('key', 'raw', [beat('instance-1')]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(3);
  });
});
