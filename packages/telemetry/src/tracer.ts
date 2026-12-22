import { AsyncLocalStorage } from 'node:async_hooks';
import { randomFillSync } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { formatTraceparent, isValidTraceId, type SpanContext } from './traceparent.js';

/** OTLP's span kinds, with the numbers the wire format uses. */
export const SpanKind = { INTERNAL: 1, SERVER: 2, CLIENT: 3, PRODUCER: 4, CONSUMER: 5 } as const;
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

/** OTLP's status codes. */
export const SpanStatus = { UNSET: 0, OK: 1, ERROR: 2 } as const;
export type SpanStatus = (typeof SpanStatus)[keyof typeof SpanStatus];

export type AttributeValue = string | number | boolean;
export type Attributes = Record<string, AttributeValue>;

/** Bounds on what one span may hold, so a runaway caller cannot grow memory. */
export const LIMITS = { attributes: 64, events: 32, valueLength: 2048 } as const;

export interface SpanEvent {
  name: string;
  timeMs: number;
  attributes: Attributes;
}

/** A finished span as an exporter sees it. */
export interface ReadableSpan {
  readonly context: SpanContext;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly kind: SpanKind;
  /** Milliseconds since the Unix epoch, with sub-millisecond precision. */
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Readonly<Attributes>;
  readonly events: readonly SpanEvent[];
  readonly status: { code: SpanStatus; message?: string };
}

/** Receives every recorded span when it ends. */
export interface SpanProcessor {
  onEnd(span: ReadableSpan): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Wall-clock milliseconds with the monotonic clock's resolution. */
export function nowMs(): number {
  return performance.timeOrigin + performance.now();
}

// IDs come from one buffer of random bytes refilled 4 KiB at a time: one
// syscall per few hundred spans instead of one per ID. Bytes become hex
// through a table, which is cheaper than a Buffer.toString call per ID.
const pool = Buffer.allocUnsafe(4096);
let poolOffset = pool.length;
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** `bytes` random bytes as lowercase hex, or undefined when they are all zero. */
function randomHex(bytes: number): string | undefined {
  if (poolOffset + bytes > pool.length) {
    randomFillSync(pool);
    poolOffset = 0;
  }
  let hex = '';
  let any = 0;
  for (let i = poolOffset; i < poolOffset + bytes; i++) {
    const byte = pool[i] as number;
    any |= byte;
    hex += HEX[byte] as string;
  }
  poolOffset += bytes;
  // All zero is the one invalid ID; draw again (odds 2^-64 or less).
  return any === 0 ? undefined : hex;
}

export function newTraceId(): string {
  for (;;) {
    const id = randomHex(16);
    if (id !== undefined) return id;
  }
}

export function newSpanId(): string {
  for (;;) {
    const id = randomHex(8);
    if (id !== undefined) return id;
  }
}

function clip(value: AttributeValue): AttributeValue {
  return typeof value === 'string' && value.length > LIMITS.valueLength
    ? value.slice(0, LIMITS.valueLength)
    : value;
}

export class Span implements ReadableSpan {
  readonly attributes: Attributes = {};
  readonly events: SpanEvent[] = [];
  status: { code: SpanStatus; message?: string } = { code: SpanStatus.UNSET };
  startMs: number;
  endMs = 0;
  // A true private field: kept out of JSON and of test diffs.
  readonly #processor: SpanProcessor | undefined;
  private attributeCount = 0;
  private ended = false;

  constructor(
    readonly context: SpanContext,
    readonly parentSpanId: string | undefined,
    public name: string,
    readonly kind: SpanKind,
    /** False for spans that only carry context: unsampled, or tracing is off. */
    readonly recording: boolean,
    processor: SpanProcessor | undefined,
    startMs?: number,
  ) {
    this.#processor = processor;
    this.startMs = recording ? (startMs ?? nowMs()) : 0;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  setAttribute(key: string, value: AttributeValue | undefined): this {
    if (!this.recording || this.ended || value === undefined) return this;
    if (!(key in this.attributes)) {
      if (this.attributeCount >= LIMITS.attributes) return this;
      this.attributeCount++;
    }
    this.attributes[key] = clip(value);
    return this;
  }

  setAttributes(attributes: Readonly<Attributes>): this {
    for (const key in attributes) this.setAttribute(key, attributes[key]);
    return this;
  }

  addEvent(name: string, attributes: Attributes = {}, timeMs?: number): this {
    if (!this.recording || this.ended || this.events.length >= LIMITS.events) return this;
    const clipped: Attributes = {};
    for (const [key, value] of Object.entries(attributes)) clipped[key] = clip(value);
    this.events.push({ name, timeMs: timeMs ?? nowMs(), attributes: clipped });
    return this;
  }

  /** Records an error as an `exception` event and marks the span failed. */
  recordException(err: unknown): this {
    const e = err instanceof Error ? err : new Error(String(err));
    this.addEvent('exception', {
      'exception.type': e.name,
      'exception.message': e.message,
      ...(e.stack === undefined ? {} : { 'exception.stacktrace': e.stack }),
    });
    return this.setStatus(SpanStatus.ERROR, e.message);
  }

  setStatus(code: SpanStatus, message?: string): this {
    if (!this.recording || this.ended) return this;
    this.status =
      code === SpanStatus.ERROR && message !== undefined
        ? { code, message: message.slice(0, LIMITS.valueLength) }
        : { code };
    return this;
  }

  /** Ends the span once; later calls do nothing. */
  end(endMs?: number): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.recording) return;
    this.endMs = Math.max(this.startMs, endMs ?? nowMs());
    this.#processor?.onEnd(this);
  }

  /** The `traceparent` to send on, or undefined when this span carries no trace. */
  traceparent(): string | undefined {
    return isValidTraceId(this.context.traceId) ? formatTraceparent(this.context) : undefined;
  }
}

const INVALID_CONTEXT: SpanContext = {
  traceId: '0'.repeat(32),
  spanId: '0'.repeat(16),
  sampled: false,
};

const storage = new AsyncLocalStorage<Span>();

/** The span the current async context runs in, if any. */
export function activeSpan(): Span | undefined {
  return storage.getStore();
}

/**
 * The `traceparent` of the active span, for carrying a trace across a hop
 * that is not HTTP, such as a Postgres NOTIFY.
 */
export function currentTraceparent(): string | undefined {
  return storage.getStore()?.traceparent();
}

export interface StartSpanOptions {
  kind?: SpanKind;
  /**
   * The parent: a remote context, say from a `traceparent` header; null for a
   * new trace; left out for the active span, if any.
   */
  parent?: SpanContext | null;
  attributes?: Readonly<Attributes>;
  /** Start time in epoch milliseconds, for spans recorded after the fact. */
  startMs?: number;
}

export interface TracerOptions {
  /** Where recorded spans go. Without one the tracer is off and spans cost almost nothing. */
  processor?: SpanProcessor;
  /**
   * Share of new traces to record, 0 to 1. Traces started elsewhere follow
   * the caller's sampled flag instead, so a trace is never recorded in part.
   */
  sampleRatio?: number;
}

/** Whether a new trace with this ID is recorded: the same answer on every instance. */
export function sampledByRatio(traceId: string, ratio: number): boolean {
  if (ratio >= 1) return true;
  if (ratio <= 0) return false;
  // The low 56 bits of a random trace ID are uniform; 2^56 fits in a double exactly.
  return Number.parseInt(traceId.slice(18), 16) < ratio * 2 ** 56;
}

export class Tracer {
  readonly enabled: boolean;
  private readonly ratio: number;

  constructor(private readonly options: TracerOptions = {}) {
    this.enabled = options.processor !== undefined;
    const ratio = options.sampleRatio ?? 1;
    if (!(ratio >= 0 && ratio <= 1)) throw new RangeError('sampleRatio must be between 0 and 1');
    this.ratio = ratio;
  }

  startSpan(name: string, options: StartSpanOptions = {}): Span {
    const kind = options.kind ?? SpanKind.INTERNAL;
    const parent = options.parent === undefined ? storage.getStore()?.context : options.parent;
    const validParent =
      parent !== null && parent !== undefined && isValidTraceId(parent.traceId)
        ? parent
        : undefined;
    if (!this.enabled) {
      // Off: pass the caller's context through untouched and record nothing.
      return new Span(validParent ?? INVALID_CONTEXT, undefined, name, kind, false, undefined);
    }
    const traceId = validParent?.traceId ?? newTraceId();
    const sampled = validParent?.sampled ?? sampledByRatio(traceId, this.ratio);
    const context: SpanContext = { traceId, spanId: newSpanId(), sampled };
    if (validParent?.tracestate !== undefined) context.tracestate = validParent.tracestate;
    const span = new Span(
      context,
      validParent?.spanId,
      name,
      kind,
      sampled,
      this.options.processor,
      options.startMs,
    );
    if (options.attributes !== undefined) span.setAttributes(options.attributes);
    return span;
  }

  /** Runs `fn` with `span` active, so spans started inside become its children. */
  run<T>(span: Span, fn: () => T): T {
    return storage.run(span, fn);
  }

  /**
   * Runs `fn` in a new span that ends when `fn` settles, recording a thrown
   * error or rejection on it.
   */
  async trace<T>(
    name: string,
    options: StartSpanOptions,
    fn: (span: Span) => Promise<T> | T,
  ): Promise<T> {
    const span = this.startSpan(name, options);
    try {
      return await storage.run(span, () => fn(span));
    } catch (err) {
      span.recordException(err);
      throw err;
    } finally {
      span.end();
    }
  }

  /**
   * Records a span that already happened, as a child of `parent` (by default
   * the active span), if that span is recorded.
   */
  record(
    name: string,
    startMs: number,
    endMs: number,
    options: {
      kind?: SpanKind;
      attributes?: Readonly<Attributes>;
      error?: unknown;
      parent?: Span;
    } = {},
  ): void {
    const parent = options.parent ?? storage.getStore();
    if (parent === undefined || !parent.recording || this.options.processor === undefined) return;
    // A recorded parent has a valid, sampled context: no need to check it again.
    const span = new Span(
      { traceId: parent.context.traceId, spanId: newSpanId(), sampled: true },
      parent.context.spanId,
      name,
      options.kind ?? SpanKind.INTERNAL,
      true,
      this.options.processor,
      startMs,
    );
    if (parent.context.tracestate !== undefined)
      span.context.tracestate = parent.context.tracestate;
    if (options.attributes !== undefined) span.setAttributes(options.attributes);
    if (options.error !== undefined) span.recordException(options.error);
    span.end(endMs);
  }

  forceFlush(): Promise<void> {
    return this.options.processor?.forceFlush() ?? Promise.resolve();
  }

  shutdown(): Promise<void> {
    return this.options.processor?.shutdown() ?? Promise.resolve();
  }
}
