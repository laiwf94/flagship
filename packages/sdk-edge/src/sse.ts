export interface SseMessage {
  event: string;
  data: string;
  id: string | undefined;
}

/**
 * Incremental parser for text/event-stream as the WHATWG HTML spec defines
 * it: CR, LF or CRLF line endings, multi-line data, comments, `id` (ignored
 * when it contains NUL) and `retry`.
 */
export class SseParser {
  private buffer = '';
  private data: string[] = [];
  private event = '';
  private id: string | undefined;
  /** Last `id` seen, carried across events as the spec requires. */
  lastEventId: string | undefined;
  retryMs: number | undefined;

  feed(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const out: SseMessage[] = [];
    let start = 0;
    for (;;) {
      const lf = this.buffer.indexOf('\n', start);
      const cr = this.buffer.indexOf('\r', start);
      const end = lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr);
      if (end < 0) break;
      let next = end + 1;
      if (this.buffer[end] === '\r') {
        // A CR at the very end may be the first half of CRLF; wait for more.
        if (end === this.buffer.length - 1) break;
        if (this.buffer[end + 1] === '\n') next++;
      }
      const message = this.line(this.buffer.slice(start, end));
      if (message !== undefined) out.push(message);
      start = next;
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /**
   * Call when the stream ends: a final CR still ends its line. Whatever
   * event is unfinished is dropped, as the spec says.
   */
  end(): SseMessage[] {
    return this.buffer.endsWith('\r') ? this.feed('\n') : [];
  }

  private line(line: string): SseMessage | undefined {
    if (line === '') {
      if (this.data.length === 0) {
        this.event = '';
        return undefined;
      }
      const message = { event: this.event || 'message', data: this.data.join('\n'), id: this.id };
      this.data = [];
      this.event = '';
      return message;
    }
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    else if (field === 'id' && !value.includes('\u0000')) {
      this.id = value;
      this.lastEventId = value;
    } else if (field === 'retry' && /^\d+$/.test(value)) this.retryMs = Number(value);
    return undefined;
  }
}

/**
 * Reads a fetch() response body as server-sent events. Each read of the body
 * yields the messages it completed, so a caller sees every chunk arrive
 * (pings included, as empty batches) and can time out a silent stream.
 */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
  parser: SseParser = new SseParser(),
): AsyncGenerator<SseMessage[], void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const rest = [...parser.feed(decoder.decode()), ...parser.end()];
        if (rest.length > 0) yield rest;
        return;
      }
      yield parser.feed(decoder.decode(value, { stream: true }));
    }
  } finally {
    // Cancelling releases the connection; it rejects if the body already failed.
    await reader.cancel().catch(() => undefined);
  }
}
