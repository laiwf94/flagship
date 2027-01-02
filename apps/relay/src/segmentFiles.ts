import { createHash } from 'node:crypto';
import { BIG_SEGMENT_HEADER_BYTES, BIG_SEGMENT_LIMITS } from '@flagship/core';

/** The largest membership file there can be: a header and a million 8-byte hashes. */
export const MAX_SEGMENT_FILE_BYTES = BIG_SEGMENT_HEADER_BYTES + BIG_SEGMENT_LIMITS.keys * 8;

export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** What asking for a file came to. */
export type SegmentFileResult =
  | { kind: 'file'; bytes: Uint8Array; from: 'cache' | 'upstream' }
  | { kind: 'missing' }
  | { kind: 'refused'; status: number; body: string; contentType: string }
  | { kind: 'unavailable'; reason: string };

/** Counts for /metrics, by how each request was answered. */
export interface SegmentFileStats {
  cached: number;
  fetched: number;
  missing: number;
  failed: number;
}

export interface SegmentFileCacheOptions {
  /** Bytes of files kept; 0 keeps none and passes every request through. */
  maxBytes: number;
  /**
   * Asks the upstream for a file under a server key of the environment, with
   * `If-None-Match` when the relay holds the bytes already.
   */
  fetch: (sha256: string, raw: string, ifNoneMatch: boolean) => Promise<Response>;
}

interface Entry {
  bytes: Uint8Array;
  /** Environments the upstream has said hold this file. */
  environments: Set<string>;
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Reads a body of at most `limit` bytes, or undefined when it is longer. */
async function readLimited(res: Response, limit: number): Promise<Uint8Array | undefined> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > limit || res.body === null) {
    await res.body?.cancel();
    return res.body === null ? new Uint8Array(0) : undefined;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Membership files on their way from the upstream to SDKs. A file is named
 * by its SHA-256 for good, so once the relay has checked the bytes against
 * the hash it can serve them to every SDK of an environment the upstream
 * said holds the file, without asking again and while the upstream is down.
 * Files are kept per hash, least recently used first out, within `maxBytes`;
 * another environment's SDK gets them only after the upstream has answered a
 * conditional request for that environment with 304.
 *
 * Concurrent requests for the same file and environment share one upstream
 * request, so a fleet of SDKs swapping to a new ruleset fetches it once.
 */
export class SegmentFileCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<SegmentFileResult>>();
  private held = 0;
  readonly stats: SegmentFileStats = { cached: 0, fetched: 0, missing: 0, failed: 0 };

  constructor(private readonly o: SegmentFileCacheOptions) {}

  /** Bytes of files held. */
  get bytes(): number {
    return this.held;
  }

  /** Files held. */
  get size(): number {
    return this.entries.size;
  }

  /** Whether an environment's SDKs can be served this file without the upstream. */
  holds(environmentId: string, sha256: string): boolean {
    return this.entries.get(sha256)?.environments.has(environmentId) === true;
  }

  /** The file `sha256` for an SDK of `environmentId`, asking the upstream with `raw` if need be. */
  async get(environmentId: string, sha256: string, raw: string): Promise<SegmentFileResult> {
    const entry = this.entries.get(sha256);
    if (entry?.environments.has(environmentId) === true) {
      this.touch(sha256, entry);
      this.stats.cached++;
      return { kind: 'file', bytes: entry.bytes, from: 'cache' };
    }
    const id = `${environmentId}\u0000${sha256}`;
    let pending = this.inflight.get(id);
    if (pending === undefined) {
      pending = this.fetch(environmentId, sha256, raw).finally(() => {
        this.inflight.delete(id);
      });
      this.inflight.set(id, pending);
    }
    const result = await pending;
    if (result.kind === 'file') this.stats.fetched++;
    else if (result.kind === 'missing') this.stats.missing++;
    else this.stats.failed++;
    return result;
  }

  /** Forgets that an environment holds files, as when the relay stops following it. */
  forgetEnvironment(environmentId: string): void {
    for (const e of this.entries.values()) e.environments.delete(environmentId);
  }

  private async fetch(
    environmentId: string,
    sha256: string,
    raw: string,
  ): Promise<SegmentFileResult> {
    const known = this.entries.get(sha256);
    let res: Response;
    try {
      res = await this.o.fetch(sha256, raw, known !== undefined);
    } catch (err) {
      return { kind: 'unavailable', reason: `the upstream could not be reached: ${String(err)}` };
    }
    if (res.status === 304 && known !== undefined) {
      await res.body?.cancel();
      known.environments.add(environmentId);
      this.touch(sha256, known);
      return { kind: 'file', bytes: known.bytes, from: 'upstream' };
    }
    if (res.status === 404) {
      await res.body?.cancel();
      return { kind: 'missing' };
    }
    if (res.status >= 500 || res.status === 429 || res.status === 304) {
      await res.body?.cancel();
      return { kind: 'unavailable', reason: `the upstream answered ${res.status}` };
    }
    if (!res.ok) {
      return {
        kind: 'refused',
        status: res.status,
        body: await res.text(),
        contentType: res.headers.get('content-type') ?? 'application/json; charset=utf-8',
      };
    }
    let bytes: Uint8Array | undefined;
    try {
      bytes = await readLimited(res, MAX_SEGMENT_FILE_BYTES);
    } catch (err) {
      return { kind: 'unavailable', reason: `the upstream stopped sending: ${String(err)}` };
    }
    if (bytes === undefined) {
      return { kind: 'unavailable', reason: 'the upstream sent more than a membership file holds' };
    }
    // Only bytes that match their name are passed on or kept.
    if (sha256Hex(bytes) !== sha256) {
      return { kind: 'unavailable', reason: 'the upstream sent bytes that do not match the hash' };
    }
    this.keep(environmentId, sha256, bytes);
    return { kind: 'file', bytes, from: 'upstream' };
  }

  private touch(sha256: string, entry: Entry): void {
    this.entries.delete(sha256);
    this.entries.set(sha256, entry);
  }

  private keep(environmentId: string, sha256: string, bytes: Uint8Array): void {
    const existing = this.entries.get(sha256);
    if (existing !== undefined) {
      existing.environments.add(environmentId);
      this.touch(sha256, existing);
      return;
    }
    if (bytes.length > this.o.maxBytes) return;
    for (const [key, e] of this.entries) {
      if (this.held + bytes.length <= this.o.maxBytes) break;
      this.entries.delete(key);
      this.held -= e.bytes.length;
    }
    this.entries.set(sha256, { bytes, environments: new Set([environmentId]) });
    this.held += bytes.length;
  }
}
