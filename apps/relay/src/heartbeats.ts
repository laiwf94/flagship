import { MAX_HEARTBEAT_INSTANCES, type HeartbeatInstance } from '@flagship/core';
import type { Logger } from './log.js';

/** What the upstream made of one batch. */
export type HeartbeatDelivery =
  | { result: 'delivered'; intervalSeconds?: number }
  /** The upstream could not take it now (unreachable, 5xx, 429): keep the beats for the next round. */
  | { result: 'retry' }
  /** The upstream refused it for good (key revoked, invalid): drop the beats. */
  | { result: 'refused'; status: number };

export type HeartbeatSender = (
  raw: string,
  instances: HeartbeatInstance[],
) => Promise<HeartbeatDelivery>;

export interface HeartbeatCollectorOptions {
  send: HeartbeatSender;
  logger: Logger;
  /** Most instances held across all keys; beats from new instances past it are refused. */
  limit: number;
  /** How soon a key the collector has not sent for lately is sent, so new SDKs show up quickly. */
  firstDelayMs: number;
  /** The interval to keep until the upstream names one. */
  intervalSeconds: number;
  /** Requests in flight at once when many keys are due together. */
  concurrency?: number;
  now?: () => number;
}

interface Held {
  beat: HeartbeatInstance;
  /** When the relay received it. */
  at: number;
}

interface KeyEntry {
  raw: string;
  held: Map<string, Held>;
  /** When this key's beats are next sent. */
  nextAt: number;
  /** When a batch for this key last went out, to keep one per interval. */
  sentAt: number;
  sending: boolean;
}

export interface HeartbeatStats {
  /** Instances taken from SDKs. */
  accepted: number;
  /** Instances refused because the collector was full. */
  refused: number;
  /** Instances the upstream took. */
  forwarded: number;
  /** Instances dropped: refused upstream, or too old to send by the time the upstream was back. */
  dropped: number;
  /** Upstream requests by outcome. */
  requests: { delivered: number; retry: number; refused: number };
}

/**
 * Collects the heartbeats of every SDK behind a relay and sends them on with
 * one request per key per interval, rather than one per SDK per interval.
 *
 * Each key keeps the latest beat of each instance, so memory is bounded by
 * distinct instances and a key's batch holds each instance once however
 * often it beat. Batches go out under the key the SDKs used, so the server
 * records the same key kind it would have seen directly; more than 500
 * instances behind one key go out as several requests in the same round.
 *
 * A beat that can't be delivered is kept for the next round unless a newer
 * one from the same instance arrived, but only while it is at most two
 * intervals old: the server stamps an instance as seen when the batch
 * arrives, so an older beat would make a stopped app look alive.
 */
export class HeartbeatCollector {
  private readonly keys = new Map<string, KeyEntry>();
  private timer: NodeJS.Timeout | null = null;
  private timerAt = Infinity;
  private instances = 0;
  private closed = false;
  private interval: number;
  private readonly now: () => number;
  readonly stats: HeartbeatStats = {
    accepted: 0,
    refused: 0,
    forwarded: 0,
    dropped: 0,
    requests: { delivered: 0, retry: 0, refused: 0 },
  };

  constructor(private readonly o: HeartbeatCollectorOptions) {
    this.interval = o.intervalSeconds;
    this.now = o.now ?? Date.now;
  }

  /** The interval SDKs are asked to keep: the upstream's, once it has answered. */
  get intervalSeconds(): number {
    return this.interval;
  }

  /** Instances held, waiting for their key's next round. */
  get size(): number {
    return this.instances;
  }

  /** Keys the collector sends for. */
  get keyCount(): number {
    return this.keys.size;
  }

  /** Holds every beat in the batch, or none of them when the bound would be passed. */
  offer(keyId: string, raw: string, beats: readonly HeartbeatInstance[]): boolean {
    const now = this.now();
    let entry = this.keys.get(keyId);
    let fresh = 0;
    for (const b of beats) if (entry?.held.has(b.id) !== true) fresh++;
    if (this.instances + fresh > this.o.limit) {
      this.stats.refused += beats.length;
      return false;
    }
    if (entry === undefined) {
      entry = {
        raw,
        held: new Map(),
        nextAt: now + this.o.firstDelayMs,
        sentAt: -Infinity,
        sending: false,
      };
      this.keys.set(keyId, entry);
    }
    entry.raw = raw;
    if (entry.held.size === 0 && !entry.sending) {
      // A key quiet for a while is sent soon; otherwise it keeps one batch per interval.
      entry.nextAt = Math.max(now + this.o.firstDelayMs, entry.sentAt + this.interval * 1000);
    }
    for (const b of beats) entry.held.set(b.id, { beat: b, at: now });
    this.instances += fresh;
    this.stats.accepted += beats.length;
    this.schedule();
    return true;
  }

  /** Drops what is held for a key the upstream no longer accepts. */
  forget(keyId: string): void {
    const entry = this.keys.get(keyId);
    if (entry === undefined) return;
    this.instances -= entry.held.size;
    this.stats.dropped += entry.held.size;
    this.keys.delete(keyId);
  }

  /** Sends every key that is due (or every key holding beats, with `all`). */
  async flush(all = false): Promise<void> {
    const now = this.now();
    const idleCutoff = now - 3 * this.interval * 1000;
    const due: [string, KeyEntry][] = [];
    for (const [keyId, entry] of this.keys) {
      if (entry.sending) continue;
      if (entry.held.size === 0) {
        if (entry.sentAt < idleCutoff) this.keys.delete(keyId);
        continue;
      }
      if (all || entry.nextAt <= now) due.push([keyId, entry]);
    }
    const workers = Math.max(1, Math.min(this.o.concurrency ?? 8, due.length));
    let next = 0;
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (next < due.length) {
          const [keyId, entry] = due[next++] as [string, KeyEntry];
          await this.sendKey(keyId, entry);
        }
      }),
    );
    this.schedule();
  }

  /** Stops the timer; what is held is not sent. */
  close(): void {
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private async sendKey(keyId: string, entry: KeyEntry): Promise<void> {
    const now = this.now();
    const oldest = now - 2 * this.interval * 1000;
    const batch: Held[] = [];
    for (const h of entry.held.values()) {
      if (h.at >= oldest) batch.push(h);
      else this.stats.dropped++;
    }
    this.instances -= entry.held.size;
    entry.held = new Map();
    entry.sending = true;
    entry.sentAt = now;
    entry.nextAt = now + this.interval * 1000;
    try {
      for (let i = 0; i < batch.length; i += MAX_HEARTBEAT_INSTANCES) {
        const chunk = batch.slice(i, i + MAX_HEARTBEAT_INSTANCES);
        let delivery: HeartbeatDelivery;
        try {
          delivery = await this.o.send(
            entry.raw,
            chunk.map((h) => h.beat),
          );
        } catch {
          delivery = { result: 'retry' };
        }
        this.stats.requests[delivery.result]++;
        if (delivery.result === 'delivered') {
          this.stats.forwarded += chunk.length;
          if (delivery.intervalSeconds !== undefined) this.interval = delivery.intervalSeconds;
        } else if (delivery.result === 'refused') {
          this.stats.dropped += chunk.length;
          this.o.logger.warn(
            { status: delivery.status, key: keyId.slice(0, 12), instances: chunk.length },
            'the upstream refused SDK heartbeats; dropping them',
          );
        } else {
          // Kept for the next round, with whatever has not been tried yet.
          this.requeue(keyId, batch.slice(i));
          return;
        }
      }
    } finally {
      entry.sending = false;
    }
  }

  private requeue(keyId: string, beats: readonly Held[]): void {
    const entry = this.keys.get(keyId);
    if (entry === undefined) {
      this.stats.dropped += beats.length;
      return;
    }
    for (const h of beats) {
      if (entry.held.has(h.beat.id)) continue; // a newer beat came meanwhile
      if (this.instances >= this.o.limit) {
        this.stats.dropped++;
        continue;
      }
      entry.held.set(h.beat.id, h);
      this.instances++;
    }
  }

  private schedule(): void {
    if (this.closed) return;
    let at = Infinity;
    for (const entry of this.keys.values()) {
      if (entry.held.size > 0 && !entry.sending && entry.nextAt < at) at = entry.nextAt;
    }
    if (at === Infinity || (this.timer !== null && this.timerAt <= at)) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.timerAt = Infinity;
        this.flush().catch((err: unknown) => {
          this.o.logger.warn({ err }, 'could not send SDK heartbeats');
          this.schedule();
        });
      },
      Math.max(0, at - this.now()),
    );
    this.timer.unref();
  }
}
