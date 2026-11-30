import { describe, expect, it } from 'vitest';

// The package must run wherever fetch, Web Streams and Web Crypto do, so its
// source may not touch Node's modules or globals. (The build also compiles
// it with no Node types.)
const sources = import.meta.glob<string>(['./*.ts', '!./*.test.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

const NODE_ONLY = [
  /from\s+'node:/,
  /from\s+'(fs|path|crypto|events|stream|http|https|buffer|util|os)'/,
  /\brequire\(/,
  /\bprocess\./,
  /\bBuffer\b/,
  /\bsetImmediate\b/,
  /\bsetInterval\b/,
  /\.unref\(\)/,
  /\bNodeJS\./,
];

describe('@flagship/edge source', () => {
  it('uses only web-standard APIs', () => {
    const files = Object.entries(sources);
    expect(files.map(([f]) => f).sort()).toEqual([
      './cache.ts',
      './client.ts',
      './events.ts',
      './index.ts',
      './sse.ts',
    ]);
    for (const [file, text] of files) {
      for (const pattern of NODE_ONLY)
        expect({ file, hit: pattern.test(text) }).toEqual({ file, hit: false });
    }
  });

  it('imports @flagship/core only through its zod-free evaluator entry', () => {
    for (const [file, text] of Object.entries(sources)) {
      for (const m of text.matchAll(/from\s+'([^']+)'/g)) {
        const spec = m[1] ?? '';
        expect({
          file,
          spec,
          ok: spec.startsWith('./') || spec === '@flagship/core/evaluator',
        }).toEqual({
          file,
          spec,
          ok: true,
        });
      }
    }
  });
});
