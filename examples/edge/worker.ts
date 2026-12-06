// A Workers-style fetch handler that evaluates one flag for 1,000 users with
// @flagship/edge. The client lives as long as the isolate: a cold start reads
// the last good ruleset from the runtime's Cache API, or else the server, and
// once the ruleset is older than FLAGSHIP_MAX_AGE_MS it is still served while
// one conditional request refreshes it in the background. Exposures from a
// request are sent through ctx.waitUntil after the response.
//
//   GET /summary?flag=new-checkout  how many of the users are on, and which
//   GET /?flag=new-checkout&user=7  one user's detail
import { EdgeClient, webCache, type FlagScope, type WaitUntil } from '@flagship/edge';

export interface Env {
  FLAGSHIP_SDK_KEY: string;
  FLAGSHIP_URL: string;
  /** How long a ruleset is served before a background refresh (30 s if unset). */
  FLAGSHIP_MAX_AGE_MS?: string;
}

const USERS = 1000;
let client: EdgeClient | undefined;

/** The Cache API cache workerd and Workers share between isolates, if this runtime has one. */
async function sharedCache(): Promise<ReturnType<typeof webCache> | undefined> {
  if (typeof caches === 'undefined') return undefined;
  const named = (caches as unknown as { default?: Parameters<typeof webCache>[0] }).default;
  return webCache(named ?? (await caches.open('flagship')));
}

async function clientFor(env: Env): Promise<EdgeClient> {
  if (client === undefined) {
    const maxAge = Number(env.FLAGSHIP_MAX_AGE_MS);
    const cache = await sharedCache();
    client = new EdgeClient({
      sdkKey: env.FLAGSHIP_SDK_KEY,
      baseUrl: env.FLAGSHIP_URL,
      ...(cache === undefined ? {} : { cache }),
      ...(maxAge > 0 ? { maxAgeMs: maxAge } : {}),
    });
  }
  return client;
}

/** First 16 hex characters of SHA-256 over the keys joined with commas, as the other examples print it. */
async function digestOf(keys: string[]): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(keys.join(',')));
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

async function summary(flags: FlagScope, flag: string, c: EdgeClient): Promise<Response> {
  const on: string[] = [];
  for (let i = 0; i < USERS; i++) {
    const key = `user-${i}`;
    if (flags.boolVariation(flag, { key }, false)) on.push(key);
  }
  return Response.json({
    flag,
    on: on.length,
    users: USERS,
    digest: await digestOf(on),
    version: flags.version ?? null,
    checksum: c.checksum ?? null,
    status: c.status,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: WaitUntil): Promise<Response> {
    const url = new URL(request.url);
    const flag = url.searchParams.get('flag');
    if (request.method !== 'GET' || flag === null) {
      return Response.json(
        { error: 'GET /summary?flag=KEY or /?flag=KEY&user=N' },
        { status: 400 },
      );
    }
    const c = await clientFor(env);
    return c.run(ctx, async (flags) => {
      if (url.pathname === '/summary') return summary(flags, flag, c);
      const key = `user-${url.searchParams.get('user') ?? '0'}`;
      return Response.json({ user: key, ...flags.boolDetail(flag, { key }, false) });
    });
  },
};
