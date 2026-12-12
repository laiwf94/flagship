import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../server/test/app.js';
import { PASSWORD } from '../../server/test/session.js';
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { startRelay, type Relay } from './relay.js';

/**
 * bench/scale/client.mjs, the load generator behind the 10k and 50k stream
 * runs, against the real server and two real relays: the numbers it reports
 * are only worth publishing if it counts every stream, every change and
 * every upstream connection right.
 */

const CLIENT = fileURLToPath(new URL('../../../bench/scale/client.mjs', import.meta.url));
const EMAIL = 'scale@example.com';

let t: TestApp;
let serverUrl: string;
let dir: string;
const relays: Relay[] = [];
const generators: { url: string; child: ChildProcess }[] = [];

async function startGenerator() {
  const child = spawn(
    process.execPath,
    [CLIENT, 'generator', '--port', '0', '--host', '127.0.0.1'],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const [line] = (await once(createInterface({ input: child.stdout }), 'line')) as [string];
  const { generator } = JSON.parse(line) as { generator: string };
  generators.push({ url: generator, child });
  return generator;
}

async function run(args: string[]) {
  const child = spawn(process.execPath, [CLIENT, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FLAGSHIP_ADMIN_EMAIL: EMAIL, FLAGSHIP_ADMIN_PASSWORD: PASSWORD },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const [code] = (await once(child, 'exit')) as [number];
  return { code, stdout, stderr };
}

interface Report {
  schema: number;
  config: { streams: number; targets: number; generators: number; changes: number };
  connect: { ms: number };
  upstream: {
    server: { kind: string; streams: number };
    targets: { url: string; kind: string; streams: number; upstreamConnected?: number }[];
  };
  latencyMs: { count: number; min: number; p50: number; p99: number; max: number };
  rounds: { version: number; flag: string; p50: number; max: number }[];
  generators: { open: number; failures: number; reconnects: number; gaps: number }[];
  generatorMaxUtilization: number;
  ok: boolean;
  commit: string | null;
}

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: EMAIL, password: PASSWORD },
    maxStreams: 5000,
    maxStreamsPerKey: 5000,
  });
  await t.app.server.listen({ port: 0, host: '127.0.0.1' });
  serverUrl = `http://127.0.0.1:${(t.app.server.server.address() as AddressInfo).port}`;
  for (let i = 0; i < 2; i++) {
    relays.push(
      await startRelay(
        {
          ...loadConfig({
            FLAGSHIP_UPSTREAM_URL: serverUrl,
            FLAGSHIP_PORT: '0',
            FLAGSHIP_HOST: '127.0.0.1',
          }),
          reconnectMs: { initial: 50, max: 200 },
        },
        { logger: createLogger('silent') },
      ),
    );
  }
  await startGenerator();
  await startGenerator();
  dir = await mkdtemp(path.join(os.tmpdir(), 'flagship-scale-'));
});

afterAll(async () => {
  for (const g of generators) g.child.kill('SIGTERM');
  for (const r of relays) await r.close();
  await t.close();
  await rm(dir, { recursive: true, force: true });
});

const relayUrl = (r: Relay) => r.url;

describe('bench/scale/client.mjs', () => {
  it('measures every change reaching every stream through two relays, which hold one upstream stream each', async () => {
    const out = path.join(dir, 'relays.json');
    const { code, stdout, stderr } = await run([
      'drive',
      `--server=${serverUrl}`,
      `--targets=${relays.map(relayUrl).join(',')}`,
      `--generators=${generators.map((g) => g.url).join(',')}`,
      '--streams=400',
      '--changes=6',
      '--flags=4',
      '--workers=2',
      '--pause=20',
      '--label=test',
      `--out=${out}`,
    ]);
    expect(code, stderr + stdout).toBe(0);
    const report = JSON.parse(await readFile(out, 'utf8')) as Report;

    expect(report.schema).toBe(1);
    expect(report.ok).toBe(true);
    expect(report.config).toMatchObject({ streams: 400, targets: 2, generators: 2, changes: 6 });
    expect(report.commit).toMatch(/^[0-9a-f]{40}$/);
    // 400 SDK streams through the relays cost the server one stream per relay.
    expect(report.upstream.server).toMatchObject({ kind: 'server', streams: 2 });
    expect(report.upstream.targets).toEqual(
      relays.map((r) => ({ url: relayUrl(r), kind: 'relay', streams: 200, upstreamConnected: 1 })),
    );
    // Every stream timed every change, one version after another.
    expect(report.latencyMs.count).toBe(400 * 6);
    expect(report.latencyMs.min).toBeGreaterThan(0);
    expect(report.latencyMs.p50).toBeLessThanOrEqual(report.latencyMs.p99);
    expect(report.latencyMs.p99).toBeLessThanOrEqual(report.latencyMs.max);
    expect(report.rounds).toHaveLength(6);
    const first = report.rounds[0]!.version;
    expect(report.rounds.map((r) => r.version)).toEqual([0, 1, 2, 3, 4, 5].map((i) => first + i));
    expect(report.rounds.map((r) => r.flag)).toEqual([
      'scale-0',
      'scale-1',
      'scale-2',
      'scale-3',
      'scale-0',
      'scale-1',
    ]);
    expect(report.generators).toHaveLength(2);
    for (const g of report.generators)
      expect(g).toMatchObject({ open: 200, failures: 0, reconnects: 0, gaps: 0 });
    expect(report.generatorMaxUtilization).toBeGreaterThan(0);
    expect(report.generatorMaxUtilization).toBeLessThanOrEqual(1);
    expect(stdout).toContain('400 streams ready');
    expect(stdout).toMatch(/6 changes to 400 streams through 2 target\(s\): p50 [\d.]+ ms/);

    // The flags really changed: scale-0 and scale-1 were switched on and off again.
    const flags = await fetch(`${serverUrl}/sdk/v1/ruleset`, {
      headers: { authorization: `Bearer ${await serverKey()}` },
    }).then((r) => r.json() as Promise<{ version: number; flags: Record<string, Flag> }>);
    expect(flags.version).toBe(first + 5);
    expect(flags.flags['scale-0']!.enabled).toBe(false);
    expect(flags.flags['scale-2']!.enabled).toBe(true);
    // The driver revokes the key it made once it is done.
    const keys = await adminKeys();
    expect(keys.filter((k) => k.name.startsWith('scale ') && !k.revoked)).toEqual([]);
  });

  it('runs straight against the server, reusing the flags of an earlier run', async () => {
    const out = path.join(dir, 'server.json');
    const { code, stdout, stderr } = await run([
      'drive',
      `--server=${serverUrl}`,
      `--generators=${generators[0]!.url}`,
      '--streams=150',
      '--changes=3',
      '--flags=4',
      '--pause=0',
      `--out=${out}`,
    ]);
    expect(code, stderr + stdout).toBe(0);
    const report = JSON.parse(await readFile(out, 'utf8')) as Report;
    expect(report.upstream.server).toMatchObject({ kind: 'server', streams: 150 });
    expect(report.upstream.targets).toEqual([{ url: serverUrl, kind: 'server', streams: 150 }]);
    expect(report.latencyMs.count).toBe(450);
    expect(report.generators[0]).toMatchObject({ open: 150, gaps: 0 });
  });

  it('fails with the count of streams that never got ready', async () => {
    // Ready, but refuses every stream: the driver gives up after its connect timeout.
    const refusing = http.createServer((req, res) => {
      res.writeHead(req.url === '/readyz' ? 200 : 503).end();
    });
    await new Promise<void>((r) => refusing.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(refusing.address() as AddressInfo).port}`;
    try {
      const { code, stderr } = await run([
        'drive',
        `--server=${serverUrl}`,
        `--targets=${url}`,
        `--generators=${generators[1]!.url}`,
        '--streams=20',
        '--connect-timeout=2',
      ]);
      expect(code).toBe(1);
      expect(stderr).toMatch(/^scale: only 0 of 20 streams were ready after 2 s \(\d+ failed/);
      // The generator was stopped, so the next drive can start it again.
      const status = await fetch(`${generators[1]!.url}/status`);
      expect(status.status).toBe(409);
    } finally {
      refusing.close();
    }
  });

  it('refuses bad arguments with exit code 2', async () => {
    for (const [args, message] of [
      [['drive'], '--server is required'],
      [['drive', '--server=http://x', '--streams=0'], '--streams must be an integer of at least 1'],
      [['drive', '--server=http://x', '--nope'], "Unknown option '--nope'"],
      [['drive', '--server=http://x', '--generators=dns:x'], 'dns:x: expected dns:NAME:PORT'],
      [['dance'], 'usage: client.mjs generator'],
    ] as const) {
      const { code, stderr } = await run([...args]);
      expect(code, args.join(' ')).toBe(2);
      expect(stderr).toContain(message);
    }
  });

  it('expands dns: entries to every address', async () => {
    const { stdout, code } = await run([
      'drive',
      `--server=${serverUrl}`,
      '--generators=dns:localhost:1',
      '--targets=dns:localhost:2',
      '--streams=1',
      '--connect-timeout=1',
    ]);
    // Nothing listens there, so the run fails, but only after naming what it resolved.
    expect(code).toBe(1);
    expect(stdout).toMatch(/1 target\(s\)|2 target\(s\)/);
  });

  it('answers its control API with clear errors', async () => {
    const g = generators[0]!.url;
    expect((await fetch(`${g}/healthz`)).status).toBe(200);
    expect((await fetch(`${g}/status`)).status).toBe(409);
    expect((await fetch(`${g}/nowhere`, { method: 'POST' })).status).toBe(409);
    const bad = await fetch(`${g}/start`, { method: 'POST', body: '{"targets":[],"key":"k"}' });
    expect(bad.status).toBe(400);
    const zero = await fetch(`${g}/start`, {
      method: 'POST',
      body: JSON.stringify({ targets: [serverUrl], key: 'k', streams: 0 }),
    });
    expect(zero.status).toBe(400);
    // A key the server refuses: the streams keep retrying, so started twice is a conflict.
    const body = JSON.stringify({ targets: [serverUrl], key: 'fss_nope', streams: 2, workers: 1 });
    expect((await fetch(`${g}/start`, { method: 'POST', body })).status).toBe(202);
    expect((await fetch(`${g}/start`, { method: 'POST', body })).status).toBe(409);
    expect((await fetch(`${g}/arrivals`)).status).toBe(400);
    expect((await fetch(`${g}/nowhere`)).status).toBe(404);
    const deadline = Date.now() + 5000;
    let status: { ready: number; failures: number; open: number };
    do {
      status = (await (await fetch(`${g}/status`)).json()) as typeof status;
    } while (status.failures < 2 && Date.now() < deadline);
    expect(status).toMatchObject({ ready: 0, open: 0 });
    expect(status.failures).toBeGreaterThanOrEqual(2);
    expect((await fetch(`${g}/stop`, { method: 'POST' })).status).toBe(200);
  });
});

interface Flag {
  enabled: boolean;
}

let cookie: { cookie: string; csrf: string } | undefined;
async function session() {
  if (cookie) return cookie;
  const res = await fetch(`${serverUrl}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const { csrfToken } = (await res.json()) as { csrfToken: string };
  cookie = { cookie: res.headers.get('set-cookie')!.split(';')[0]!, csrf: csrfToken };
  return cookie;
}

async function serverKey() {
  const s = await session();
  const res = await fetch(`${serverUrl}/api/projects/default/environments/production/api-keys`, {
    method: 'POST',
    headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'server', name: 'check' }),
  });
  return ((await res.json()) as { secret: string }).secret;
}

async function adminKeys() {
  const s = await session();
  const res = await fetch(`${serverUrl}/api/projects/default/environments/production/api-keys`, {
    headers: { cookie: s.cookie },
  });
  return ((await res.json()) as { keys: { name: string; revoked: boolean }[] }).keys;
}
