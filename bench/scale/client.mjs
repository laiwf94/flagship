// Scale load generator: SDK streams through relays (or straight to a server),
// and how long each change takes to reach every one of them.
//
//   node bench/scale/client.mjs generator [--port 9100] [--host 0.0.0.0]
//     Holds streams on command. Start one or more, on as many machines or
//     containers as the stream count needs.
//
//   node bench/scale/client.mjs drive --server URL --targets URL[,URL...]
//       --generators URL[,URL...] [--streams 10000] [--changes 20] [--out FILE]
//     Signs in to the server, creates the bench flags and a server key, has the
//     generators open the streams spread over the targets, makes the changes
//     one at a time and measures from the API call that makes each change to
//     every stream receiving it. Writes a JSON report and prints a summary.
//
// A list entry `dns:NAME:PORT` stands for every address NAME resolves to, so
// `dns:relay:8090` covers each replica of a Compose service. Generators,
// relays and the driver must share a clock (one host, or NTP); latencies are
// differences of wall-clock times taken on different processes.
// bench/scale/run.sh runs the whole stack in Docker (bench/scale/docker-compose.yml).
import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { writeFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';

const SCHEMA = 1;
const now = () => performance.timeOrigin + performance.now();

class UsageError extends Error {}

// ---------------------------------------------------------------- generator

/**
 * Serves the control API the driver uses:
 *   POST /start {targets, key, streams, workers?, concurrency?}   open the streams
 *   POST /mark                     start a utilisation window on every worker
 *   GET  /status                   streams open and ready, failures, versions reached
 *   GET  /arrivals?version=V       arrival times for V; forgets V and older
 *   POST /stop                     close every stream
 */
export async function generator({ host, port }) {
  let workers = [];
  let seq = 0;
  const pending = new Map();
  const ask = (worker, message, transfer) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      worker.postMessage({ ...message, id }, transfer);
    });

  const start = (body) => {
    if (workers.length > 0) throw Object.assign(new Error('already started'), { status: 409 });
    const { targets, key, streams } = body;
    if (!Array.isArray(targets) || targets.length === 0 || typeof key !== 'string')
      throw Object.assign(new Error('targets and key are required'), { status: 400 });
    if (!Number.isInteger(streams) || streams < 1)
      throw Object.assign(new Error('streams must be a positive integer'), { status: 400 });
    const n = Math.max(1, Math.min(body.workers ?? os.availableParallelism(), streams));
    const per = Math.ceil(streams / n);
    for (let offset = 0; offset < streams; offset += per) {
      const worker = new Worker(new URL('./streams.mjs', import.meta.url), {
        workerData: {
          targets,
          key,
          count: Math.min(per, streams - offset),
          // Each generator gets its own offset so the targets stay evenly loaded overall.
          offset: offset + (body.offset ?? 0),
          concurrency: body.concurrency ?? 100,
        },
      });
      worker.on('message', (m) => {
        const p = pending.get(m.id);
        if (p === undefined) return;
        pending.delete(m.id);
        p.resolve(m);
      });
      worker.on('error', (err) => {
        for (const p of pending.values()) p.reject(err);
        pending.clear();
      });
      workers.push(worker);
    }
  };

  const status = async () => {
    const parts = await Promise.all(workers.map((w) => ask(w, { type: 'status' })));
    const total = {
      workers: workers.length,
      open: 0,
      ready: 0,
      failures: 0,
      reconnects: 0,
      gaps: 0,
      maxVersion: 0,
      maxUtilization: 0,
      rssBytes: process.memoryUsage.rss(),
      counts: {},
    };
    for (const { status: s } of parts) {
      for (const k of ['open', 'ready', 'failures', 'reconnects', 'gaps']) total[k] += s[k];
      total.maxVersion = Math.max(total.maxVersion, s.maxVersion);
      total.maxUtilization = Math.max(total.maxUtilization, s.utilization);
      for (const [v, c] of Object.entries(s.counts)) total.counts[v] = (total.counts[v] ?? 0) + c;
    }
    return total;
  };

  const stop = async () => {
    const closing = workers;
    workers = [];
    for (const p of pending.values()) p.reject(new Error('stopped'));
    pending.clear();
    await Promise.all(closing.map((w) => w.terminate()));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://generator');
    const reply = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const route = `${req.method} ${url.pathname}`;
      (async () => {
        if (route === 'POST /start') {
          start(JSON.parse(raw || '{}'));
          return [202, { workers: workers.length }];
        }
        if (route === 'POST /stop') {
          await stop();
          return [200, { stopped: true }];
        }
        if (route === 'GET /healthz') return [200, { ok: true }];
        if (workers.length === 0) return [409, { error: 'not started' }];
        if (route === 'POST /mark') {
          await Promise.all(workers.map((w) => ask(w, { type: 'mark' })));
          return [200, {}];
        }
        if (route === 'GET /status') return [200, await status()];
        if (route === 'GET /arrivals') {
          const param = url.searchParams.get('version');
          const version = Number(param);
          if (param === null || param === '' || !Number.isInteger(version))
            return [400, { error: 'version is required' }];
          const parts = await Promise.all(workers.map((w) => ask(w, { type: 'collect', version })));
          // Rounded to 10 µs: plenty for latencies in ms, and a third of the JSON.
          const at = parts.flatMap((p) => Array.from(p.at, (t) => Math.round(t * 100) / 100));
          return [200, { version, at }];
        }
        return [404, { error: `no route ${route}` }];
      })().then(
        ([code, body]) => reply(code, body),
        (err) => reply(err.status ?? 500, { error: String(err.message ?? err) }),
      );
    });
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  return {
    url: `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`,
    port: address.port,
    close: async () => {
      await stop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ------------------------------------------------------------------- driver

/** Expands `dns:NAME:PORT` entries to one URL per resolved address. */
export async function expand(list) {
  const out = [];
  for (const entry of list) {
    if (!entry.startsWith('dns:')) {
      out.push(entry.replace(/\/+$/, ''));
      continue;
    }
    const m = /^dns:([^:]+):(\d+)$/.exec(entry);
    if (m === null) throw new UsageError(`${entry}: expected dns:NAME:PORT`);
    const addresses = await lookup(m[1], { all: true });
    for (const a of addresses.sort((x, y) => x.address.localeCompare(y.address)))
      out.push(`http://${a.family === 6 ? `[${a.address}]` : a.address}:${m[2]}`);
  }
  return out;
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return undefined;
  // Nearest rank: the smallest value with at least p% of the values at or below it.
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarise(values) {
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (const v of sorted) sum += v;
  const round = (v) => (v === undefined ? null : Math.round(v * 100) / 100);
  return {
    count: sorted.length,
    min: round(sorted[0]),
    p50: round(percentile(sorted, 50)),
    p90: round(percentile(sorted, 90)),
    p99: round(percentile(sorted, 99)),
    p999: round(percentile(sorted, 99.9)),
    max: round(sorted[sorted.length - 1]),
    mean: round(sorted.length === 0 ? undefined : sum / sorted.length),
  };
}

/** Reads `name{labels} value` samples from a Prometheus text page. */
export function metric(text, name, labels = '') {
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) continue;
    const [series, value] = line.split(' ');
    if (series === `${name}${labels}`) return Number(value);
  }
  return undefined;
}

async function http_(method, url, { headers = {}, body, timeoutMs = 30_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: globalThis.AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

async function json(method, url, options) {
  const res = await http_(method, url, options);
  if (res.status >= 300)
    throw new Error(`${method} ${url}: ${res.status} ${res.text.slice(0, 300)}`);
  return JSON.parse(res.text);
}

async function waitReady(url, what, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await http_('GET', `${url}/readyz`, { timeoutMs: 2000 });
      if (res.status === 200) return;
    } catch {}
    if (Date.now() > deadline) throw new Error(`${what} at ${url} was not ready in time`);
    await sleep(250);
  }
}

function commit() {
  if (process.env.GIT_COMMIT) return process.env.GIT_COMMIT;
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** Reads one target's /metrics: is it a relay, and how many streams does it hold? */
async function targetMetrics(url, token) {
  try {
    const res = await http_('GET', `${url}/metrics`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      timeoutMs: 5000,
    });
    if (res.status !== 200) return { url, metrics: null };
    const relay = metric(res.text, 'flagship_relay_environments') !== undefined;
    return {
      url,
      kind: relay ? 'relay' : 'server',
      streams: metric(res.text, 'flagship_sse_connections', '{kind="server"}') ?? null,
      ...(relay
        ? { upstreamConnected: metric(res.text, 'flagship_relay_upstream_connected') ?? null }
        : {}),
    };
  } catch {
    return { url, metrics: null };
  }
}

export async function drive(o, log = (line) => process.stdout.write(`${line}\n`)) {
  const server = o.server.replace(/\/+$/, '');
  const targets = await expand(o.targets);
  const generators = await expand(o.generators);
  if (targets.length === 0) throw new UsageError('--targets lists no targets');
  if (generators.length === 0) throw new UsageError('--generators lists no generators');
  const P = `${server}/api/projects/${encodeURIComponent(o.project)}`;
  const E = encodeURIComponent(o.environment);

  log(`server ${server}, ${targets.length} target(s), ${generators.length} generator(s)`);
  await waitReady(server, 'the server', o.connectTimeoutMs);
  for (const t of targets) await waitReady(t, 'target', o.connectTimeoutMs);
  for (const g of generators) {
    // A generator left running by an earlier, interrupted drive starts clean.
    await json('POST', `${g}/stop`, { timeoutMs: o.connectTimeoutMs });
  }

  const signIn = await http_('POST', `${server}/api/session`, {
    body: { email: o.email, password: o.password },
  });
  if (signIn.status !== 200) throw new Error(`sign-in failed: ${signIn.status} ${signIn.text}`);
  const cookie = (signIn.headers.get('set-cookie') ?? '').split(';')[0];
  const { csrfToken } = JSON.parse(signIn.text);
  const api = (method, url, body) =>
    json(method, url, { headers: { cookie, 'x-csrf-token': csrfToken }, body });

  // The bench flags exist after the first run; each is switched off so the
  // driver knows every flag's state without reading a possibly cached ruleset.
  const flags = Array.from({ length: o.flags }, (_, i) => `scale-${i}`);
  for (const key of flags) {
    const res = await http_('POST', `${P}/flags`, {
      headers: { cookie, 'x-csrf-token': csrfToken },
      body: { key, name: `Scale ${key.slice(6)}`, type: 'boolean' },
    });
    if (res.status !== 201 && res.status !== 409)
      throw new Error(`create flag ${key}: ${res.status} ${res.text.slice(0, 300)}`);
    await api('POST', `${P}/flags/${key}/environments/${E}/kill-switch`, { enabled: false });
  }
  const enabled = new Map(flags.map((k) => [k, false]));
  const { secret: key, id: keyId } = await api('POST', `${P}/environments/${E}/api-keys`, {
    kind: 'server',
    name: `scale ${new Date().toISOString()}`,
  });

  const report = {
    schema: SCHEMA,
    label: o.label ?? null,
    startedAt: new Date().toISOString(),
    commit: commit(),
    machine: {
      cpus: os.availableParallelism(),
      cpuModel: os.cpus()[0]?.model ?? null,
      memoryBytes: os.totalmem(),
      node: process.version,
      platform: `${os.platform()} ${os.release()}`,
    },
    config: {
      streams: o.streams,
      targets: targets.length,
      generators: generators.length,
      changes: o.changes,
      flags: o.flags,
      pauseMs: o.pauseMs,
    },
  };

  try {
    // Open the streams: an even share per generator, each spreading its own over every target.
    const t0 = now();
    const per = Math.ceil(o.streams / generators.length);
    const shares = generators.map((g, i) => ({
      g,
      n: Math.max(0, Math.min(per, o.streams - i * per)),
      offset: i * per,
    }));
    for (const { g, n, offset } of shares) {
      if (n === 0) continue;
      await json('POST', `${g}/start`, {
        body: { targets, key, streams: n, offset, workers: o.workers, concurrency: o.concurrency },
      });
    }
    const active = shares.filter((s) => s.n > 0).map((s) => s.g);
    const statuses = () => Promise.all(active.map((g) => json('GET', `${g}/status`)));
    const sum = (list, k) => list.reduce((a, s) => a + s[k], 0);

    let last = 0;
    for (;;) {
      const s = await statuses();
      const ready = sum(s, 'ready');
      if (ready >= o.streams) break;
      if (now() - t0 > o.connectTimeoutMs)
        throw new Error(
          `only ${ready} of ${o.streams} streams were ready after ${o.connectTimeoutMs / 1000} s ` +
            `(${sum(s, 'failures')} failed attempts)`,
        );
      if (now() - last > 5000) {
        log(`  ${ready.toLocaleString('en-US')} of ${o.streams.toLocaleString('en-US')} ready`);
        last = now();
      }
      await sleep(100);
    }
    const connectMs = now() - t0;
    log(`${o.streams.toLocaleString('en-US')} streams ready in ${(connectMs / 1000).toFixed(1)} s`);
    report.connect = { ms: Math.round(connectMs) };

    // Let late puts land, then take the version every stream is on.
    await sleep(1000);
    let s = await statuses();
    let version = Math.max(...s.map((x) => x.maxVersion));

    // What the server and the targets hold while the streams are open.
    const token = o.metricsToken;
    report.upstream = {
      server: await targetMetrics(server, token),
      targets: await Promise.all(
        targets.map((t) => targetMetrics(t, t.startsWith(server) ? token : undefined)),
      ),
    };

    const all = [];
    const rounds = [];
    let maxUtilization = 0;
    for (let r = 0; r < o.changes; r++) {
      const flag = flags[r % flags.length];
      const next = !enabled.get(flag);
      await Promise.all(active.map((g) => json('POST', `${g}/mark`)));
      const sentAt = now();
      await api('POST', `${P}/flags/${flag}/environments/${E}/kill-switch`, { enabled: next });
      enabled.set(flag, next);
      const expected = version + 1;
      const deadline = Date.now() + o.changeTimeoutMs;
      for (;;) {
        s = await statuses();
        const got = s.reduce((a, x) => a + (x.counts[expected] ?? 0), 0);
        if (got >= o.streams) break;
        if (Date.now() > deadline)
          throw new Error(
            `change ${r + 1}: only ${got} of ${o.streams} streams got version ${expected} ` +
              `within ${o.changeTimeoutMs / 1000} s`,
          );
        await sleep(o.streams > 5000 ? 20 : 5);
      }
      maxUtilization = Math.max(maxUtilization, ...s.map((x) => x.maxUtilization));
      const parts = await Promise.all(
        active.map((g) => json('GET', `${g}/arrivals?version=${expected}`)),
      );
      const latencies = parts.flatMap((p) => p.at.map((t) => t - sentAt));
      for (const l of latencies) all.push(l);
      const one = summarise(latencies);
      rounds.push({ version: expected, flag, p50: one.p50, p99: one.p99, max: one.max });
      log(
        `  change ${r + 1}/${o.changes} (version ${expected}): p50 ${one.p50} ms, ` +
          `p99 ${one.p99} ms, max ${one.max} ms`,
      );
      version = expected;
      await sleep(o.pauseMs);
    }

    s = await statuses();
    report.latencyMs = summarise(all);
    report.rounds = rounds;
    report.generators = s.map((x, i) => ({
      url: active[i],
      workers: x.workers,
      open: x.open,
      failures: x.failures,
      reconnects: x.reconnects,
      gaps: x.gaps,
      rssBytes: x.rssBytes,
    }));
    report.generatorMaxUtilization = Math.round(maxUtilization * 1000) / 1000;
    report.ok = sum(s, 'gaps') === 0 && sum(s, 'open') === o.streams;
    if (maxUtilization > 0.9)
      log(
        `warning: a generator thread was ${Math.round(maxUtilization * 100)}% busy during a change; ` +
          'add generators or workers so they are not what is measured',
      );
  } finally {
    await Promise.allSettled(generators.map((g) => json('POST', `${g}/stop`)));
    await http_('DELETE', `${P}/environments/${E}/api-keys/${keyId}`, {
      headers: { cookie, 'x-csrf-token': csrfToken },
    }).catch(() => {});
  }

  const l = report.latencyMs;
  log('');
  log(
    `${o.changes} changes to ${o.streams.toLocaleString('en-US')} streams through ` +
      `${targets.length} target(s): p50 ${l.p50} ms, p90 ${l.p90} ms, p99 ${l.p99} ms, max ${l.max} ms`,
  );
  const up = report.upstream;
  if (typeof up.server.streams === 'number')
    log(`server streams while measuring: ${up.server.streams} (key checks via the targets)`);
  if (o.out) {
    await mkdir(path.dirname(path.resolve(o.out)), { recursive: true });
    await writeFile(o.out, `${JSON.stringify(report, null, 2)}\n`);
    log(`wrote ${o.out}`);
  }
  return report;
}

// ---------------------------------------------------------------------- CLI

function list(value) {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function positive(name, value, { min = 1 } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min)
    throw new UsageError(`--${name} must be an integer of at least ${min}, not ${value}`);
  return n;
}

export function parseDrive(args, env = process.env) {
  const { values } = parseArgs({
    args,
    options: {
      server: { type: 'string' },
      targets: { type: 'string' },
      generators: { type: 'string' },
      email: { type: 'string', default: env.FLAGSHIP_ADMIN_EMAIL },
      password: { type: 'string', default: env.FLAGSHIP_ADMIN_PASSWORD },
      'metrics-token': { type: 'string', default: env.FLAGSHIP_METRICS_TOKEN },
      streams: { type: 'string', default: '10000' },
      changes: { type: 'string', default: '20' },
      flags: { type: 'string', default: '50' },
      project: { type: 'string', default: 'default' },
      environment: { type: 'string', default: 'production' },
      workers: { type: 'string' },
      concurrency: { type: 'string', default: '100' },
      pause: { type: 'string', default: '300' },
      'connect-timeout': { type: 'string', default: '300' },
      'change-timeout': { type: 'string', default: '60' },
      label: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (!values.server) throw new UsageError('--server is required');
  if (!values.email || !values.password)
    throw new UsageError(
      '--email and --password (or FLAGSHIP_ADMIN_EMAIL and FLAGSHIP_ADMIN_PASSWORD) are required',
    );
  return {
    server: values.server,
    targets: list(values.targets ?? values.server),
    generators: list(values.generators),
    email: values.email,
    password: values.password,
    metricsToken: values['metrics-token'],
    streams: positive('streams', values.streams),
    changes: positive('changes', values.changes),
    flags: positive('flags', values.flags),
    project: values.project,
    environment: values.environment,
    workers: values.workers === undefined ? undefined : positive('workers', values.workers),
    concurrency: positive('concurrency', values.concurrency),
    pauseMs: positive('pause', values.pause, { min: 0 }),
    connectTimeoutMs: positive('connect-timeout', values['connect-timeout']) * 1000,
    changeTimeoutMs: positive('change-timeout', values['change-timeout']) * 1000,
    label: values.label || undefined,
    out: values.out,
  };
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === 'generator') {
    const { values } = parseArgs({
      args,
      options: {
        port: { type: 'string', default: '9100' },
        host: { type: 'string', default: '0.0.0.0' },
      },
    });
    const g = await generator({
      host: values.host,
      port: positive('port', values.port, { min: 0 }),
    });
    // One JSON line, so whoever started the generator can read its port.
    process.stdout.write(`${JSON.stringify({ generator: g.url, port: g.port })}\n`);
    const stop = () => void g.close().then(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    return;
  }
  if (command === 'drive') {
    const report = await drive(parseDrive(args));
    process.exit(report.ok ? 0 : 1);
  }
  throw new UsageError(
    'usage: client.mjs generator [--port N] | drive --server URL --targets URLS --generators URLS',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    const usage = err instanceof UsageError || String(err.code).startsWith('ERR_PARSE_ARGS');
    process.stderr.write(`${usage ? '' : 'scale: '}${err.message}\n`);
    process.exit(usage ? 2 : 1);
  });
}
