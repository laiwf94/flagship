/**
 * W3C Trace Context: the `traceparent` and `tracestate` headers.
 * https://www.w3.org/TR/trace-context/
 */

/** Identifies one span within one trace, as it travels between processes. */
export interface SpanContext {
  /** 32 lowercase hex characters, not all zero. */
  traceId: string;
  /** 16 lowercase hex characters, not all zero. */
  spanId: string;
  /** The caller recorded this trace and asks us to record ours too. */
  sampled: boolean;
  /** Vendor entries passed through unchanged, if valid. */
  tracestate?: string;
}

const INVALID_TRACE_ID = '0'.repeat(32);
const INVALID_SPAN_ID = '0'.repeat(16);
const HEADER = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/** The spec's limits: 32 list members and 512 characters are what a vendor must propagate. */
const MAX_TRACESTATE_MEMBERS = 32;
const MAX_TRACESTATE_LENGTH = 512;
// simple-key / tenant@system key, and a value of printable ASCII except ',' and '=',
// not ending in a space.
const TRACESTATE_MEMBER =
  /^(?:[a-z][_0-9a-z\-*/]{0,255}|[a-z0-9][_0-9a-z\-*/]{0,240}@[a-z][_0-9a-z\-*/]{0,13})=[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;

export function isValidTraceId(id: string): boolean {
  return /^[0-9a-f]{32}$/.test(id) && id !== INVALID_TRACE_ID;
}

export function isValidSpanId(id: string): boolean {
  return /^[0-9a-f]{16}$/.test(id) && id !== INVALID_SPAN_ID;
}

/**
 * Parses a `traceparent` header, or returns undefined when it is missing or
 * malformed, in which case the receiver starts a new trace. Repeated headers
 * arrive as an array and are refused: the spec allows only one.
 *
 * Version 00 must have exactly four fields. A higher version may carry more
 * after a dash, which is ignored, so a newer sender still joins the trace;
 * version ff is invalid.
 */
export function parseTraceparent(
  header: string | readonly string[] | undefined,
  tracestate?: string | readonly string[],
): SpanContext | undefined {
  if (typeof header !== 'string') return undefined;
  const m = HEADER.exec(header.trim());
  if (m === null) return undefined;
  const [, version, traceId, spanId, flags, rest] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
    string | undefined,
  ];
  if (version === 'ff') return undefined;
  if (version === '00' && rest !== undefined) return undefined;
  if (traceId === INVALID_TRACE_ID || spanId === INVALID_SPAN_ID) return undefined;
  const context: SpanContext = {
    traceId,
    spanId,
    sampled: (Number.parseInt(flags, 16) & 1) === 1,
  };
  const state = parseTracestate(tracestate);
  if (state !== undefined) context.tracestate = state;
  return context;
}

/**
 * Validates `tracestate` and returns it normalised (members joined by ","),
 * or undefined if any member is malformed, a key repeats, or it is longer than
 * a vendor must propagate. Several headers are one list, joined in order.
 */
export function parseTracestate(
  header: string | readonly string[] | undefined,
): string | undefined {
  if (header === undefined) return undefined;
  const joined = typeof header === 'string' ? header : header.join(',');
  const members = joined
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m !== '');
  if (members.length === 0 || members.length > MAX_TRACESTATE_MEMBERS) return undefined;
  const keys = new Set<string>();
  for (const member of members) {
    if (!TRACESTATE_MEMBER.test(member)) return undefined;
    const key = member.slice(0, member.indexOf('='));
    if (keys.has(key)) return undefined;
    keys.add(key);
  }
  const out = members.join(',');
  return out.length > MAX_TRACESTATE_LENGTH ? undefined : out;
}

/** The `traceparent` header for a span context, version 00. */
export function formatTraceparent(context: SpanContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? '01' : '00'}`;
}
