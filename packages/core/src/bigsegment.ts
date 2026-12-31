// Large segment membership files: a segment's keys kept outside the ruleset as
// a sorted list of 64-bit hashes, so a million keys cost 8 MB and a lookup is
// one hash and a binary search. The server builds a file from an upload with
// BigSegmentBuilder; SDKs check one with parseBigSegment and look keys up with
// BigSegment.has. sdk/go/bigsegment.go reads the same files.
//
// File layout, big-endian:
//
//   0   4 bytes  magic "FSBS"
//   4   1 byte   version, 1
//   5   3 bytes  zero
//   8   uint32   number of hashes, n
//   12  uint32   murmur3 of bytes 16 onwards, seeded with n
//   16  n × 8    member hashes, strictly ascending as unsigned 64-bit numbers
//
// A member hash is MurmurHash3 (x86, 32-bit) of the key's UTF-8 bytes with
// two seeds, the first giving the high 32 bits and the second the low ones.
// With a million members, the chance that a given non-member collides with one
// is about 1 in 18 trillion (n / 2^64).

import { murmur3Bytes, utf8 } from './hash.js';

export const BIG_SEGMENT_LIMITS = {
  /** Keys in one upload, counting duplicates and not counting blank lines. */
  keys: 1_000_000,
  /** Longest key in UTF-16 code units, the same as an include list member. */
  keyLength: 256,
} as const;

export const BIG_SEGMENT_VERSION = 1;
export const BIG_SEGMENT_HEADER_BYTES = 16;
/** Seeds for the high and low halves of a member hash: "bsg1" and "bsg2". */
export const BIG_SEGMENT_SEEDS = [0x62736731, 0x62736732] as const;

const MAGIC = [0x46, 0x53, 0x42, 0x53]; // "FSBS"
/** The most UTF-8 bytes a key within the length limit can take: 3 per UTF-16 unit. */
const MAX_KEY_BYTES = BIG_SEGMENT_LIMITS.keyLength * 3;

export type BigSegmentErrorCode =
  // Building a file from keys.
  | 'TOO_MANY_KEYS'
  | 'KEY_TOO_LONG'
  | 'INVALID_UTF8'
  // Reading a file.
  | 'TRUNCATED'
  | 'BAD_MAGIC'
  | 'UNSUPPORTED_VERSION'
  | 'BAD_HEADER'
  | 'LENGTH_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'NOT_SORTED';

export class BigSegmentError extends Error {
  override readonly name = 'BigSegmentError';
  constructor(
    readonly code: BigSegmentErrorCode,
    message: string,
    /** For a key problem in an upload, its line, counted from 1. */
    readonly line?: number,
  ) {
    super(message);
  }
}

/** The two halves of a key's member hash, high then low, as unsigned 32-bit numbers. */
export function bigSegmentHash(key: string): [number, number] {
  const bytes = utf8(key);
  hashPair(bytes, 0, bytes.length);
  return [pairHi, pairLo];
}

// hashPair's results, kept in module variables so a lookup allocates nothing.
let pairHi = 0;
let pairLo = 0;

/**
 * MurmurHash3 (x86, 32-bit) of bytes [start, end) with both member hash
 * seeds in one pass, into pairHi and pairLo. Each block's mixed value does
 * not depend on the seed, so it is computed once for both.
 */
function hashPair(data: Uint8Array, start: number, end: number): void {
  let h1: number = BIG_SEGMENT_SEEDS[0];
  let h2: number = BIG_SEGMENT_SEEDS[1];
  const length = end - start;
  const tail = start + (length & ~3);
  for (let i = start; i < tail; i += 4) {
    let k =
      (data[i] as number) |
      ((data[i + 1] as number) << 8) |
      ((data[i + 2] as number) << 16) |
      ((data[i + 3] as number) << 24);
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h1 ^= k;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;
    h2 ^= k;
    h2 = (h2 << 13) | (h2 >>> 19);
    h2 = (Math.imul(h2, 5) + 0xe6546b64) | 0;
  }
  const rest = length & 3;
  if (rest > 0) {
    let k = 0;
    if (rest === 3) k ^= (data[tail + 2] as number) << 16;
    if (rest >= 2) k ^= (data[tail + 1] as number) << 8;
    k ^= data[tail] as number;
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h1 ^= k;
    h2 ^= k;
  }
  pairHi = finalMix(h1 ^ length);
  pairLo = finalMix(h2 ^ length);
}

function finalMix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// One key's UTF-8 bytes, reused by every lookup.
const scratch = new Uint8Array(MAX_KEY_BYTES);

/**
 * Writes the UTF-8 bytes of a key no longer than the limit into scratch and
 * returns how many there are. Lone surrogates become U+FFFD, as in utf8().
 */
function encodeKey(key: string): number {
  let n = 0;
  for (let i = 0; i < key.length; i++) {
    let cp = key.charCodeAt(i);
    if (cp < 0x80) {
      scratch[n++] = cp;
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < key.length) {
      const next = key.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x800) {
      scratch[n++] = 0xc0 | (cp >> 6);
      scratch[n++] = 0x80 | (cp & 0x3f);
    } else if (cp < 0x10000) {
      scratch[n++] = 0xe0 | (cp >> 12);
      scratch[n++] = 0x80 | ((cp >> 6) & 0x3f);
      scratch[n++] = 0x80 | (cp & 0x3f);
    } else {
      scratch[n++] = 0xf0 | (cp >> 18);
      scratch[n++] = 0x80 | ((cp >> 12) & 0x3f);
      scratch[n++] = 0x80 | ((cp >> 6) & 0x3f);
      scratch[n++] = 0x80 | (cp & 0x3f);
    }
  }
  return n;
}

/**
 * UTF-16 length of well-formed UTF-8, or -1 if the bytes are not well-formed:
 * no overlong forms, no surrogates, nothing above U+10FFFF, nothing cut off.
 */
export function utf16LengthOfUtf8(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let units = 0;
  let i = start;
  while (i < end) {
    const b = bytes[i] as number;
    if (b < 0x80) {
      i += 1;
      units += 1;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      if (b === 0xe0) lo = 0xa0;
      else if (b === 0xed) hi = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      if (b === 0xf0) lo = 0x90;
      else if (b === 0xf4) hi = 0x8f;
    } else return -1;
    if (i + need >= end) return -1;
    const second = bytes[i + 1] as number;
    if (second < lo || second > hi) return -1;
    for (let k = 2; k <= need; k++) {
      const c = bytes[i + k] as number;
      if (c < 0x80 || c > 0xbf) return -1;
    }
    i += need + 1;
    units += need === 3 ? 2 : 1;
  }
  return units;
}

const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Builds a membership file from newline-separated keys arriving in chunks of
 * any size, as from a streaming upload. Each line is a key as written: a
 * trailing "\r" is dropped and blank lines are skipped, nothing else is
 * trimmed. Holds 8 bytes per key read so far plus at most one partial line,
 * and throws BigSegmentError on the first key that is too long or not UTF-8,
 * or once there are more keys than BIG_SEGMENT_LIMITS.keys.
 */
export class BigSegmentBuilder {
  // Hashes laid out so that a BigUint64Array over the same memory reads each
  // pair as one 64-bit number: sorting that sorts by (high, low).
  private words = new Uint32Array(1024);
  private count = 0;
  private line = 0;
  private partial = new Uint8Array(MAX_KEY_BYTES + 1);
  private partialLength = 0;
  private finished = false;

  /** Keys read so far, duplicates included. */
  get keys(): number {
    return this.count;
  }

  /** Adds the lines in `chunk`; the last one may continue in the next chunk. */
  push(chunk: Uint8Array): void {
    if (this.finished) throw new Error('BigSegmentBuilder is finished');
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos);
      const end = nl === -1 ? chunk.length : nl;
      if (this.partialLength > 0 || nl === -1) {
        this.appendPartial(chunk, pos, end);
        if (nl === -1) return;
        this.addLine(this.partial, 0, this.partialLength);
        this.partialLength = 0;
      } else {
        this.addLine(chunk, pos, end);
      }
      pos = end + 1;
    }
  }

  /** Adds one key given as a string, as a line holding it would be. */
  add(key: string): void {
    if (this.finished) throw new Error('BigSegmentBuilder is finished');
    this.line++;
    if (key.length === 0) return;
    if (key.length > BIG_SEGMENT_LIMITS.keyLength) this.tooLong();
    this.addHash(scratch, 0, encodeKey(key));
  }

  /** The membership file: every distinct key read, sorted by hash. */
  finish(): Uint8Array {
    if (this.finished) throw new Error('BigSegmentBuilder is finished');
    if (this.partialLength > 0) {
      this.addLine(this.partial, 0, this.partialLength);
      this.partialLength = 0;
    }
    this.finished = true;
    const sorted = new BigUint64Array(this.words.buffer, 0, this.count).sort();
    const words = new Uint32Array(sorted.buffer, 0, this.count * 2);
    const [hiAt, loAt] = littleEndian ? [1, 0] : [0, 1];
    let distinct = 0;
    for (let i = 0; i < this.count; i++) {
      if (i > 0 && sorted[i] === sorted[i - 1]) continue;
      distinct++;
    }
    const out = new Uint8Array(BIG_SEGMENT_HEADER_BYTES + distinct * 8);
    const view = new DataView(out.buffer);
    let at = BIG_SEGMENT_HEADER_BYTES;
    for (let i = 0; i < this.count; i++) {
      if (i > 0 && sorted[i] === sorted[i - 1]) continue;
      view.setUint32(at, words[i * 2 + hiAt] as number);
      view.setUint32(at + 4, words[i * 2 + loAt] as number);
      at += 8;
    }
    out.set(MAGIC, 0);
    out[4] = BIG_SEGMENT_VERSION;
    view.setUint32(8, distinct);
    view.setUint32(12, murmur3Bytes(out.subarray(BIG_SEGMENT_HEADER_BYTES), distinct));
    this.words = new Uint32Array(0);
    return out;
  }

  private appendPartial(chunk: Uint8Array, start: number, end: number): void {
    const length = this.partialLength + (end - start);
    // One byte of room for a "\r" after the longest key.
    if (length > MAX_KEY_BYTES + 1) {
      this.line++;
      this.tooLong();
    }
    this.partial.set(chunk.subarray(start, end), this.partialLength);
    this.partialLength = length;
  }

  private addLine(bytes: Uint8Array, start: number, end: number): void {
    this.line++;
    if (end > start && bytes[end - 1] === 0x0d) end--;
    if (end === start) return;
    if (end - start > MAX_KEY_BYTES) this.tooLong();
    const units = utf16LengthOfUtf8(bytes, start, end);
    if (units < 0) {
      throw new BigSegmentError('INVALID_UTF8', `line ${this.line} is not UTF-8`, this.line);
    }
    if (units > BIG_SEGMENT_LIMITS.keyLength) this.tooLong();
    this.addHash(bytes, start, end);
  }

  private addHash(bytes: Uint8Array, start: number, end: number): void {
    if (this.count >= BIG_SEGMENT_LIMITS.keys) {
      throw new BigSegmentError(
        'TOO_MANY_KEYS',
        `more than ${BIG_SEGMENT_LIMITS.keys} keys`,
        this.line,
      );
    }
    if (this.count * 2 === this.words.length) {
      const grown = new Uint32Array(Math.min(this.words.length * 2, BIG_SEGMENT_LIMITS.keys * 2));
      grown.set(this.words);
      this.words = grown;
    }
    hashPair(bytes, start, end);
    const hi = pairHi;
    const lo = pairLo;
    const at = this.count * 2;
    this.words[at] = littleEndian ? lo : hi;
    this.words[at + 1] = littleEndian ? hi : lo;
    this.count++;
  }

  private tooLong(): never {
    throw new BigSegmentError(
      'KEY_TOO_LONG',
      `line ${this.line} is longer than ${BIG_SEGMENT_LIMITS.keyLength} characters`,
      this.line,
    );
  }
}

/** A membership file built from `keys`, as BigSegmentBuilder.add builds it. */
export function encodeBigSegment(keys: Iterable<string>): Uint8Array {
  const builder = new BigSegmentBuilder();
  for (const key of keys) builder.add(key);
  return builder.finish();
}

/** A checked membership file. Lookups read the file's bytes in place. */
export class BigSegment {
  /** Use parseBigSegment, which checks the file first. */
  constructor(
    private readonly view: DataView,
    /** Distinct member hashes in the file. */
    readonly size: number,
    /** The file's checksum, from its header. */
    readonly checksum: number,
  ) {}

  /** Whether `key` is a member. Empty and over-long keys never are. */
  has(key: string): boolean {
    if (key.length === 0 || key.length > BIG_SEGMENT_LIMITS.keyLength) return false;
    hashPair(scratch, 0, encodeKey(key));
    return this.hasHash(pairHi, pairLo);
  }

  /** Whether the file holds the member hash (hi, lo). */
  hasHash(hi: number, lo: number): boolean {
    const view = this.view;
    let low = 0;
    let high = this.size - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const at = BIG_SEGMENT_HEADER_BYTES + mid * 8;
      const h = view.getUint32(at);
      const l = h === hi ? view.getUint32(at + 4) : 0;
      if (h < hi || (h === hi && l < lo)) low = mid + 1;
      else if (h > hi || l > lo) high = mid - 1;
      else return true;
    }
    return false;
  }
}

/**
 * Checks a membership file: header, length, checksum and order, in that
 * order, throwing BigSegmentError with the first problem found.
 */
export function parseBigSegment(bytes: Uint8Array): BigSegment {
  const fail = (code: BigSegmentErrorCode, message: string): never => {
    throw new BigSegmentError(code, message);
  };
  if (bytes.length < BIG_SEGMENT_HEADER_BYTES) fail('TRUNCATED', 'shorter than the header');
  if (MAGIC.some((b, i) => bytes[i] !== b)) fail('BAD_MAGIC', 'not a membership file');
  if (bytes[4] !== BIG_SEGMENT_VERSION) fail('UNSUPPORTED_VERSION', `version ${bytes[4]}`);
  if (bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0) fail('BAD_HEADER', 'reserved bytes');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(8);
  if (count > BIG_SEGMENT_LIMITS.keys) {
    fail('TOO_MANY_KEYS', `${count} hashes, more than ${BIG_SEGMENT_LIMITS.keys}`);
  }
  if (bytes.length !== BIG_SEGMENT_HEADER_BYTES + count * 8) {
    fail('LENGTH_MISMATCH', `${bytes.length} bytes for ${count} hashes`);
  }
  const checksum = view.getUint32(12);
  if (murmur3Bytes(bytes.subarray(BIG_SEGMENT_HEADER_BYTES), count) !== checksum) {
    fail('CHECKSUM_MISMATCH', 'checksum does not match');
  }
  let prevHi = -1;
  let prevLo = -1;
  for (let i = 0; i < count; i++) {
    const at = BIG_SEGMENT_HEADER_BYTES + i * 8;
    const hi = view.getUint32(at);
    const lo = view.getUint32(at + 4);
    if (hi < prevHi || (hi === prevHi && lo <= prevLo)) {
      fail('NOT_SORTED', `hash ${i} is not above the one before`);
    }
    prevHi = hi;
    prevLo = lo;
  }
  return new BigSegment(view, count, checksum);
}
