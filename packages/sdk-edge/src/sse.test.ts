import { describe, expect, it } from 'vitest';
import { SseParser, readEvents } from './sse.js';

function body(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks)
        c.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      c.close();
    },
  });
}

describe('SseParser', () => {
  it('handles every line ending, multi-line data and comments', () => {
    const p = new SseParser();
    expect(
      p.feed('data: a\r\ndata: b\rdata:c\n\n: comment\nevent: put\nid: 7\ndata: {}\n\n'),
    ).toEqual([
      { event: 'message', data: 'a\nb\nc', id: undefined },
      { event: 'put', data: '{}', id: '7' },
    ]);
    expect(p.lastEventId).toBe('7');
  });

  it('waits for the second half of a CRLF split across chunks', () => {
    const p = new SseParser();
    expect(p.feed('data: x\r')).toEqual([]);
    expect(p.feed('\n\r\n')).toEqual([{ event: 'message', data: 'x', id: undefined }]);
  });

  it('keeps the last id, ignores ids with NUL, and reads retry', () => {
    const p = new SseParser();
    expect(
      p.feed('id: 1\ndata: a\n\nid: 2\u0000\ndata: b\n\nretry: 2000\nretry: soon\n\n'),
    ).toEqual([
      { event: 'message', data: 'a', id: '1' },
      { event: 'message', data: 'b', id: '1' },
    ]);
    expect(p.retryMs).toBe(2000);
  });

  it('drops an event type with no data and ignores unknown fields', () => {
    const p = new SseParser();
    expect(p.feed('event: put\n\nfoo: bar\ndata\n\n')).toEqual([
      { event: 'message', data: '', id: undefined },
    ]);
  });
});

describe('readEvents', () => {
  it('yields what each chunk completes, including multi-byte characters split across chunks', async () => {
    const bytes = new TextEncoder().encode('data: é\n\n');
    const batches: string[][] = [];
    for await (const batch of readEvents(
      body(['data: one\n\ndata: t', 'wo\n\n: ping\n\n', bytes.slice(0, 7), bytes.slice(7)]),
    )) {
      batches.push(batch.map((m) => m.data));
    }
    expect(batches).toEqual([['one'], ['two'], [], ['é']]);
  });

  it('flushes an event finished by the end of the stream', async () => {
    const out: string[] = [];
    for await (const batch of readEvents(body(['data: last\n\r'])))
      out.push(...batch.map((m) => m.data));
    expect(out).toEqual(['last']);
  });

  it('cancels the body when the reader stops early', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: a\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const batch of readEvents(stream)) {
      expect(batch).toHaveLength(1);
      break;
    }
    expect(cancelled).toBe(true);
  });
});

describe('the end of a stream', () => {
  it('drops an unfinished event', async () => {
    const out: string[] = [];
    for await (const batch of readEvents(body(['data: done\n\ndata: half\n']))) {
      out.push(...batch.map((m) => m.data));
    }
    expect(out).toEqual(['done']);
    expect(new SseParser().end()).toEqual([]);
  });
});
