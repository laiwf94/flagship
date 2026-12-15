import type { Flag, Segment } from '@flagship/core';
import { Hub as StreamHub, type Change } from '@flagship/streaming';
import { parseTraceparent, type Tracer } from '@flagship/telemetry';
import pg from 'pg';
import type { Logger } from 'pino';
import type { Db } from '../db/database.js';
import type { Metrics } from '../metrics.js';
import { KEYS_CHANNEL } from '../services/apikeys.js';
import type { SnapshotBuilder } from '../storage/builder.js';
import { CHANGES_CHANNEL } from '../services/rulesets.js';

export { formatEvent, StreamLimitError, type Change, type Sink } from '@flagship/streaming';

export interface HubOptions {
  db: Db;
  databaseUrl: string;
  cache: SnapshotBuilder;
  metrics: Metrics;
  logger: Logger;
  /** Traces each fan-out, joined to the trace of the change that caused it. */
  tracer?: Tracer;
  heartbeatMs: number;
  maxStreams: number;
  maxStreamsPerKey: number;
  /** Bytes buffered for one client before it is considered too slow and dropped. */
  maxBufferedBytes?: number;
  /**
   * Other channels to LISTEN on through the same connection, each with its
   * handler. A handler is also called after a reconnect, when notifications
   * may have been missed.
   */
  channels?: Record<string, () => void>;
}

/** Changes after `version` from `ruleset_changes`, or undefined if some of them have been pruned. */
export async function changesSince(
  db: Db,
  environmentId: string,
  version: number,
): Promise<Change[] | undefined> {
  const rows = await db
    .selectFrom('ruleset_changes')
    .select(['version', 'kind', 'key', 'value', 'checksum'])
    .where('environment_id', '=', environmentId)
    .where('version', '>', version)
    .orderBy('version')
    .execute();
  if (rows.length > 0 && rows[0]?.version !== version + 1) return undefined;
  return rows.map((r) => ({
    version: r.version,
    kind: r.kind,
    key: r.key,
    value: (r.value ?? null) as Flag | Segment | null,
    checksum: r.checksum,
  }));
}

/**
 * The server's hub: the shared fan-out in @flagship/streaming, fed from
 * Postgres.
 *
 * Every change commits a row in ruleset_changes and a NOTIFY in the same
 * transaction. Each instance LISTENs, reads the rows it hasn't broadcast yet
 * and writes them to its own subscribers, so a change made through any
 * instance reaches streams held by every other one. The rows, not the
 * notification payloads, are the source of truth: NOTIFYs can be coalesced
 * or missed across a reconnect, and the catch-up read covers both.
 */
export class Hub extends StreamHub {
  private listener: pg.Client | null = null;
  private reconnect: NodeJS.Timeout | null = null;

  constructor(private readonly o: HubOptions) {
    super({
      source: {
        snapshot: (environmentId) => o.cache.get(environmentId),
        changesSince: (environmentId, version) => changesSince(o.db, environmentId, version),
      },
      logger: o.logger,
      ...(o.tracer === undefined ? {} : { tracer: o.tracer }),
      heartbeatMs: o.heartbeatMs,
      maxStreams: o.maxStreams,
      maxStreamsPerKey: o.maxStreamsPerKey,
      ...(o.maxBufferedBytes === undefined ? {} : { maxBufferedBytes: o.maxBufferedBytes }),
      onEvent: (event) => {
        o.metrics.streamEvents.inc({ event });
      },
      onDrop: (reason) => {
        o.metrics.streamDrops.inc({ reason });
      },
      onFanOut: (seconds, result) => {
        o.metrics.fanOutDuration.observe(seconds, { result });
      },
    });
    o.metrics.streams.collect(() => {
      const counts = this.counts();
      o.metrics.streams.set(counts.server, { kind: 'server' });
      o.metrics.streams.set(counts.client, { kind: 'client' });
    });
  }

  /** Changes after `version`, or undefined if some of them have been pruned. */
  changesSince(environmentId: string, version: number): Promise<Change[] | undefined> {
    return changesSince(this.o.db, environmentId, version);
  }

  async start(): Promise<void> {
    await this.listen();
    this.startHeartbeat();
  }

  private async listen(): Promise<void> {
    const client = new pg.Client({ connectionString: this.o.databaseUrl });
    client.on('notification', (msg) => {
      if (msg.channel === CHANGES_CHANNEL) this.onChange(msg.payload ?? '');
      else if (msg.channel === KEYS_CHANNEL) this.revoke(msg.payload ?? '');
      else this.o.channels?.[msg.channel]?.();
    });
    client.on('error', (err) => {
      this.o.logger.warn({ err }, 'change listener lost its connection');
      this.scheduleReconnect();
    });
    client.on('end', () => {
      this.scheduleReconnect();
    });
    await client.connect();
    await client.query(`LISTEN ${CHANGES_CHANNEL}`);
    await client.query(`LISTEN ${KEYS_CHANNEL}`);
    for (const channel of Object.keys(this.o.channels ?? {})) {
      if (!/^[a-z_]+$/.test(channel)) throw new Error(`invalid channel "${channel}"`);
      await client.query(`LISTEN ${channel}`);
    }
    this.listener = client;
  }

  private scheduleReconnect(): void {
    if (this.isClosed || this.reconnect !== null) return;
    this.listener = null;
    this.reconnect = setTimeout(() => {
      this.reconnect = null;
      this.listen()
        .then(() => {
          // Anything may have changed while we weren't listening.
          this.o.cache.invalidate();
          this.notifyAll();
          for (const handler of Object.values(this.o.channels ?? {})) handler();
        })
        .catch((err: unknown) => {
          this.o.logger.warn({ err }, 'change listener reconnect failed');
          this.scheduleReconnect();
        });
    }, 1000);
    this.reconnect.unref();
  }

  /** `<environment id>:<version>`, then `:<traceparent>` when the change was traced. */
  private onChange(payload: string): void {
    const [environmentId, , traceparent] = payload.split(':');
    if (environmentId === undefined || environmentId === '') return;
    this.o.cache.invalidate(environmentId);
    this.notify(environmentId, parseTraceparent(traceparent));
  }

  override async close(): Promise<void> {
    // super.close() marks the hub closed before it first waits, so no new
    // reconnect can be scheduled after this one is cleared.
    const closing = super.close();
    if (this.reconnect !== null) clearTimeout(this.reconnect);
    this.reconnect = null;
    await closing;
    const listener = this.listener;
    this.listener = null;
    if (listener !== null) {
      listener.removeAllListeners('end');
      listener.removeAllListeners('error');
      listener.on('error', () => undefined);
      await listener.end().catch(() => undefined);
    }
  }
}
