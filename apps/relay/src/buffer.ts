import { mkdir, open, readdir, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

/**
 * One events request the relay accepted while the upstream was down. The
 * key is kept as its SHA-256 only: SDK secrets never reach the disk, so a
 * record waits until its key is seen again (SDKs come back within seconds
 * of a restart) and is replayed with it.
 */
export interface BufferedEvents {
  /** When the relay accepted it (ms since the epoch). */
  at: number;
  keyId: string;
  contentType: string;
  body: string;
}

/**
 * What happened to one record: sent (or refused for good, which also takes
 * it off the buffer), waiting for its key (put back at the end), or the
 * upstream is down again (stop, and try the same record next time).
 */
export type Delivery = 'delivered' | 'refused' | 'later' | 'retry';

export interface DrainResult {
  delivered: number;
  refused: number;
  expired: number;
  deferred: number;
  /** The upstream failed, so the drain stopped early. */
  stopped: boolean;
}

export interface EventBufferOptions {
  dir: string;
  /** Bytes on disk at most; appends past this are refused. */
  maxBytes: number;
  /** Records older than this are dropped rather than replayed. */
  maxAgeMs: number;
  /** A segment file is closed once it reaches this size. */
  segmentBytes?: number;
  now?: () => number;
}

const SEGMENT = /^(\d{12})\.ndjson$/;
const CURSOR = 'cursor.json';

const segmentName = (n: number) => `${String(n).padStart(12, '0')}.ndjson`;

const parseRecord = (line: string): BufferedEvents | undefined => {
  try {
    const r = JSON.parse(line) as Partial<BufferedEvents>;
    if (
      typeof r.at === 'number' &&
      typeof r.keyId === 'string' &&
      typeof r.contentType === 'string' &&
      typeof r.body === 'string'
    ) {
      return r as BufferedEvents;
    }
  } catch {
    // A damaged line is skipped like an expired one.
  }
  return undefined;
};

/**
 * An append-only queue of events requests on disk, for when the relay
 * cannot reach the upstream.
 *
 * Records are newline-delimited JSON in numbered segment files. Each append
 * is written and fsynced before the relay answers the SDK, so an accepted
 * request survives a crash. A drain first closes the segment being written
 * and then replays only closed segments, oldest first, while new requests
 * go to a fresh one. Progress through the oldest segment is kept in
 * `cursor.json` after every record, so a crash mid-drain replays at most the
 * record in flight. A segment is deleted once every record in it is done.
 * A torn last line (a crash during a write) is cut off when the buffer opens.
 */
export class EventBuffer {
  private segments: number[] = [];
  /** Bytes per segment, by number. */
  private sizes = new Map<number, number>();
  private records = 0;
  private cursor = 0;
  private tail: { n: number; fh: FileHandle } | null = null;
  private lock: Promise<unknown> = Promise.resolve();
  private draining: Promise<DrainResult> | null = null;
  private readonly now: () => number;
  private readonly segmentBytes: number;

  private constructor(private readonly o: EventBufferOptions) {
    this.now = o.now ?? Date.now;
    this.segmentBytes = o.segmentBytes ?? 1024 * 1024;
  }

  static async open(o: EventBufferOptions): Promise<EventBuffer> {
    const b = new EventBuffer(o);
    await mkdir(o.dir, { recursive: true, mode: 0o700 });
    const names = await readdir(o.dir);
    b.segments = names
      .map((n) => SEGMENT.exec(n)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .sort((x, y) => x - y);
    for (const n of b.segments) {
      const file = path.join(o.dir, segmentName(n));
      const text = await readFile(file, 'utf8');
      const end = text.lastIndexOf('\n') + 1;
      if (end < text.length) await truncate(file, Buffer.byteLength(text.slice(0, end)));
      b.sizes.set(n, Buffer.byteLength(text.slice(0, end)));
      b.records += text.slice(0, end).split('\n').length - 1;
    }
    const oldest = b.segments[0];
    if (oldest !== undefined) {
      try {
        const c = JSON.parse(await readFile(path.join(o.dir, CURSOR), 'utf8')) as {
          segment?: unknown;
          offset?: unknown;
        };
        const size = b.sizes.get(oldest) ?? 0;
        if (c.segment === oldest && typeof c.offset === 'number' && c.offset <= size) {
          b.cursor = c.offset;
          const done = (await readFile(path.join(o.dir, segmentName(oldest))))
            .subarray(0, c.offset)
            .toString('utf8');
          b.records -= done.split('\n').length - 1;
        }
      } catch {
        // No cursor yet: start at the beginning of the oldest segment.
      }
    }
    return b;
  }

  /** Records waiting to be replayed. */
  get pending(): number {
    return this.records;
  }

  /** Bytes on disk that are still to be replayed. */
  get bytes(): number {
    let total = 0;
    for (const size of this.sizes.values()) total += size;
    return total - this.cursor;
  }

  get isDraining(): boolean {
    return this.draining !== null;
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.lock.then(run, run);
    this.lock = next.catch(() => undefined);
    return next;
  }

  /** Writes one record to disk. Resolves false, writing nothing, when the buffer is full. */
  append(record: BufferedEvents): Promise<boolean> {
    return this.exclusive(() => this.write(record, true));
  }

  private async write(record: BufferedEvents, limited: boolean): Promise<boolean> {
    const line = `${JSON.stringify(record)}\n`;
    const size = Buffer.byteLength(line);
    if (limited && this.bytes + size > this.o.maxBytes) return false;
    let tail = this.tail;
    if (tail !== null && (this.sizes.get(tail.n) ?? 0) + size > this.segmentBytes) {
      await this.closeTail();
      tail = null;
    }
    if (tail === null) {
      const n = (this.segments.at(-1) ?? 0) + 1;
      const fh = await open(path.join(this.o.dir, segmentName(n)), 'a', 0o600);
      tail = { n, fh };
      this.tail = tail;
      this.segments.push(n);
      this.sizes.set(n, 0);
    }
    await tail.fh.write(line);
    await tail.fh.datasync();
    this.sizes.set(tail.n, (this.sizes.get(tail.n) ?? 0) + size);
    this.records++;
    return true;
  }

  private async closeTail(): Promise<void> {
    const tail = this.tail;
    this.tail = null;
    await tail?.fh.close();
  }

  /**
   * Replays what is on disk through `deliver`, one record at a time and in
   * order. Only one drain runs at a time; a second call joins it.
   */
  drain(deliver: (record: BufferedEvents) => Promise<Delivery>): Promise<DrainResult> {
    this.draining ??= this.run(deliver).finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  private async run(deliver: (record: BufferedEvents) => Promise<Delivery>): Promise<DrainResult> {
    const result: DrainResult = {
      delivered: 0,
      refused: 0,
      expired: 0,
      deferred: 0,
      stopped: false,
    };
    // Appends from now on go to a new segment; this pass covers the ones closed here.
    const closed = await this.exclusive(async () => {
      await this.closeTail();
      return [...this.segments];
    });
    for (const n of closed) {
      const file = path.join(this.o.dir, segmentName(n));
      const data = await readFile(file);
      let offset = this.cursor;
      while (offset < data.length) {
        const end = data.indexOf(0x0a, offset);
        if (end < 0) break;
        const record = parseRecord(data.subarray(offset, end).toString('utf8'));
        let outcome: Delivery | 'expired';
        if (record === undefined || this.now() - record.at > this.o.maxAgeMs) outcome = 'expired';
        else outcome = await deliver(record);
        if (outcome === 'retry') {
          result.stopped = true;
          return result;
        }
        const next = end + 1;
        await this.exclusive(async () => {
          if (outcome === 'later' && record !== undefined) {
            // Unlimited: it already counted against the limit.
            await this.write(record, false);
          }
          this.cursor = next;
          this.records--;
          await this.saveCursor(n);
        });
        offset = next;
        if (outcome === 'delivered') result.delivered++;
        else if (outcome === 'refused') result.refused++;
        else if (outcome === 'later') result.deferred++;
        else result.expired++;
      }
      await this.exclusive(async () => {
        await rm(file, { force: true });
        this.segments = this.segments.filter((s) => s !== n);
        this.sizes.delete(n);
        this.cursor = 0;
        await rm(path.join(this.o.dir, CURSOR), { force: true });
      });
    }
    return result;
  }

  private async saveCursor(segment: number): Promise<void> {
    const file = path.join(this.o.dir, CURSOR);
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify({ segment, offset: this.cursor }));
    await rename(tmp, file);
  }

  /** Waits for a running drain and closes the segment being written. */
  async close(): Promise<void> {
    await this.draining?.catch(() => undefined);
    await this.exclusive(() => this.closeTail());
  }

  /** The files in the buffer's directory, for tests. */
  async files(): Promise<string[]> {
    return (await readdir(this.o.dir)).sort();
  }
}
