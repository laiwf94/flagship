import { createHash } from 'node:crypto';
import { encodeBigSegment } from '@flagship/core';
import { describe, expect, it } from 'vitest';
import { MAX_SEGMENT_FILE_BYTES, SegmentFileCache } from './segmentFiles.js';

const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function file(keys: number, prefix = 'k') {
  const bytes = encodeBigSegment(Array.from({ length: keys }, (_, i) => `${prefix}${i}`));
  return { bytes, sha256: hex(bytes) };
}

interface Call {
  sha256: string;
  raw: string;
  ifNoneMatch: boolean;
}

/** An upstream holding files per environment key, as the server does. */
function upstream(held: Record<string, Uint8Array[]>) {
  const calls: Call[] = [];
  let answer: ((call: Call) => Response | Promise<Response>) | undefined;
  const fetch = (sha256: string, raw: string, ifNoneMatch: boolean): Promise<Response> => {
    const call = { sha256, raw, ifNoneMatch };
    calls.push(call);
    if (answer !== undefined) return Promise.resolve(answer(call));
    const bytes = (held[raw] ?? []).find((b) => hex(b) === sha256);
    if (bytes === undefined) return Promise.resolve(new Response('{}', { status: 404 }));
    if (ifNoneMatch) return Promise.resolve(new Response(null, { status: 304 }));
    return Promise.resolve(new Response(new Uint8Array(bytes), { status: 200 }));
  };
  return {
    calls,
    fetch,
    answer(fn: (call: Call) => Response | Promise<Response>) {
      answer = fn;
    },
  };
}

describe('SegmentFileCache', () => {
  it('fetches a file once, checks it and serves it again from memory', async () => {
    const f = file(100);
    const up = upstream({ key: [f.bytes] });
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    const first = await cache.get('env', f.sha256, 'key');
    expect(first).toMatchObject({ kind: 'file', from: 'upstream' });
    const second = await cache.get('env', f.sha256, 'key');
    expect(second).toMatchObject({ kind: 'file', from: 'cache' });
    if (second.kind === 'file') expect(Buffer.from(second.bytes).equals(f.bytes)).toBe(true);
    expect(up.calls).toHaveLength(1);
    expect(cache.bytes).toBe(f.bytes.length);
    expect(cache.holds('env', f.sha256)).toBe(true);
    expect(cache.stats).toEqual({ cached: 1, fetched: 1, missing: 0, failed: 0 });
  });

  it('asks the upstream once for concurrent requests of the same file and environment', async () => {
    const f = file(1000);
    const up = upstream({ key: [f.bytes] });
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    const results = await Promise.all(
      Array.from({ length: 50 }, () => cache.get('env', f.sha256, 'key')),
    );
    expect(results.every((r) => r.kind === 'file')).toBe(true);
    expect(up.calls).toHaveLength(1);
    expect(cache.stats.fetched).toBe(50);
  });

  it('serves another environment only after the upstream says it holds the file', async () => {
    const f = file(10);
    const up = upstream({ a: [f.bytes], b: [f.bytes] });
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    await cache.get('A', f.sha256, 'a');
    // C's key holds nothing: the bytes in memory are not handed over.
    expect(await cache.get('C', f.sha256, 'c')).toEqual({ kind: 'missing' });
    expect(up.calls[1]).toEqual({ sha256: f.sha256, raw: 'c', ifNoneMatch: true });
    // B's does: a 304 is enough, the bytes are not sent again.
    const b = await cache.get('B', f.sha256, 'b');
    expect(b).toMatchObject({ kind: 'file', from: 'upstream' });
    expect(up.calls[2]).toEqual({ sha256: f.sha256, raw: 'b', ifNoneMatch: true });
    expect(await cache.get('B', f.sha256, 'b')).toMatchObject({ kind: 'file', from: 'cache' });
    expect(up.calls).toHaveLength(3);
    expect(cache.size).toBe(1);
    cache.forgetEnvironment('B');
    expect(cache.holds('B', f.sha256)).toBe(false);
    expect(cache.holds('A', f.sha256)).toBe(true);
  });

  it('keeps serving what it holds while the upstream is down', async () => {
    const f = file(10);
    const up = upstream({ key: [f.bytes] });
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    await cache.get('env', f.sha256, 'key');
    up.answer(() => {
      throw new TypeError('fetch failed');
    });
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({ kind: 'file' });
    const other = file(5, 'x');
    const result = await cache.get('env', other.sha256, 'key');
    expect(result).toMatchObject({ kind: 'unavailable' });
    expect(cache.stats.failed).toBe(1);
  });

  it('refuses bytes that do not match the hash and keeps nothing', async () => {
    const f = file(10);
    const up = upstream({});
    up.answer(() => new Response(new Uint8Array(file(11).bytes)));
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    const result = await cache.get('env', f.sha256, 'key');
    expect(result).toEqual({
      kind: 'unavailable',
      reason: 'the upstream sent bytes that do not match the hash',
    });
    expect(cache.size).toBe(0);
    // An empty body is no better.
    up.answer(() => new Response(null, { status: 200 }));
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({ kind: 'unavailable' });
  });

  it('stops reading a body longer than any membership file', async () => {
    const f = file(10);
    const up = upstream({});
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    // Declared too long: not read at all.
    up.answer(
      () =>
        new Response('x', {
          headers: { 'content-length': String(MAX_SEGMENT_FILE_BYTES + 1) },
        }),
    );
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({
      kind: 'unavailable',
      reason: 'the upstream sent more than a membership file holds',
    });
    // Not declared, and longer than it may be: cut off as it arrives.
    let sent = 0;
    up.answer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              sent += 1 << 20;
              controller.enqueue(new Uint8Array(1 << 20));
            },
          }),
        ),
    );
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({
      kind: 'unavailable',
      reason: 'the upstream sent more than a membership file holds',
    });
    expect(sent).toBeLessThan(MAX_SEGMENT_FILE_BYTES + (3 << 20));
  });

  it('passes refusals on and treats 5xx and 429 as the upstream being unavailable', async () => {
    const f = file(10);
    const up = upstream({});
    const cache = new SegmentFileCache({ maxBytes: 1 << 20, fetch: up.fetch });
    up.answer(
      () =>
        new Response('{"error":{"code":"permission_denied"}}', {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    );
    expect(await cache.get('env', f.sha256, 'key')).toEqual({
      kind: 'refused',
      status: 403,
      body: '{"error":{"code":"permission_denied"}}',
      contentType: 'application/json',
    });
    for (const status of [500, 503, 429]) {
      up.answer(() => new Response('', { status }));
      expect(await cache.get('env', f.sha256, 'key')).toEqual({
        kind: 'unavailable',
        reason: `the upstream answered ${status}`,
      });
    }
    // A 304 for bytes the relay does not hold can only be a confused upstream.
    up.answer(() => new Response(null, { status: 304 }));
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({ kind: 'unavailable' });
  });

  it('keeps files within its byte budget, least recently used out first', async () => {
    const files = [file(100, 'a'), file(100, 'b'), file(100, 'c')];
    const size = files[0]?.bytes.length ?? 0;
    const up = upstream({ key: files.map((f) => f.bytes) });
    const cache = new SegmentFileCache({ maxBytes: size * 2, fetch: up.fetch });
    const [a, b, c] = files.map((f) => f.sha256) as [string, string, string];
    await cache.get('env', a, 'key');
    await cache.get('env', b, 'key');
    await cache.get('env', a, 'key'); // a is now the most recently used
    await cache.get('env', c, 'key');
    expect(cache.holds('env', a)).toBe(true);
    expect(cache.holds('env', b)).toBe(false);
    expect(cache.holds('env', c)).toBe(true);
    expect(cache.bytes).toBe(size * 2);
  });

  it('passes files through without keeping them when they do not fit', async () => {
    const f = file(100);
    const up = upstream({ key: [f.bytes] });
    const cache = new SegmentFileCache({ maxBytes: 0, fetch: up.fetch });
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({ kind: 'file' });
    expect(await cache.get('env', f.sha256, 'key')).toMatchObject({ kind: 'file' });
    expect(up.calls.map((c) => c.ifNoneMatch)).toEqual([false, false]);
    expect(cache.size).toBe(0);
  });
});
