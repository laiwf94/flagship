import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  compressJson,
  etagMatches,
  parseLastEventId,
  pickEncoding,
  PROTECTED_HEADER,
  streamHeaders,
} from './http.js';

describe('compressJson', () => {
  it('makes gzip and brotli bodies of the same JSON', async () => {
    const json = JSON.stringify({
      flags: Object.fromEntries(
        [...Array(200).keys()].map((i) => [`f${i}`, { on: i % 2 === 0, note: 'é✓' }]),
      ),
    });
    const bodies = await compressJson(json);
    expect(gunzipSync(bodies.gzip).toString('utf8')).toBe(json);
    expect(brotliDecompressSync(bodies.br).toString('utf8')).toBe(json);
    expect(bodies.br.length).toBeLessThan(bodies.gzip.length);
    expect(bodies.gzip.length).toBeLessThan(json.length / 5);
  });
});

describe('pickEncoding', () => {
  it.each([
    [undefined, 'identity'],
    ['', 'identity'],
    ['gzip, deflate', 'gzip'],
    ['gzip, deflate, br', 'br'],
    ['br;q=0.5, gzip', 'gzip'],
    ['br;q=1.0, gzip;q=0.8', 'br'],
    ['br;q=0, gzip;q=0', 'identity'],
    ['*', 'br'],
    ['*;q=0.1, br;q=0', 'gzip'],
    ['x-gzip', 'gzip'],
    ['deflate', 'identity'],
    ['BR', 'br'],
    [' , gzip ; q=0.3 ', 'gzip'],
    ['br;q=nope', 'br'],
  ] as const)('%j is %s', (header, expected) => {
    expect(pickEncoding(header)).toBe(expected);
  });
});

describe('etagMatches', () => {
  it('matches any encoding of the version, a weak tag or *', () => {
    expect(etagMatches('"abc-4.br"', 'abc-4')).toBe(true);
    expect(etagMatches('"x", W/"abc-4.gz"', 'abc-4')).toBe(true);
    expect(etagMatches('*', 'abc-4')).toBe(true);
    expect(etagMatches('"abc-5"', 'abc-4')).toBe(false);
    expect(etagMatches('abc-4', 'abc-4')).toBe(false);
    expect(etagMatches(undefined, 'abc-4')).toBe(false);
  });
});

describe('stream helpers', () => {
  it('reads Last-Event-ID only when it is a version', () => {
    expect(parseLastEventId('42')).toBe(42);
    expect(parseLastEventId('4x')).toBeUndefined();
    expect(parseLastEventId('1'.repeat(16))).toBeUndefined();
    expect(parseLastEventId(['1'])).toBeUndefined();
  });

  it('says whether the environment is protected on every stream', () => {
    const h = streamHeaders('r1', true);
    expect(h[PROTECTED_HEADER]).toBe('true');
    expect(h['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(h['x-request-id']).toBe('r1');
  });
});
