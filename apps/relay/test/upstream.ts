import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { RulesetDigest, type Flag, type Ruleset } from '@flagship/core';

export function flag(key: string, extra: Partial<Flag> = {}): Flag {
  return {
    key,
    type: 'boolean',
    variants: [
      { key: 'on', value: true },
      { key: 'off', value: false },
    ],
    enabled: true,
    offVariant: 'off',
    prerequisites: [],
    rules: [],
    fallthrough: { variant: 'on' },
    salt: key,
    clientSide: true,
    version: 1,
    ...extra,
  };
}

/** A ruleset with its checksum, as the server sends it. */
export function ruleset(version: number, ...flags: Flag[]): Ruleset {
  const r = {
    environment: 'production',
    version,
    flags: Object.fromEntries(flags.map((f) => [f.key, f])),
    segments: {},
  };
  return { ...r, checksum: RulesetDigest.of(r).checksum };
}

/** The checksum after one flag is replaced, as the server puts on a patch. */
export function patchChecksum(base: Ruleset, f: Flag | null, key = f?.key ?? ''): string {
  const flags = { ...base.flags };
  if (f === null) Reflect.deleteProperty(flags, key);
  else flags[key] = f;
  return RulesetDigest.of({ flags, segments: base.segments }).checksum;
}

export interface UpstreamConnection {
  headers: http.IncomingHttpHeaders;
  send: (text: string) => void;
  end: () => void;
}

/**
 * A stand-in for the server's GET /sdk/v1/stream: every connection is
 * recorded and the test writes to it, or `respond` answers it outright.
 */
export async function fakeUpstream() {
  const connections: UpstreamConnection[] = [];
  const waiters: (() => void)[] = [];
  let respond: ((req: http.IncomingMessage, res: http.ServerResponse) => boolean) | undefined;
  const server = http.createServer((req, res) => {
    if (respond?.(req, res) === true) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('retry: 2000\n\n');
    connections.push({
      headers: req.headers,
      send: (text) => res.write(text),
      end: () => res.end(),
    });
    for (const w of waiters.splice(0)) w();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    connections,
    setRespond(fn: typeof respond) {
      respond = fn;
    },
    /** Resolves with connection number `n` (1-based) once it is open. */
    async connection(n: number, timeoutMs = 5000): Promise<UpstreamConnection> {
      const deadline = Date.now() + timeoutMs;
      while (connections.length < n) {
        if (Date.now() > deadline) throw new Error(`connection ${n} never came`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
      return connections[n - 1]!;
    },
    close: () =>
      new Promise<void>((r) => {
        server.close(() => {
          r();
        });
        server.closeAllConnections();
      }),
  };
}

export const put = (r: Ruleset) => `id: ${r.version}\nevent: put\ndata: ${JSON.stringify(r)}\n\n`;

export const patch = (version: number, f: Flag | null, checksum: string, key = f?.key ?? '') =>
  `id: ${version}\nevent: patch\ndata: ${JSON.stringify({ kind: 'flag', key, value: f, checksum })}\n\n`;
