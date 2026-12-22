import { encodeTracesJson, type Scope } from './otlp.js';
import type { Attributes, ReadableSpan, SpanProcessor } from './tracer.js';

export type ExportResult = 'exported' | 'dropped' | 'rejected' | 'failed';

export interface OtlpExporterOptions {
  /**
   * The collector's base URL, such as http://collector:4318; `/v1/traces` is
   * added unless the URL already ends with it.
   */
  endpoint: string;
  /** Extra request headers, such as a collector's authorization. */
  headers?: Record<string, string>;
  /** Describes this process: service.name and the like. */
  resource?: Attributes;
  scope?: Scope;
  /** Spans held while waiting to be sent; more are dropped and counted. */
  maxQueueSize?: number;
  /** Most spans in one request; a full batch is sent at once. */
  maxBatchSize?: number;
  /** Longest a span waits before its batch is sent. */
  delayMs?: number;
  /** Deadline for one request. */
  timeoutMs?: number;
  /** Further tries after a 429, 502, 503, 504, timeout or connection error. */
  maxRetries?: number;
  /** First retry delay, doubled each time, unless the collector sends Retry-After. */
  retryBaseMs?: number;
  /** For tests. */
  fetch?: typeof globalThis.fetch;
  /** Called with span counts by outcome, for metrics. */
  onResult?: (result: ExportResult, spans: number) => void;
  /** Called when a batch is given up on. */
  onError?: (err: Error) => void;
}

const RETRYABLE = new Set([429, 502, 503, 504]);
/** Longest Retry-After honoured; a collector asking for more gets this much. */
const MAX_RETRY_AFTER_MS = 30_000;

export function tracesUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (!url.pathname.endsWith('/v1/traces')) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`;
  }
  return url.toString();
}

/** Retry-After as seconds or an HTTP date, in milliseconds from now. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null || header.trim() === '') return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * Sends spans to an OpenTelemetry collector over OTLP/HTTP with JSON bodies,
 * in batches, one request at a time.
 *
 * A span joins a bounded queue when it ends; nothing on the request path
 * waits for the network. The queue is sent when it holds a full batch or
 * when its oldest span has waited `delayMs`. When the collector is slow or
 * down the queue fills and further spans are dropped and counted rather than
 * held: tracing must never cost the server its memory.
 */
export class OtlpHttpExporter implements SpanProcessor {
  readonly url: string;
  private readonly queue: ReadableSpan[] = [];
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private closed = false;
  private readonly headers: Record<string, string>;
  private readonly resource: Attributes;
  private readonly scope: Scope;
  private readonly maxQueueSize: number;
  private readonly maxBatchSize: number;
  private readonly delayMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly fetch: typeof globalThis.fetch;
  private readonly waits = new Set<{ timer: NodeJS.Timeout; done: () => void }>();
  // A plain field, not a parameter property: this module also runs straight
  // from source on the exporter thread in tests, where Node only strips types.
  private readonly options: OtlpExporterOptions;

  constructor(options: OtlpExporterOptions) {
    this.options = options;
    this.url = tracesUrl(options.endpoint);
    this.headers = { ...options.headers, 'content-type': 'application/json' };
    this.resource = options.resource ?? {};
    this.scope = options.scope ?? { name: 'flagship' };
    this.maxQueueSize = options.maxQueueSize ?? 2048;
    this.maxBatchSize = Math.min(options.maxBatchSize ?? 512, this.maxQueueSize);
    this.delayMs = options.delayMs ?? 5000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseMs = options.retryBaseMs ?? 500;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** Spans waiting to be sent. */
  get queued(): number {
    return this.queue.length;
  }

  onEnd(span: ReadableSpan): void {
    if (this.closed || this.queue.length >= this.maxQueueSize) {
      this.options.onResult?.('dropped', 1);
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= this.maxBatchSize) void this.flush(false);
    else this.schedule();
  }

  /** Sends everything queued, including spans that end while it runs. */
  async forceFlush(): Promise<void> {
    while (this.queue.length > 0 || this.inflight !== null) await this.flush();
  }

  /**
   * Stops taking spans and sends what is queued. Retry waits are cut short:
   * a stopping process tries each remaining batch at most twice, without
   * waiting in between, then lets go.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const wait of this.waits) {
      clearTimeout(wait.timer);
      wait.done();
    }
    this.waits.clear();
    await this.forceFlush();
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
    this.timer.unref();
  }

  /**
   * Starts sending, unless a send is running already. `all` sends a partial
   * last batch too; otherwise only full batches go, and the rest waits for
   * the timer.
   */
  private flush(all = true): Promise<void> {
    if (all && this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.inflight ??= this.drain(all).finally(() => {
      this.inflight = null;
      if (this.queue.length > 0) this.schedule();
    });
    return this.inflight;
  }

  private async drain(all: boolean): Promise<void> {
    while (this.queue.length >= this.maxBatchSize || (all && this.queue.length > 0)) {
      await this.send(this.queue.splice(0, this.maxBatchSize));
    }
  }

  private async send(batch: ReadableSpan[]): Promise<void> {
    const body = await encodeTracesJson(batch, this.resource, this.scope);
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let wait = this.retryBaseMs * 2 ** attempt;
      try {
        const res = await this.fetch(this.url, {
          method: 'POST',
          headers: this.headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        if (res.ok) {
          const rejected = Math.min(batch.length, rejectedSpans(text));
          this.options.onResult?.('exported', batch.length - rejected);
          if (rejected > 0) this.options.onResult?.('rejected', rejected);
          return;
        }
        lastError = new Error(`OTLP export answered ${res.status}: ${text.slice(0, 200)}`);
        if (!RETRYABLE.has(res.status)) break;
        const after = retryAfterMs(res.headers.get('retry-after'));
        if (after !== undefined) wait = Math.min(after, MAX_RETRY_AFTER_MS);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt >= this.maxRetries) break;
      if (!this.closed) await this.sleep(wait);
      else if (attempt > 0) break;
    }
    this.options.onResult?.('failed', batch.length);
    this.options.onError?.(lastError ?? new Error('OTLP export failed'));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wait = {
        timer: setTimeout(() => {
          this.waits.delete(wait);
          resolve();
        }, ms),
        done: resolve,
      };
      wait.timer.unref();
      this.waits.add(wait);
    });
  }
}

/** `partialSuccess.rejectedSpans` from a collector's answer, 0 when absent. */
function rejectedSpans(text: string): number {
  if (text === '') return 0;
  try {
    const body = JSON.parse(text) as { partialSuccess?: { rejectedSpans?: string | number } };
    const n = Number(body.partialSuccess?.rejectedSpans ?? 0);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}
