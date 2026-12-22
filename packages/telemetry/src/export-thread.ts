import { Worker } from 'node:worker_threads';
import { OtlpHttpExporter, type ExportResult, type OtlpExporterOptions } from './exporter.js';
import type { ReadableSpan, SpanProcessor } from './tracer.js';

/**
 * What the exporter thread is started with: the exporter's options that are
 * plain data. Callbacks stay on the calling thread.
 */
export type ExportThreadSetup = Omit<OtlpExporterOptions, 'fetch' | 'onResult' | 'onError'>;

/** Messages to the exporter thread. */
export type ToExportThread =
  | { op: 'spans'; spans: ReadableSpan[] }
  | { op: 'flush'; id: number }
  | { op: 'shutdown'; id: number };

/** Messages from the exporter thread. */
export type FromExportThread =
  | { op: 'result'; result: ExportResult; spans: number }
  | { op: 'error'; message: string }
  | { op: 'done'; id: number };

/** The calling thread's end of the exporter thread: a Worker, or a stand-in in tests. */
export interface ExportThread {
  postMessage(message: ToExportThread): void;
  on(event: 'message', listener: (message: FromExportThread) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  ref(): void;
  unref(): void;
  terminate(): Promise<number>;
}

/** The exporter thread's end: the Worker's parentPort. */
export interface ExportThreadPort {
  postMessage(message: FromExportThread): void;
  on(event: 'message', listener: (message: ToExportThread) => void): unknown;
}

/**
 * Runs on the exporter thread: an OtlpHttpExporter fed with the spans the
 * calling thread posts. Each post is a batch the calling thread has already
 * made, so it is sent straight away rather than waiting for a timer of its
 * own. Outcomes and errors go back as messages, for metrics and logs.
 */
export function serveExports(
  port: ExportThreadPort,
  setup: ExportThreadSetup,
  fetch?: typeof globalThis.fetch,
): OtlpHttpExporter {
  const exporter = new OtlpHttpExporter({
    ...setup,
    ...(fetch === undefined ? {} : { fetch }),
    onResult: (result, spans) => {
      port.postMessage({ op: 'result', result, spans });
    },
    onError: (err) => {
      port.postMessage({ op: 'error', message: err.message });
    },
  });
  port.on('message', (message) => {
    if (message.op === 'spans') {
      for (const span of message.spans) exporter.onEnd(span);
      void exporter.forceFlush();
    } else {
      const { id } = message;
      const done = message.op === 'flush' ? exporter.forceFlush() : exporter.shutdown();
      void done.then(() => {
        port.postMessage({ op: 'done', id });
      });
    }
  });
  return exporter;
}

/**
 * A span as it crosses to the exporter thread: only what OTLP encodes, as
 * plain data, so the structured clone copies nothing else.
 */
function toPlain(span: ReadableSpan): ReadableSpan {
  const { traceId, spanId, sampled, tracestate } = span.context;
  return {
    context:
      tracestate === undefined
        ? { traceId, spanId, sampled }
        : { traceId, spanId, sampled, tracestate },
    parentSpanId: span.parentSpanId,
    name: span.name,
    kind: span.kind,
    startMs: span.startMs,
    endMs: span.endMs,
    attributes: span.attributes,
    events: span.events,
    status: span.status,
  };
}

/**
 * Starts the exporter thread. From the build it runs export-worker.js. In
 * tests the package runs from source: Node strips the types, and a resolve
 * hook maps each module's `.js` imports to the `.ts` files beside them.
 */
export function startExportThread(setup: ExportThreadSetup): ExportThread {
  if (!import.meta.url.endsWith('.ts')) {
    return new Worker(new URL('./export-worker.js', import.meta.url), {
      workerData: setup,
      name: 'otlp-export',
    });
  }
  const source = `
    const { registerHooks } = require('node:module');
    registerHooks({
      resolve(specifier, context, next) {
        try {
          return next(specifier, context);
        } catch (err) {
          if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw err;
          return next(specifier.slice(0, -3) + '.ts', context);
        }
      },
    });
    import(${JSON.stringify(new URL('./export-worker.ts', import.meta.url).href)});
  `;
  return new Worker(source, { eval: true, workerData: setup, name: 'otlp-export' });
}

export interface ThreadedExporterOptions extends OtlpExporterOptions {
  /** Starts the exporter thread; tests pass a stand-in. */
  startThread?: (setup: ExportThreadSetup) => ExportThread;
}

/**
 * Sends spans to an OpenTelemetry collector like OtlpHttpExporter, but
 * encodes and sends them on a thread of its own, so neither the JSON nor the
 * HTTP requests take time from the event loop serving requests.
 *
 * The queue stays on the calling thread: a span is held until a full batch
 * is ready or the oldest has waited `delayMs`, and the batch is then posted
 * to the thread in one message. The queue bound counts every span not yet
 * sent, here or on the thread, and spans past it are dropped and counted, as
 * with OtlpHttpExporter. If the thread dies, the spans it held are counted as
 * failed and the next batch starts a new one.
 */
export class ThreadedOtlpExporter implements SpanProcessor {
  private batch: ReadableSpan[] = [];
  /** Spans taken and not yet reported back by the thread as exported, failed or dropped. */
  private outstanding = 0;
  private timer: NodeJS.Timeout | null = null;
  private thread: ExportThread | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, () => void>();
  private closed = false;
  private readonly setup: ExportThreadSetup;
  private readonly maxQueueSize: number;
  private readonly maxBatchSize: number;
  private readonly delayMs: number;
  private readonly options: ThreadedExporterOptions;

  constructor(options: ThreadedExporterOptions) {
    this.options = options;
    this.maxQueueSize = options.maxQueueSize ?? 2048;
    this.maxBatchSize = Math.min(options.maxBatchSize ?? 512, this.maxQueueSize);
    this.delayMs = options.delayMs ?? 5000;
    // Only the options that are plain data cross to the thread. Batches
    // arrive there already made, so it sends each one when it comes.
    const setup: ExportThreadSetup = {
      endpoint: options.endpoint,
      maxQueueSize: this.maxQueueSize,
      maxBatchSize: this.maxBatchSize,
    };
    if (options.headers !== undefined) setup.headers = options.headers;
    if (options.resource !== undefined) setup.resource = options.resource;
    if (options.scope !== undefined) setup.scope = options.scope;
    if (options.delayMs !== undefined) setup.delayMs = options.delayMs;
    if (options.timeoutMs !== undefined) setup.timeoutMs = options.timeoutMs;
    if (options.maxRetries !== undefined) setup.maxRetries = options.maxRetries;
    if (options.retryBaseMs !== undefined) setup.retryBaseMs = options.retryBaseMs;
    this.setup = setup;
  }

  /** Spans not yet sent, on either thread. */
  get queued(): number {
    return this.outstanding;
  }

  onEnd(span: ReadableSpan): void {
    if (this.closed || this.outstanding >= this.maxQueueSize) {
      this.options.onResult?.('dropped', 1);
      return;
    }
    this.outstanding++;
    this.batch.push(span);
    if (this.batch.length >= this.maxBatchSize) this.post();
    else if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.post();
      }, this.delayMs);
      this.timer.unref();
    }
  }

  /** Sends everything taken so far and resolves once the thread has. */
  forceFlush(): Promise<void> {
    this.post();
    return this.request('flush');
  }

  /** Stops taking spans, sends what is held and stops the thread. */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.post();
    await this.request('shutdown');
    const thread = this.thread;
    this.thread = null;
    if (thread !== null) await thread.terminate();
  }

  private post(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.batch.length === 0) return;
    const spans = this.batch.map(toPlain);
    this.batch = [];
    this.ensureThread().postMessage({ op: 'spans', spans });
  }

  private request(op: 'flush' | 'shutdown'): Promise<void> {
    if (this.thread === null) return Promise.resolve();
    const thread = this.thread;
    const id = this.nextId++;
    // Keep the process up until the thread answers: a stopping server waits here.
    if (this.pending.size === 0) thread.ref();
    const answered = new Promise<void>((resolve) => {
      this.pending.set(id, resolve);
    });
    thread.postMessage({ op, id });
    return answered;
  }

  private ensureThread(): ExportThread {
    if (this.thread !== null) return this.thread;
    const thread = (this.options.startThread ?? startExportThread)(this.setup);
    thread.unref();
    thread.on('message', (message) => {
      if (thread !== this.thread) return;
      this.receive(message);
    });
    thread.on('error', (err) => {
      this.options.onError?.(err);
    });
    thread.on('exit', () => {
      if (thread === this.thread) this.lost();
    });
    this.thread = thread;
    return thread;
  }

  private receive(message: FromExportThread): void {
    if (message.op === 'result') {
      this.outstanding = Math.max(0, this.outstanding - message.spans);
      this.options.onResult?.(message.result, message.spans);
    } else if (message.op === 'error') {
      this.options.onError?.(new Error(message.message));
    } else {
      this.settle(message.id);
    }
  }

  private settle(id: number): void {
    this.pending.get(id)?.();
    this.pending.delete(id);
    if (this.pending.size === 0) this.thread?.unref();
  }

  /** The thread exited: what it held is lost, and anyone waiting on it is let go. */
  private lost(): void {
    this.thread = null;
    const held = this.outstanding - this.batch.length;
    if (held > 0) {
      this.outstanding -= held;
      this.options.onResult?.('failed', held);
    }
    for (const id of [...this.pending.keys()]) this.settle(id);
  }
}
