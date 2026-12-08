import { compressJson } from '@flagship/streaming';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gunzipAsync = promisify(zlib.gunzip);

/** A snapshot or delta as stored: its checksum and both compressed bodies. */
export interface StoredBodies {
  checksum: string;
  gzip: Buffer;
  br: Buffer;
}

/** Compresses a JSON body both ways, off the event loop. */
export async function compress(json: string, checksum: string): Promise<StoredBodies> {
  return { checksum, ...(await compressJson(json)) };
}

/** The JSON a stored body holds. */
export async function inflate(bodies: StoredBodies): Promise<string> {
  return (await gunzipAsync(bodies.gzip)).toString('utf8');
}
