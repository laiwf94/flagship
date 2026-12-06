import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);
const gunzipAsync = promisify(zlib.gunzip);

/**
 * Brotli quality 5. On a 1.5 MiB ruleset it takes about a fifth of the time
 * quality 9 does for a body within 5% of its size, and quality 11 is tens of
 * times slower again (see Snapshots in docs/DESIGN.md).
 */
export const BROTLI_QUALITY = 5;

/** A snapshot or delta as stored: its checksum and both compressed bodies. */
export interface StoredBodies {
  checksum: string;
  gzip: Buffer;
  br: Buffer;
}

/** Compresses a JSON body both ways, off the event loop. */
export async function compress(json: string, checksum: string): Promise<StoredBodies> {
  const raw = Buffer.from(json, 'utf8');
  const [gzip, br] = await Promise.all([
    gzipAsync(raw, { level: 6 }),
    brotliAsync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    }),
  ]);
  return { checksum, gzip, br };
}

/** The JSON a stored body holds. */
export async function inflate(bodies: StoredBodies): Promise<string> {
  return (await gunzipAsync(bodies.gzip)).toString('utf8');
}

export type Encoding = 'br' | 'gzip' | 'identity';

/**
 * The best encoding an Accept-Encoding header allows: brotli, then gzip,
 * then none. Honours q-values, including q=0 refusals and `*`.
 */
export function pickEncoding(header: string | undefined): Encoding {
  if (header === undefined || header === '') return 'identity';
  const q = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name = '', ...params] = part.trim().toLowerCase().split(';');
    if (name === '') continue;
    let weight = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([01](?:\.\d{0,3})?)\s*$/.exec(p);
      if (m?.[1] !== undefined) weight = Number(m[1]);
    }
    q.set(name.trim(), weight);
  }
  const weight = (name: string) => q.get(name) ?? q.get('*') ?? 0;
  const br = weight('br');
  const gzip = Math.max(weight('gzip'), q.get('x-gzip') ?? 0);
  if (br > 0 && br >= gzip) return 'br';
  if (gzip > 0) return 'gzip';
  return 'identity';
}
