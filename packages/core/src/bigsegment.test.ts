import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BIG_SEGMENT_HEADER_BYTES,
  BIG_SEGMENT_LIMITS,
  BigSegmentBuilder,
  BigSegmentError,
  bigSegmentHash,
  encodeBigSegment,
  parseBigSegment,
  utf16LengthOfUtf8,
} from './bigsegment.js';
import { murmur3, murmur3Bytes, utf8 } from './hash.js';

const enc = new TextEncoder();

function errorOf(fn: () => unknown): BigSegmentError {
  try {
    fn();
  } catch (err) {
    if (err instanceof BigSegmentError) return err;
    throw err;
  }
  throw new Error('expected a BigSegmentError');
}

/** Splits `bytes` at the given fractions into chunks, some of them empty. */
function chunked(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const points = cuts.map((c) => Math.floor(c * (bytes.length + 1))).sort((a, b) => a - b);
  const out: Uint8Array[] = [];
  let from = 0;
  for (const p of points) {
    out.push(bytes.subarray(from, p));
    from = p;
  }
  out.push(bytes.subarray(from));
  return out;
}

function build(chunks: Uint8Array[]): Uint8Array {
  const builder = new BigSegmentBuilder();
  for (const c of chunks) builder.push(c);
  return builder.finish();
}

const keyArb = fc
  .string({
    unit: fc.constantFrom('a', 'b', 'Z', '0', '-', ' ', 'é', '€', '😀', '\t'),
    maxLength: 12,
  })
  .filter((k) => k.length > 0);

describe('member hashes', () => {
  it('are two seeded MurmurHash3 values of the UTF-8 key', () => {
    expect(bigSegmentHash('user-42')).toEqual([
      murmur3('user-42', 0x62736731),
      murmur3('user-42', 0x62736732),
    ]);
    expect(murmur3Bytes(utf8('😀é'), 7)).toBe(murmur3('😀é', 7));
  });
});

describe('UTF-8 checking', () => {
  it('agrees with a strict TextDecoder on any bytes', () => {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const bytesArb = fc.oneof(
      fc.uint8Array({ maxLength: 16 }),
      fc
        .array(fc.constantFrom(0x41, 0x80, 0xbf, 0xc2, 0xe0, 0xed, 0xf0, 0xf4, 0xa0, 0x90, 0x8f), {
          maxLength: 8,
        })
        .map((a) => Uint8Array.from(a)),
      fc.string({ unit: 'grapheme', maxLength: 10 }).map((s) => enc.encode(s)),
    );
    fc.assert(
      fc.property(bytesArb, (bytes) => {
        let want: number;
        try {
          want = decoder.decode(bytes).length;
        } catch {
          want = -1;
        }
        expect(utf16LengthOfUtf8(bytes)).toBe(want);
      }),
      { numRuns: 5000 },
    );
  });

  it('rejects overlong forms, surrogates, code points past U+10FFFF and cut-off sequences', () => {
    for (const bad of [
      [0xc0, 0x80],
      [0xc1, 0xbf],
      [0xe0, 0x9f, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf0, 0x8f, 0x80, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf5, 0x80, 0x80, 0x80],
      [0xe2, 0x82],
      [0x80],
      [0x61, 0xe2],
    ]) {
      expect(utf16LengthOfUtf8(Uint8Array.from(bad)), bad.join(',')).toBe(-1);
    }
    expect(utf16LengthOfUtf8(enc.encode('a€😀'))).toBe(4);
    expect(utf16LengthOfUtf8(enc.encode('xa€y'), 1, 5)).toBe(2);
  });
});

describe('BigSegmentBuilder and parseBigSegment', () => {
  it('finds every member and no sampled non-member', () => {
    const members = Array.from({ length: 20_000 }, (_, i) => `user-${i}`);
    const file = encodeBigSegment(members);
    expect(file.length).toBe(BIG_SEGMENT_HEADER_BYTES + members.length * 8);
    const segment = parseBigSegment(file);
    expect(segment.size).toBe(members.length);
    expect(members.every((k) => segment.has(k))).toBe(true);
    for (let i = 0; i < 20_000; i++) expect(segment.has(`user-${20_000 + i}`)).toBe(false);
    expect(segment.has('User-1')).toBe(false);
    expect(segment.has('user-1 ')).toBe(false);
  });

  it('builds the same file from any chunking of the lines as from the keys', () => {
    fc.assert(
      fc.property(
        fc.array(keyArb, { maxLength: 60 }),
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 8 }),
        fc.constantFrom('\n', '\r\n'),
        fc.boolean(),
        (keys, cuts, eol, trailing) => {
          const text = keys.join(eol) + (trailing ? eol : '');
          const file = build(chunked(enc.encode(text), cuts));
          expect(file).toEqual(encodeBigSegment(keys));
          const segment = parseBigSegment(file);
          expect(segment.size).toBe(new Set(keys).size);
          for (const k of keys) expect(segment.has(k)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('answers like a Set for keys in and out', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(keyArb, { maxLength: 80 }),
        fc.array(keyArb, { maxLength: 40 }),
        (members, probes) => {
          const segment = parseBigSegment(encodeBigSegment(members));
          const set = new Set(members);
          for (const k of [...members, ...probes]) expect(segment.has(k)).toBe(set.has(k));
        },
      ),
      { numRuns: 300 },
    );
  });

  it('keeps one hash per distinct key, in ascending order', () => {
    const file = encodeBigSegment(['b', 'a', 'b', 'c', 'a']);
    const segment = parseBigSegment(file);
    expect(segment.size).toBe(3);
    const view = new DataView(file.buffer, file.byteOffset);
    const hashes = [0, 1, 2].map((i) => view.getBigUint64(BIG_SEGMENT_HEADER_BYTES + i * 8));
    expect([...hashes].sort((x, y) => (x < y ? -1 : 1))).toEqual(hashes);
    const [hi, lo] = bigSegmentHash('c');
    expect(hashes).toContain((BigInt(hi) << 32n) | BigInt(lo));
    expect(segment.hasHash(hi, lo)).toBe(true);
    expect(segment.hasHash(hi, (lo + 1) >>> 0)).toBe(false);
  });

  it('skips blank lines, drops one trailing carriage return, and keeps other spaces', () => {
    const segment = parseBigSegment(build([enc.encode('\n\na\r\n\r\n b \n\tc\r\r\n')]));
    expect(segment.size).toBe(3);
    expect(segment.has('a')).toBe(true);
    expect(segment.has(' b ')).toBe(true);
    expect(segment.has('\tc\r')).toBe(true);
    expect(segment.has('b')).toBe(false);
  });

  it('holds an empty segment, and never matches empty or over-long keys', () => {
    const empty = parseBigSegment(build([]));
    expect(empty.size).toBe(0);
    expect(empty.has('a')).toBe(false);
    const segment = parseBigSegment(encodeBigSegment(['', 'x']));
    expect(segment.size).toBe(1);
    expect(segment.has('')).toBe(false);
    expect(segment.has('x'.repeat(BIG_SEGMENT_LIMITS.keyLength + 1))).toBe(false);
  });

  it('takes keys of up to 256 UTF-16 units and rejects longer ones with their line', () => {
    const longest = ['x'.repeat(256), '€'.repeat(256), '😀'.repeat(128)];
    const segment = parseBigSegment(build([enc.encode(longest.join('\r\n') + '\r\n')]));
    for (const k of longest) expect(segment.has(k)).toBe(true);

    for (const tooLong of ['x'.repeat(257), '😀'.repeat(128) + 'x', '€'.repeat(257)]) {
      const err = errorOf(() => build([enc.encode(`ok\n${tooLong}\nok2`)]));
      expect(err.code).toBe('KEY_TOO_LONG');
      expect(err.line).toBe(2);
    }
    expect(errorOf(() => encodeBigSegment(['a', 'x'.repeat(257)])).line).toBe(2);
  });

  it('rejects an endless line before it ends, without holding it', () => {
    const builder = new BigSegmentBuilder();
    builder.push(enc.encode('a\nb\n'));
    const chunk = new Uint8Array(400).fill(0x61);
    builder.push(chunk);
    const err = errorOf(() => {
      for (let i = 0; i < 1000; i++) builder.push(chunk);
    });
    expect(err.code).toBe('KEY_TOO_LONG');
    expect(err.line).toBe(3);
  });

  it('rejects a line that is not UTF-8, even split across chunks', () => {
    const bytes = Uint8Array.from([0x61, 0x0a, 0x62, 0xe2, 0x82, 0x0a, 0x63]);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const err = errorOf(() => build([bytes.subarray(0, cut), bytes.subarray(cut)]));
      expect(err.code).toBe('INVALID_UTF8');
      expect(err.line).toBe(2);
    }
    // A multi-byte character split across chunks is fine.
    const euro = enc.encode('a€\n');
    expect(parseBigSegment(build([euro.subarray(0, 2), euro.subarray(2)])).has('a€')).toBe(true);
  });

  it('takes a million keys and refuses one more', () => {
    const builder = new BigSegmentBuilder();
    const block = enc.encode(
      Array.from({ length: 10_000 }, (_, i) => `member-${i.toString().padStart(6, '0')}`).join(
        '\n',
      ) + '\n',
    );
    for (let i = 0; i < 100; i++) {
      // The same 10,000 lines each time, prefixed to make them distinct.
      const prefix = enc.encode(`${i}`);
      const lines = new Uint8Array(block.length + prefix.length * 10_000);
      let at = 0;
      let from = 0;
      for (let j = 0; j < 10_000; j++) {
        const nl = block.indexOf(0x0a, from);
        lines.set(prefix, at);
        at += prefix.length;
        lines.set(block.subarray(from, nl + 1), at);
        at += nl + 1 - from;
        from = nl + 1;
      }
      builder.push(lines);
    }
    expect(builder.keys).toBe(BIG_SEGMENT_LIMITS.keys);
    const over = errorOf(() => {
      builder.push(enc.encode('one-more\n'));
    });
    expect(over.code).toBe('TOO_MANY_KEYS');
    expect(over.line).toBe(BIG_SEGMENT_LIMITS.keys + 1);

    const full = new BigSegmentBuilder();
    for (let i = 0; i < 100; i++) {
      const prefix = `${i}`;
      for (let j = 0; j < 10_000; j++) full.add(`${prefix}member-${j.toString().padStart(6, '0')}`);
    }
    const file = full.finish();
    const segment = parseBigSegment(file);
    expect(segment.size).toBe(1_000_000);
    expect(segment.has('99member-009999')).toBe(true);
    expect(segment.has('0member-000000')).toBe(true);
    expect(segment.has('100member-000000')).toBe(false);
  });

  it('refuses work once finished', () => {
    const builder = new BigSegmentBuilder();
    builder.finish();
    expect(() => {
      builder.push(enc.encode('a'));
    }).toThrow('finished');
    expect(() => {
      builder.add('a');
    }).toThrow('finished');
    expect(() => builder.finish()).toThrow('finished');
  });
});

describe('parseBigSegment on damaged files', () => {
  const good = encodeBigSegment(['a', 'b', 'c', 'd']);
  const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const resum = (b: Uint8Array) => {
    view(b).setUint32(12, murmur3Bytes(b.subarray(16), view(b).getUint32(8)));
    return b;
  };
  const damaged: [string, (b: Uint8Array) => Uint8Array][] = [
    ['TRUNCATED', (b) => b.subarray(0, 15)],
    ['BAD_MAGIC', (b) => ((b[0] = 0x47), b)],
    ['UNSUPPORTED_VERSION', (b) => ((b[4] = 2), b)],
    ['BAD_HEADER', (b) => ((b[6] = 1), b)],
    ['TOO_MANY_KEYS', (b) => (view(b).setUint32(8, BIG_SEGMENT_LIMITS.keys + 1), b)],
    ['LENGTH_MISMATCH', (b) => b.subarray(0, b.length - 1)],
    ['LENGTH_MISMATCH', (b) => (view(b).setUint32(8, 3), b)],
    ['CHECKSUM_MISMATCH', (b) => ((b[20] = (b[20] ?? 0) ^ 1), b)],
    [
      'NOT_SORTED',
      (b) => {
        // Swap the first two hashes.
        const first = b.slice(16, 24);
        b.copyWithin(16, 24, 32);
        b.set(first, 24);
        return resum(b);
      },
    ],
    ['NOT_SORTED', (b) => (b.copyWithin(24, 16, 24), resum(b))],
  ];

  for (const [code, damage] of damaged) {
    it(`reports ${code}`, () => {
      expect(errorOf(() => parseBigSegment(damage(good.slice()))).code).toBe(code);
    });
  }

  it('reads a file at an offset inside a larger buffer', () => {
    const big = new Uint8Array(good.length + 7);
    big.set(good, 7);
    expect(parseBigSegment(big.subarray(7)).has('c')).toBe(true);
  });
});
