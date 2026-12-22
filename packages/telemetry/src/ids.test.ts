import { describe, expect, it, vi } from 'vitest';

// The first refill of the random pool is all zero bytes, the next ones random.
const fills = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomFillSync: <T extends NodeJS.ArrayBufferView>(buffer: T): T => {
      fills.count++;
      if (fills.count === 1) {
        new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).fill(0);
        return buffer;
      }
      return crypto.randomFillSync(buffer);
    },
  };
});

const { newSpanId, newTraceId } = await import('./tracer.js');

describe('ids', () => {
  it('never come out all zero: zero bytes are drawn again', () => {
    const span = newSpanId();
    expect(span).toMatch(/^[0-9a-f]{16}$/);
    expect(span).not.toBe('0'.repeat(16));
    // The whole zeroed pool was passed over before the second refill.
    expect(fills.count).toBe(2);
    expect(newTraceId()).toMatch(/^(?!0{32})[0-9a-f]{32}$/);
  });
});
