// Runs the conformance cases through EdgeClient against the in-memory
// FakeServer. Like the package itself it needs only fetch, Web Streams and
// Web Crypto, so the same code runs under Node (src/conformance.test.ts) and
// is bundled for Deno and workerd (runtimes/runtimes.test.ts).

import { mismatch, type ConformanceCase, type Observed } from '@flagship/conformance/compare';
import { EdgeClient, type Context } from '../src/client.js';
import { FakeServer, KEY, until, withChecksum } from './fake.js';

export interface CaseReport {
  name: string;
  /** Evaluations compared with the case's expectations. */
  evaluations: number;
  /** Stream patches applied and verified. */
  patches: number;
  failures: string[];
}

export interface Report {
  runtime: string;
  cases: CaseReport[];
}

const BASE = 'https://flags.example.com';

/**
 * Cold-starts a client from the case's ruleset, evaluates every test in one
 * request scope, then, for cases with checksums, streams each patch and
 * checks the client verified it to the expected checksum with no resync.
 */
export async function runCase(c: ConformanceCase): Promise<CaseReport> {
  const report: CaseReport = { name: c.name, evaluations: 0, patches: 0, failures: [] };
  const fail = (message: string) => {
    report.failures.push(message);
  };
  // The server sends the checksum the case expects, so a client that
  // computed another one would refuse the ruleset.
  const served =
    c.checksum === undefined ? withChecksum(c.ruleset) : { ...c.ruleset, checksum: c.checksum };
  const server = new FakeServer(served);
  const client = new EdgeClient({
    sdkKey: KEY,
    baseUrl: BASE,
    fetch: server.fetch,
    sendExposures: false,
  });
  try {
    const scope = await client.scope();
    if (client.status !== 'ready') fail(`status ${client.status} after the first scope`);
    if (scope.version !== c.ruleset.version) fail(`scope version ${String(scope.version)}`);
    for (const t of c.tests) {
      const d = scope.jsonDetail(t.flag, t.context as Context, null);
      const observed: Observed =
        d.reason === 'ERROR'
          ? { reason: 'ERROR', errorCode: d.errorCode ?? '' }
          : { reason: d.reason, variant: d.variant ?? '', value: d.value };
      const problem = mismatch(t.expect, observed);
      if (problem !== undefined) fail(`${t.name}: ${problem}`);
      report.evaluations++;
    }
    scope.end();

    if (c.checksum !== undefined) {
      if (client.checksum !== c.checksum) fail(`checksum ${String(client.checksum)}`);
      const stop = new AbortController();
      const connected = client.connect({ signal: stop.signal });
      try {
        await until(() => server.streams.length === 1);
        for (const p of c.patches ?? []) {
          server.patch(p.kind, p.key, p.value, p.checksum);
          await until(() => client.version === p.version || client.resyncs > 0);
          if (client.version !== p.version) fail(`patch ${p.version} was not applied`);
          if (client.checksum !== p.checksum) {
            fail(`after patch ${p.version}: checksum ${String(client.checksum)}`);
          }
          report.patches++;
        }
        if (client.resyncs !== 0) fail(`${client.resyncs} resyncs`);
      } finally {
        stop.abort();
        await connected;
      }
    }
  } catch (err) {
    fail(`threw ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  } finally {
    await client.close();
  }
  return report;
}

export async function runAll(runtime: string, cases: ConformanceCase[]): Promise<Report> {
  const out: CaseReport[] = [];
  for (const c of cases) out.push(await runCase(c));
  return { runtime, cases: out };
}
