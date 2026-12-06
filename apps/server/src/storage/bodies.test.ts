import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { compress, inflate, pickEncoding } from './bodies.js';

describe('compress', () => {
  it('makes gzip and brotli bodies of the same JSON', async () => {
    const json = JSON.stringify({
      flags: Object.fromEntries(
        [...Array(200).keys()].map((i) => [`f${i}`, { on: i % 2 === 0, note: 'é✓' }]),
      ),
    });
    const bodies = await compress(json, 'c'.repeat(64));
    expect(gunzipSync(bodies.gzip).toString('utf8')).toBe(json);
    expect(brotliDecompressSync(bodies.br).toString('utf8')).toBe(json);
    expect(bodies.br.length).toBeLessThan(bodies.gzip.length);
    expect(bodies.gzip.length).toBeLessThan(json.length / 5);
    expect(await inflate(bodies)).toBe(json);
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
