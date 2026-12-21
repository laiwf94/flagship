import type { AttributeValue, Attributes, ReadableSpan } from './tracer.js';

/**
 * The OTLP/JSON encoding of spans: the protobuf messages of
 * opentelemetry-proto's trace service in proto3 JSON, with the two changes
 * OTLP makes to it: trace and span IDs are hex, not base64, and enums are
 * integers. 64-bit integers, timestamps included, are strings.
 * https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding
 */

export interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface Scope {
  name: string;
  version?: string;
}

export function encodeValue(value: AttributeValue): OtlpAnyValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

export function encodeAttributes(attributes: Readonly<Attributes>): OtlpKeyValue[] {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: encodeValue(value) }));
}

/**
 * Epoch milliseconds to the nanosecond string OTLP wants. The whole and
 * fractional milliseconds are converted apart: their product as one double
 * would be past 2^53 and lose the low digits.
 */
export function toUnixNano(ms: number): string {
  const whole = Math.floor(ms);
  const micro = Math.min(999_999, Math.round((ms - whole) * 1e6));
  return whole === 0 ? String(micro) : `${whole}${String(micro).padStart(6, '0')}`;
}

export function encodeSpan(span: ReadableSpan): Record<string, unknown> {
  return {
    traceId: span.context.traceId,
    spanId: span.context.spanId,
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
    ...(span.context.tracestate === undefined ? {} : { traceState: span.context.tracestate }),
    // Low byte: the W3C trace flags; bit 8 says whether the parent is known to be remote.
    flags: span.context.sampled ? 1 : 0,
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: toUnixNano(span.startMs),
    endTimeUnixNano: toUnixNano(span.endMs),
    attributes: encodeAttributes(span.attributes),
    ...(span.events.length === 0
      ? {}
      : {
          events: span.events.map((e) => ({
            timeUnixNano: toUnixNano(e.timeMs),
            name: e.name,
            attributes: encodeAttributes(e.attributes),
          })),
        }),
    status:
      span.status.message === undefined
        ? { code: span.status.code }
        : { code: span.status.code, message: span.status.message },
  };
}

/** An `ExportTraceServiceRequest` for spans of one resource and one instrumentation scope. */
export function encodeTraces(
  spans: readonly ReadableSpan[],
  resource: Readonly<Attributes>,
  scope: Scope,
): { resourceSpans: unknown[] } {
  return {
    resourceSpans: [
      {
        resource: { attributes: encodeAttributes(resource) },
        scopeSpans: [{ scope, spans: spans.map(encodeSpan) }],
      },
    ],
  };
}

/** Spans encoded between turns of the event loop: about 0.25 ms of work on a typical server. */
export const ENCODE_SLICE = 64;

/**
 * The JSON text of `encodeTraces(spans, resource, scope)`, built a slice of
 * spans at a time with a turn of the event loop between slices, so encoding a
 * full batch never holds up the requests the process is serving. The text is
 * the same as JSON.stringify of `encodeTraces`.
 */
export async function encodeTracesJson(
  spans: readonly ReadableSpan[],
  resource: Readonly<Attributes>,
  scope: Scope,
  sliceSize = ENCODE_SLICE,
): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i < spans.length; i += sliceSize) {
    // Yield first as well: the caller may be the request that ended the span.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const end = Math.min(spans.length, i + sliceSize);
    for (let j = i; j < end; j++) parts.push(JSON.stringify(encodeSpan(spans[j] as ReadableSpan)));
  }
  const head = JSON.stringify({ attributes: encodeAttributes(resource) });
  return `{"resourceSpans":[{"resource":${head},"scopeSpans":[{"scope":${JSON.stringify(scope)},"spans":[${parts.join(',')}]}]}]}`;
}
