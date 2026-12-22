// SSE fan-out: N streams on one server, one change, how long until each
// stream has it. Starts Postgres (Testcontainers) and the built server.
//
// Usage: pnpm bench:fanout [N ...]   (defaults to 1000 10000)
//
// --trace measures what exporting traces costs the fan-out. It runs two
// servers on the same database, one with tracing off and one sampling every
// request and exporting every span over OTLP/HTTP to a local collector, each
// holding N streams. Changes alternate between them (off, on, on, off, ...);
// each counts for the server that made it, timed on that server's streams.
// It exits 1 when exporting adds 5% or more to the p50 or p99 at any size, or
// when a trace doesn't hold both the API call and its fan-out:
//
//   pnpm bench:fanout --trace [--rounds 100] [--warmup 5]
//                     [--out bench/results/fanout-tracing.json] [N ...]
//
// --rounds is the measured changes per side, after --warmup unmeasured ones.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { startOtlpSink } from './otlp-sink.mjs';
import { openStreams } from './stream-pool.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1];
  args.splice(i, 2);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
};
const traceMode = args.includes('--trace');
if (traceMode) args.splice(args.indexOf('--trace'), 1);
const OUT = option('--out', undefined);
/** Measured changes per run, or per side with --trace. */
const ROUNDS = Number(option('--rounds', traceMode ? '100' : '20'));
/** Unmeasured changes per side before measuring, with --trace. */
const WARMUP = Number(option('--warmup', '5'));
if (!(ROUNDS >= 1) || !(WARMUP >= 0))
  throw new Error('--rounds must be at least 1, --warmup at least 0');
const sizes = args.map(Number).filter((n) => n > 0);
const N = sizes.length > 0 ? sizes : [1000, 10_000];
const WORKERS = 4;
/** Exporting may add less than this to p50 and p99 at every size. */
const BUDGET = 0.05;
/** The flag the image starts the server with; see Tracing in docs/DESIGN.md. */
const CONTEXT_FRAME = '--experimental-async-context-frame';
const ADMIN = { email: 'bench@example.com', password: 'benchmark password 1' };
const P = '/api/projects/default';

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
const pg = await new PostgreSqlContainer('postgres:17-alpine').start();
const sink = traceMode ? await startOtlpSink() : undefined;

/** The built server; `traced` samples every request and sends every span to the local collector. */
async function startServer(traced) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const { FLAGSHIP_OTLP_ENDPOINT: _, ...inherited } = process.env;
  // Started the way the image starts it: async context in AsyncContextFrame.
  const child = spawn(process.execPath, [CONTEXT_FRAME, 'apps/server/dist/main.js'], {
    env: {
      ...inherited,
      FLAGSHIP_DATABASE_URL: pg.getConnectionUri(),
      FLAGSHIP_HOST: '127.0.0.1',
      FLAGSHIP_PORT: String(port),
      FLAGSHIP_ADMIN_EMAIL: ADMIN.email,
      FLAGSHIP_ADMIN_PASSWORD: ADMIN.password,
      FLAGSHIP_MAX_STREAMS: '50000',
      FLAGSHIP_MAX_STREAMS_PER_KEY: '50000',
      FLAGSHIP_LOG_LEVEL: 'warn',
      ...(traced ? { FLAGSHIP_OTLP_ENDPOINT: sink.url, FLAGSHIP_TRACE_SAMPLE_RATIO: '1' } : {}),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/readyz`)).ok) break;
    } catch {}
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    if (i > 150) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  const res = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ADMIN),
  });
  if (!res.ok) throw new Error(`sign-in: ${res.status}`);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await res.json();
  const api = async (method, path, body, headers = {}) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        cookie,
        'x-csrf-token': csrfToken,
        'content-type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  return { child, base, api, traced };
}

async function stopServer(server) {
  // SIGTERM sends whatever spans are still queued before the process exits.
  server.child.kill('SIGTERM');
  if (server.child.exitCode === null) await once(server.child, 'exit');
}

/** CPU seconds (user + system) the process has used, or null off Linux. */
function cpuSeconds(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the parenthesised command name; utime and stime are 14 and 15.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return null;
  }
}

/**
 * The server's own totals from /metrics: seconds and count for the kill-switch
 * API call (arrival to response) and for fan-outs (NOTIFY to the last write).
 */
async function serverTimes(server) {
  const text = await (await fetch(`${server.base}/metrics`)).text();
  const read = (pattern) => {
    let sum = 0;
    for (const m of text.matchAll(pattern)) sum += Number(m[1]);
    return sum;
  };
  return {
    apiSeconds: read(
      /^flagship_admin_request_duration_seconds_sum\{[^}]*kill-switch[^}]*\} (\S+)$/gm,
    ),
    apiCount: read(
      /^flagship_admin_request_duration_seconds_count\{[^}]*kill-switch[^}]*\} (\S+)$/gm,
    ),
    fanOutSeconds: read(/^flagship_sse_fanout_duration_seconds_sum\{[^}]*\} (\S+)$/gm),
    fanOutCount: read(/^flagship_sse_fanout_duration_seconds_count\{[^}]*\} (\S+)$/gm),
  };
}
const perCall = (before, after, sum, count) => {
  const n = after[count] - before[count];
  return n > 0 ? ((after[sum] - before[sum]) * 1000) / n : null;
};

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function median(xs) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

function summarise(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  };
}

let nextRound = 0;
/** Each flag's kill switch as last set, so every change really changes something. */
const killed = new Array(50).fill(false);
let lastVersion = 0;

/** Opens n streams to `server` in a pool process of its own. */
function connect(server, n, secret) {
  return openStreams({ url: `${server.base}/sdk/v1/stream`, key: secret, n, workers: WORKERS });
}

/**
 * Turns the kill switch of the next flag through `server` and resolves with
 * the version it made, the moment the call was sent, and its trace id when it
 * sent a traceparent. Waits until every stream in `pools` has the version.
 */
async function change(server, secret, pools, trace) {
  const i = nextRound++;
  const headers = {};
  let traceId;
  if (trace) {
    traceId = (BigInt(Date.now()) * 1_000_000n + BigInt(i)).toString(16).padStart(32, '0');
    headers.traceparent = `00-${traceId}-${'0'.repeat(15)}1-01`;
  }
  const flag = i % 50;
  killed[flag] = !killed[flag];
  const sent = performance.timeOrigin + performance.now();
  await server.api(
    'POST',
    `${P}/flags/flag-${flag}/environments/production/kill-switch`,
    { enabled: killed[flag] },
    headers,
  );
  const ruleset = await (
    await fetch(`${server.base}/sdk/v1/ruleset`, { headers: { authorization: `Bearer ${secret}` } })
  ).json();
  const version = ruleset.version;
  if (!(version > lastVersion)) throw new Error(`the change made no new version (${version})`);
  lastVersion = version;
  const deadline = Date.now() + 30_000;
  for (const pool of pools) {
    while (pool.got(version) < pool.n) {
      if (Date.now() > deadline)
        throw new Error(`only ${pool.got(version)}/${pool.n} streams got version ${version}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  return { version, sent, traceId };
}

/** Every stream's latency for one change, and that change's p50 and p99. */
function latencyOf(pool, version, sent) {
  const ms = pool.at(version).map((at) => at - sent);
  const { p50, p99 } = summarise(ms);
  return { ms, p50, p99 };
}

/** Connects n streams, makes `rounds` changes and returns every stream's latency for each. */
async function measure(server, n, secret, rounds) {
  const pool = await connect(server, n, secret);
  await new Promise((r) => setTimeout(r, 1000));
  const latencies = [];
  for (let round = 0; round < rounds; round++) {
    const { version, sent } = await change(server, secret, [pool]);
    for (const ms of latencyOf(pool, version, sent).ms) latencies.push(ms);
    await new Promise((r) => setTimeout(r, 300));
  }
  await pool.close();
  await new Promise((r) => setTimeout(r, 1500));
  return latencies;
}

const fmt = (ms) => `${ms.toFixed(1)} ms`;
const opt = (ms) => (ms === null || ms === undefined ? 'n/a' : fmt(ms));
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

// Seed once: 50 flags and a server key.
const off = await startServer(false);
for (let i = 0; i < 50; i++)
  await off.api('POST', `${P}/flags`, { key: `flag-${i}`, name: `Flag ${i}`, type: 'boolean' });
const { secret } = await off.api('POST', `${P}/environments/production/api-keys`, {
  kind: 'server',
  name: 'bench',
});

if (!traceMode) {
  const results = [];
  for (const n of N) results.push({ n, ...summarise(await measure(off, n, secret, ROUNDS)) });
  console.log(
    `\n${ROUNDS} changes per run; latency from the API call that makes the change to the patch arriving at each stream.\n`,
  );
  console.log('| Connected streams | p50 | p99 | max |');
  console.log('|---|---|---|---|');
  for (const r of results)
    console.log(
      `| ${r.n.toLocaleString('en-US')} | ${fmt(r.p50)} | ${fmt(r.p99)} | ${fmt(r.max)} |`,
    );
  await stopServer(off);
  await pg.stop();
  process.exit(0);
}

const on = await startServer(true);
const sizesOut = [];
const problems = [];
for (const n of N) {
  // Both servers hold n streams for the whole size. Every change reaches both
  // (each fans out every change); a change counts for the side whose server
  // made it, measured on that server's streams. Changes alternate off, on,
  // on, off, ... so each side goes first as often as second.
  const pools = { off: await connect(off, n, secret), on: await connect(on, n, secret) };
  const servers = { off, on };
  await new Promise((r) => setTimeout(r, 1000));
  const sides = {
    off: { latencies: [], perChange: [] },
    on: { latencies: [], perChange: [] },
  };
  const traces = [];
  const spansBefore = (await sink.stats()).spans;
  const before = {};
  const cpuBefore = {};
  for (let round = -2 * WARMUP; round < 2 * ROUNDS; round++) {
    if (round === 0) {
      for (const name of ['off', 'on']) {
        before[name] = await serverTimes(servers[name]);
        cpuBefore[name] = cpuSeconds(servers[name].child.pid);
      }
    }
    const name = ((round + 1) >> 1) % 2 === 0 ? 'off' : 'on';
    const traced = name === 'on' && round >= 0;
    const { version, sent, traceId } = await change(
      servers[name],
      secret,
      [pools.off, pools.on],
      traced,
    );
    if (traceId !== undefined) traces.push(traceId);
    await new Promise((r) => setTimeout(r, 200));
    if (round < 0) continue;
    const { ms, p50, p99 } = latencyOf(pools[name], version, sent);
    for (const x of ms) sides[name].latencies.push(x);
    sides[name].perChange.push({ p50, p99 });
  }
  const changes = ROUNDS;
  const serverSide = {};
  for (const name of ['off', 'on']) {
    const after = await serverTimes(servers[name]);
    const cpuAfter = cpuSeconds(servers[name].child.pid);
    serverSide[name] = {
      apiMs: perCall(before[name], after, 'apiSeconds', 'apiCount'),
      fanOutMs: perCall(before[name], after, 'fanOutSeconds', 'fanOutCount'),
      // Each server handles its own side's calls and fans out every change.
      cpuMsPerChange:
        cpuBefore[name] === null || cpuAfter === null
          ? null
          : ((cpuAfter - cpuBefore[name]) * 1000) / (2 * changes),
    };
  }
  await pools.off.close();
  await pools.on.close();

  // Spans wait up to 5 s in the server's queue; let that pass, then read the traces.
  await new Promise((r) => setTimeout(r, 6000));
  await sink.settle();
  const spans = (await sink.stats()).spans - spansBefore;
  let linked = 0;
  let fanOutSawEveryStream = 0;
  for (const traceId of traces) {
    const t = await sink.trace(traceId);
    const call = [...t.keys()].some((k) => k.startsWith('POST ') && k.endsWith('/kill-switch'));
    if (call && t.has('stream fan-out')) linked++;
    if (t.get('stream fan-out')?.some((a) => a['flagship.streams'] === n)) fanOutSawEveryStream++;
  }

  // Every stream's latency for one change moves together, so pooled
  // percentiles over a few dozen changes follow the slowest changes on a
  // busy machine. The budget is checked on the typical change instead: the
  // median over changes of each change's p50 and p99 across its streams.
  const sideReport = (name) => ({
    typical: {
      p50: median(sides[name].perChange.map((c) => c.p50)),
      p99: median(sides[name].perChange.map((c) => c.p99)),
    },
    all: summarise(sides[name].latencies),
    ...serverSide[name],
  });
  const offReport = sideReport('off');
  const onReport = sideReport('on');
  const result = {
    streams: n,
    changesPerSide: changes,
    off: offReport,
    on: onReport,
    overhead: {
      p50: onReport.typical.p50 / offReport.typical.p50 - 1,
      p99: onReport.typical.p99 / offReport.typical.p99 - 1,
      cpu:
        offReport.cpuMsPerChange === null || onReport.cpuMsPerChange === null
          ? null
          : onReport.cpuMsPerChange / offReport.cpuMsPerChange - 1,
    },
    export: {
      spans,
      tracedChanges: traces.length,
      tracesWithCallAndFanOut: linked,
      fanOutSpansWithEveryStream: fanOutSawEveryStream,
    },
  };
  sizesOut.push(result);
  const label = `${n.toLocaleString('en-US')} streams`;
  if (result.overhead.p50 >= BUDGET) problems.push(`${label}: p50 ${pct(result.overhead.p50)}`);
  if (result.overhead.p99 >= BUDGET) problems.push(`${label}: p99 ${pct(result.overhead.p99)}`);
  if (linked !== changes)
    problems.push(`${label}: ${linked}/${changes} traces hold both the API call and the fan-out`);
  if (fanOutSawEveryStream !== changes)
    problems.push(
      `${label}: ${fanOutSawEveryStream}/${changes} fan-out spans counted every stream`,
    );
  await new Promise((r) => setTimeout(r, 1500));
}
await stopServer(on);
await stopServer(off);
await sink.settle();
const sinkStats = await sink.stats();
await sink.close();
const postgres = (
  await pg.exec([
    'psql',
    '-U',
    pg.getUsername(),
    '-d',
    pg.getDatabase(),
    '-tAc',
    'SHOW server_version',
  ])
).output.trim();
await pg.stop();

let commit = null;
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
} catch {}
const report = {
  schema: 1,
  suite: 'fanout-tracing',
  generatedAt: new Date().toISOString(),
  commit,
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? null,
    memoryMiB: Math.round(os.totalmem() / 2 ** 20),
    postgres,
    ci: process.env.CI === 'true',
  },
  config: {
    changesPerSide: ROUNDS,
    warmupPerSide: WARMUP,
    workers: WORKERS,
    sampleRatio: 1,
    budget: BUDGET,
    serverNodeFlags: [CONTEXT_FRAME],
  },
  collector: { requests: sinkStats.requests, spans: sinkStats.spans },
  sizes: sizesOut,
  ok: problems.length === 0,
  problems,
};
if (OUT !== undefined) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);

console.log(
  `\n${ROUNDS} changes per side, alternating between a server with tracing off and one exporting every span over OTLP/HTTP, each holding the same number of streams.`,
);
console.log(
  "p50 and p99: the median over changes of each change's percentile across its streams; all: every latency pooled.\n",
);
console.log(
  '| Streams | Tracing | p50 | p99 | All p50 | All p99 | All max | API call | Fan-out | Server CPU per change |',
);
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const r of sizesOut) {
  for (const [label, s] of [
    ['off', r.off],
    ['on', r.on],
  ])
    console.log(
      `| ${r.streams.toLocaleString('en-US')} | ${label} | ${fmt(s.typical.p50)} | ${fmt(s.typical.p99)} | ${fmt(s.all.p50)} | ${fmt(s.all.p99)} | ${fmt(s.all.max)} | ${opt(s.apiMs)} | ${opt(s.fanOutMs)} | ${opt(s.cpuMsPerChange)} |`,
    );
  console.log(
    `| | added | ${pct(r.overhead.p50)} | ${pct(r.overhead.p99)} | ${pct(r.on.all.p50 / r.off.all.p50 - 1)} | ${pct(r.on.all.p99 / r.off.all.p99 - 1)} | | | | ${r.overhead.cpu === null ? 'n/a' : pct(r.overhead.cpu)} |`,
  );
}
console.log(
  `\nCollector: ${sinkStats.spans.toLocaleString('en-US')} spans in ${sinkStats.requests} requests.`,
);
if (problems.length > 0) {
  console.error(`\nOver budget (${pct(BUDGET)}) or incomplete:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`Every size within the ${pct(BUDGET)} budget.`);
process.exit(0);
