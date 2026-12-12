import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBuffer, type BufferedEvents, type Delivery } from './buffer.js';

let dir: string;
let clock = 1_000_000;
const opened: EventBuffer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'flagship-buffer-'));
  clock = 1_000_000;
});

afterEach(async () => {
  for (const b of opened.splice(0)) await b.close();
  await rm(dir, { recursive: true, force: true });
});

async function open(extra: { maxBytes?: number; maxAgeMs?: number; segmentBytes?: number } = {}) {
  const b = await EventBuffer.open({
    dir,
    maxBytes: extra.maxBytes ?? 1024 * 1024,
    maxAgeMs: extra.maxAgeMs ?? 60_000,
    ...(extra.segmentBytes !== undefined ? { segmentBytes: extra.segmentBytes } : {}),
    now: () => clock,
  });
  opened.push(b);
  return b;
}

const rec = (n: number, keyId = 'k1'): BufferedEvents => ({
  at: clock,
  keyId,
  contentType: 'application/json',
  body: JSON.stringify({ events: [{ flag: 'f', variant: 'on', count: n }] }),
});

const count = (r: BufferedEvents) =>
  (JSON.parse(r.body) as { events: { count: number }[] }).events[0]?.count;

/** A deliver function that records what it was given and answers from `script`. */
function sink(script: (r: BufferedEvents, i: number) => Delivery = () => 'delivered') {
  const seen: number[] = [];
  const deliver = (r: BufferedEvents) => {
    const n = count(r) ?? -1;
    const answer = script(r, seen.length);
    seen.push(n);
    return Promise.resolve(answer);
  };
  return { seen, deliver };
}

describe('EventBuffer', () => {
  it('replays records in the order they were appended, then removes them', async () => {
    const b = await open({ segmentBytes: 200 });
    for (let i = 1; i <= 10; i++) expect(await b.append(rec(i))).toBe(true);
    expect(b.pending).toBe(10);
    // Small segments: the records span several files.
    expect((await b.files()).filter((f) => f.endsWith('.ndjson')).length).toBeGreaterThan(2);
    const s = sink();
    const result = await b.drain(s.deliver);
    expect(s.seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result).toEqual({ delivered: 10, refused: 0, expired: 0, deferred: 0, stopped: false });
    expect(b.pending).toBe(0);
    expect(b.bytes).toBe(0);
    expect(await b.files()).toEqual([]);
  });

  it('keeps what it holds across a restart', async () => {
    const b = await open();
    await b.append(rec(1));
    await b.append(rec(2));
    await b.close();
    const again = await open();
    expect(again.pending).toBe(2);
    const s = sink();
    await again.drain(s.deliver);
    expect(s.seen).toEqual([1, 2]);
  });

  it('stops at the first record the upstream fails on and starts there next time', async () => {
    const b = await open();
    for (let i = 1; i <= 4; i++) await b.append(rec(i));
    const first = sink((_, i) => (i === 2 ? 'retry' : 'delivered'));
    const result = await b.drain(first.deliver);
    expect(result.stopped).toBe(true);
    expect(result.delivered).toBe(2);
    expect(b.pending).toBe(2);
    // New events meanwhile go behind the ones still waiting.
    await b.append(rec(5));
    const second = sink();
    await b.drain(second.deliver);
    expect(second.seen).toEqual([3, 4, 5]);
  });

  it('resumes from its cursor after a crash mid-drain, replaying nothing twice', async () => {
    const b = await open();
    for (let i = 1; i <= 5; i++) await b.append(rec(i));
    const first = sink((_, i) => (i === 3 ? 'retry' : 'delivered'));
    await b.drain(first.deliver);
    // No close(): as if the process died here.
    const again = await open();
    expect(again.pending).toBe(2);
    const second = sink();
    await again.drain(second.deliver);
    expect([...first.seen.slice(0, 3), ...second.seen]).toEqual([1, 2, 3, 4, 5]);
  });

  it('cuts off a torn last line left by a crash during a write', async () => {
    const b = await open();
    await b.append(rec(1));
    await b.close();
    const [segment] = await b.files();
    await appendFile(path.join(dir, segment ?? ''), '{"at":1,"keyId":"k1","conte');
    const again = await open();
    expect(again.pending).toBe(1);
    await again.append(rec(2));
    const s = sink();
    await again.drain(s.deliver);
    expect(s.seen).toEqual([1, 2]);
  });

  it('ignores a cursor that belongs to a segment already gone', async () => {
    const b = await open();
    await b.append(rec(1));
    await b.close();
    await writeFile(path.join(dir, 'cursor.json'), JSON.stringify({ segment: 0, offset: 5 }));
    const again = await open();
    expect(again.pending).toBe(1);
    await writeFile(path.join(dir, 'cursor.json'), 'garbage');
    expect((await open()).pending).toBe(1);
  });

  it('refuses appends past its size limit, and takes them again once drained', async () => {
    const one = Buffer.byteLength(`${JSON.stringify(rec(1))}\n`);
    const b = await open({ maxBytes: one * 3 });
    for (let i = 1; i <= 3; i++) expect(await b.append(rec(i))).toBe(true);
    expect(await b.append(rec(4))).toBe(false);
    expect(b.pending).toBe(3);
    expect(b.bytes).toBe(one * 3);
    await b.drain(sink().deliver);
    expect(await b.append(rec(4))).toBe(true);
  });

  it('drops records older than its age limit and damaged lines', async () => {
    const b = await open({ maxAgeMs: 1000 });
    await b.append(rec(1));
    clock += 2000;
    await b.append(rec(2));
    await b.close();
    const [segment] = await b.files();
    await appendFile(path.join(dir, segment ?? ''), 'not json\n{"at":"x"}\n');
    const again = await open({ maxAgeMs: 1000 });
    expect(again.pending).toBe(4);
    const s = sink();
    const result = await again.drain(s.deliver);
    expect(s.seen).toEqual([2]);
    expect(result).toMatchObject({ delivered: 1, expired: 3 });
  });

  it('puts records whose key is not known yet at the back, and counts refusals', async () => {
    const b = await open();
    await b.append(rec(1, 'unknown'));
    await b.append(rec(2));
    await b.append(rec(3));
    const first = sink((r, i) =>
      r.keyId === 'unknown' ? 'later' : i === 1 ? 'refused' : 'delivered',
    );
    const r1 = await b.drain(first.deliver);
    expect(r1).toEqual({ delivered: 1, refused: 1, expired: 0, deferred: 1, stopped: false });
    // One pass covers what was there when it started: the deferred record waits.
    expect(b.pending).toBe(1);
    const second = sink();
    await b.drain(second.deliver);
    expect(second.seen).toEqual([1]);
    expect(b.pending).toBe(0);
  });

  it('runs one drain at a time and lets appends through while it waits on the upstream', async () => {
    const b = await open();
    await b.append(rec(1));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const seen: number[] = [];
    const slow = async (r: BufferedEvents): Promise<Delivery> => {
      seen.push(count(r) ?? -1);
      await gate;
      return 'delivered';
    };
    const a = b.drain(slow);
    const c = b.drain(slow);
    expect(b.isDraining).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(await b.append(rec(2))).toBe(true);
    release();
    expect(await a).toBe(await c);
    expect(seen).toEqual([1]);
    expect(b.pending).toBe(1);
    expect(b.isDraining).toBe(false);
    const s = sink();
    await b.drain(s.deliver);
    expect(s.seen).toEqual([2]);
    // Nothing on disk once it is all done.
    expect(await b.files()).toEqual([]);
    await expect(readFile(path.join(dir, 'cursor.json'))).rejects.toThrow();
  });
});
