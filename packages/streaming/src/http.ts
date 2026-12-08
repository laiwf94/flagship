import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);

/**
 * Brotli quality 5. On a 1.5 MiB ruleset it takes about a fifth of the time
 * quality 9 does for a body within 5% of its size, and quality 11 is tens of
 * times slower again (see Snapshots in docs/DESIGN.md).
 */
export const BROTLI_QUALITY = 5;

/** A JSON body compressed both ways. */
export interface CompressedBodies {
  gzip: Buffer;
  br: Buffer;
}

/** Compresses a JSON body with gzip level 6 and brotli quality 5, off the event loop. */
export async function compressJson(json: string): Promise<CompressedBodies> {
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
  return { gzip, br };
}

export type Encoding = 'br' | 'gzip' | 'identity';

/** What each encoding adds to a version's entity tag. */
export const ENCODING_SUFFIX: Record<Encoding, string> = { br: '.br', gzip: '.gz', identity: '' };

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

/**
 * Whether an If-None-Match header names this version in any encoding. Each
 * encoding has its own strong tag, as RFC 9110 asks, but they all name the
 * same ruleset, so any of them is current.
 */
export function etagMatches(header: string | undefined, tag: string): boolean {
  if (header === undefined) return false;
  for (const raw of header.split(',')) {
    const t = raw.trim();
    if (t === '*') return true;
    const m = /^(?:W\/)?"([^"]*)"$/.exec(t);
    if (m?.[1]?.replace(/\.(?:br|gz)$/, '') === tag) return true;
  }
  return false;
}

/** A Last-Event-ID header that names a ruleset version, as a number. */
export function parseLastEventId(raw: unknown): number | undefined {
  return typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;
}

/** The SSE response headers every flagship stream starts with. */
export function streamHeaders(
  requestId: string,
  environmentProtected: boolean,
): Record<string, string> {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'x-request-id': requestId,
    'access-control-allow-origin': '*',
    [PROTECTED_HEADER]: String(environmentProtected),
  };
}

/**
 * Tells an SDK whether its environment needs approvals for changes. SDKs
 * apply local overrides only when this says false, so a production key never
 * serves a value someone set on their machine. It is sent on every answer, so
 * an SDK notices on its next poll or reconnect when an environment becomes
 * protected.
 */
export const PROTECTED_HEADER = 'x-flagship-environment-protected';

/** What a ruleset response's body holds: `full` or `delta`. */
export const RULESET_HEADER = 'x-flagship-ruleset';

/** Asks EventSource to wait a little before reconnecting after a drop. */
export const STREAM_PREAMBLE = 'retry: 2000\n\n';
