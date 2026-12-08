import { createHash } from 'node:crypto';
import type { KeyKind } from '@flagship/streaming';

/** What the upstream server says about a key: GET /sdk/v1/environment. */
export interface KeyDetails {
  kind: KeyKind;
  project: string;
  environment: string;
  environmentProtected: boolean;
}

export interface KeyInfo extends KeyDetails {
  /** SHA-256 of the key, so logs and metrics never hold the secret. */
  keyId: string;
  /** `<project>/<environment>`: what the relay files streams and rulesets under. */
  environmentId: string;
}

/** The upstream answered, and the key is unknown or revoked. */
export interface Rejected {
  rejected: true;
}

/**
 * Asks the upstream server about a key. Resolves with its details, or with
 * `{ rejected: true }` when the server refuses it; throws UpstreamError when
 * the server can't say (unreachable, timing out, 5xx or 429).
 */
export type KeyLookup = (raw: string) => Promise<KeyDetails | Rejected>;

export class UpstreamError extends Error {}

export interface KeyCacheOptions {
  lookup: KeyLookup;
  /** How long an accepted key is trusted before it is checked again. */
  ttlMs: number;
  /** How long a refused key is refused without asking upstream again. */
  negativeTtlMs: number;
  /** Keys remembered at most; the least recently used go first. */
  maxEntries: number;
  /** Whether a key still has open streams, which keeps it from being forgotten. */
  inUse?: (keyId: string) => boolean;
  /** A key that was accepted has now been refused upstream. */
  onRevoked?: (info: KeyInfo, raw: string) => void;
  now?: () => number;
}

interface Entry {
  raw: string;
  info: KeyInfo | null;
  expires: number;
  pending: Promise<KeyInfo | null> | null;
}

/** Server and client keys: a prefix and 256 random bits in base64url. */
const KEY_PATTERN = /^fs[sc]_[A-Za-z0-9_-]{43}$/;

export function keyId(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export interface KeyCacheStats {
  hits: number;
  lookups: number;
  rejected: number;
  failures: number;
}

/**
 * Remembers which keys the upstream server accepts, so a relay answers
 * thousands of reconnecting SDKs with at most one upstream check per key
 * and TTL.
 *
 * Lookups are single-flight per key. A key the server refused is refused
 * again for `negativeTtlMs` without asking (so a flood of bad keys costs
 * the server one request per key per few seconds); one that doesn't even
 * look like a key is never sent upstream. When an accepted key's TTL runs
 * out it is still served while one check runs in the background, and when
 * the server can't be reached it keeps being served: the relay must not
 * cut off every app because the server is down. `sweep()` checks every key
 * that has open streams, so a revoked key's streams close within one TTL.
 */
export class KeyCache {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  readonly stats: KeyCacheStats = { hits: 0, lookups: 0, rejected: 0, failures: 0 };

  constructor(private readonly o: KeyCacheOptions) {
    this.now = o.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * The key's details, or undefined when it is not a key or the upstream
   * refused it. Throws UpstreamError when the key has never been checked
   * and the upstream can't be asked.
   */
  async get(raw: string): Promise<KeyInfo | undefined> {
    if (!KEY_PATTERN.test(raw)) return undefined;
    const id = keyId(raw);
    const entry = this.entries.get(id);
    if (entry !== undefined) {
      // Most recently used goes last, so eviction takes the oldest first.
      this.entries.delete(id);
      this.entries.set(id, entry);
      if (entry.expires > this.now()) {
        this.stats.hits++;
        return entry.info ?? undefined;
      }
      if (entry.info !== null) {
        // Stale but accepted: answer now, check in the background.
        this.stats.hits++;
        void this.refresh(id, entry).catch(() => undefined);
        return entry.info;
      }
    }
    const fresh = entry ?? this.add(id, raw);
    return (await this.refresh(id, fresh)) ?? undefined;
  }

  /** The details of a key that has been accepted and not forgotten since. */
  peek(id: string): { raw: string; info: KeyInfo } | undefined {
    const entry = this.entries.get(id);
    return entry === undefined || entry.info === null
      ? undefined
      : { raw: entry.raw, info: entry.info };
  }

  /** Checks every accepted key that has open streams (or `extra`) with the upstream. */
  async sweep(extra: Iterable<string> = []): Promise<void> {
    const ids = new Set(extra);
    for (const [id, entry] of this.entries) {
      if (entry.info !== null && this.o.inUse?.(id) === true) ids.add(id);
    }
    await Promise.all(
      [...ids].map(async (id) => {
        const entry = this.entries.get(id);
        if (entry === undefined) return;
        await this.refresh(id, entry).catch(() => undefined);
      }),
    );
  }

  private add(id: string, raw: string): Entry {
    const entry: Entry = { raw, info: null, expires: 0, pending: null };
    this.entries.set(id, entry);
    this.evict();
    return entry;
  }

  private evict(): void {
    if (this.entries.size <= this.o.maxEntries) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.o.maxEntries) return;
      if (entry.pending !== null || this.o.inUse?.(id) === true) continue;
      this.entries.delete(id);
    }
  }

  private refresh(id: string, entry: Entry): Promise<KeyInfo | null> {
    if (entry.pending !== null) return entry.pending;
    const run = async (): Promise<KeyInfo | null> => {
      this.stats.lookups++;
      let answer: KeyDetails | Rejected;
      try {
        answer = await this.o.lookup(entry.raw);
      } catch (err) {
        this.stats.failures++;
        // Keep serving a key we accepted before; try again soon.
        if (entry.info !== null) {
          entry.expires = this.now() + Math.min(this.o.ttlMs, this.o.negativeTtlMs);
          return entry.info;
        }
        if (this.entries.get(id) === entry) this.entries.delete(id);
        throw err instanceof UpstreamError ? err : new UpstreamError(String(err));
      }
      if ('rejected' in answer) {
        this.stats.rejected++;
        const before = entry.info;
        entry.info = null;
        entry.expires = this.now() + this.o.negativeTtlMs;
        if (before !== null) this.o.onRevoked?.(before, entry.raw);
        return null;
      }
      entry.info = {
        ...answer,
        keyId: id,
        environmentId: `${answer.project}/${answer.environment}`,
      };
      entry.expires = this.now() + this.o.ttlMs;
      return entry.info;
    };
    const pending = run().finally(() => {
      entry.pending = null;
    });
    entry.pending = pending;
    return pending;
  }
}

/** A KeyLookup that asks a flagship server's GET /sdk/v1/environment. */
export function upstreamLookup(upstream: string, timeoutMs: number): KeyLookup {
  const url = new URL('/sdk/v1/environment', upstream).toString();
  return async (raw) => {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { authorization: `Bearer ${raw}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new UpstreamError(`could not reach the upstream: ${(err as Error).message}`);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      return { rejected: true };
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new UpstreamError(`the upstream answered ${res.status}`);
    }
    const body = (await res.json()) as Record<string, unknown>;
    const { project, environment, keyKind } = body;
    if (
      typeof project !== 'string' ||
      typeof environment !== 'string' ||
      (keyKind !== 'server' && keyKind !== 'client')
    ) {
      throw new UpstreamError('the upstream described the key in a form this relay does not know');
    }
    return {
      kind: keyKind,
      project,
      environment,
      environmentProtected: body['protected'] === true,
    };
  };
}
