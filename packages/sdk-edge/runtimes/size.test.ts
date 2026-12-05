import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundle } from './bundle.js';

// The roadmap's budget for @flagship/edge: under 20 KB gzipped, everything
// it needs included. Without the zod-free evaluator entry it was 33 KB.
const GZIP_BUDGET = 20 * 1024;

describe('@flagship/edge bundle', () => {
  it('is one self-contained module under 20 KB gzipped', async () => {
    const b = await bundle(join(import.meta.dirname, '..', 'src', 'index.ts'));
    expect(b.gzipBytes).toBeLessThan(GZIP_BUDGET);
    // A sanity floor: an empty or broken build would pass the budget trivially.
    expect(b.bytes).toBeGreaterThan(20_000);
    for (const name of ['EdgeClient', 'webCache', 'kvCache', 'memoryCache', 'SseParser']) {
      expect(b.code).toMatch(new RegExp(`\\b${name}\\b`));
    }
    // zod would add about 25 KB gzipped.
    expect(b.code).not.toMatch(/ZodError|zod/i);
  }, 30_000);
});
