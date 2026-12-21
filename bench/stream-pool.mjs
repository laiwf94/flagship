// A pool of SDK streams for the fan-out benchmark, in a process of its own:
// each process has its own open-file limit, so two pools of 10,000 streams
// fit where one process could hold only one. The parent gets every patch's
// arrival time, stamped in the worker thread that read it.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

// Each worker holds a share of the streams and reports when each patch arrives,
// timestamped with performance.timeOrigin + now(), which every thread and
// process on the machine shares.
const workerSource = `
const http = require('node:http');
const { parentPort, workerData } = require('node:worker_threads');
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
let ready = 0;
// macOS caps the listen backlog at 128, so connect in small batches and retry resets.
const open = async () => {
  for (let attempt = 0; ; attempt++) {
    try { return await openOnce(); } catch (e) { if (attempt > 20) throw e; await new Promise((r) => setTimeout(r, 50 * (attempt + 1))); }
  }
};
const openOnce = () => new Promise((resolve, reject) => {
  const req = http.get(workerData.url, { agent, headers: { authorization: 'Bearer ' + workerData.key } }, (res) => {
    if (res.statusCode !== 200) { reject(new Error('status ' + res.statusCode)); return; }
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      const at = performance.timeOrigin + performance.now();
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n\\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.includes('event: put')) { ready++; if (ready === workerData.count) parentPort.postMessage({ ready: true }); }
        else if (block.includes('event: patch')) {
          const id = Number(/id: (\\d+)/.exec(block)[1]);
          parentPort.postMessage({ id, at });
        }
      }
    });
    resolve();
  });
  req.on('error', reject);
});
(async () => {
  for (let i = 0; i < workerData.count; i += 25) {
    await Promise.all(Array.from({ length: Math.min(25, workerData.count - i) }, open));
  }
})().catch((e) => parentPort.postMessage({ error: String(e) }));
`;

/** Runs in the pool process: starts the worker threads and sends arrivals on in batches. */
function runPool({ url, key, n, workers }) {
  const per = Math.ceil(n / workers);
  let ready = 0;
  let pending = [];
  let timer = null;
  const flush = () => {
    timer = null;
    if (pending.length === 0) return;
    process.send({ arrivals: pending });
    pending = [];
  };
  for (let w = 0; w < workers; w++) {
    const count = Math.min(per, n - w * per);
    if (count <= 0) {
      ready++;
      continue;
    }
    const worker = new Worker(workerSource, { eval: true, workerData: { url, key, count } });
    worker.on('message', (m) => {
      if (m.error) process.send({ error: m.error });
      else if (m.ready) {
        if (++ready === workers) process.send({ ready: true });
      } else {
        pending.push([m.id, m.at]);
        timer ??= setTimeout(flush, 5);
      }
    });
    worker.on('error', (err) => process.send({ error: String(err) }));
  }
  if (ready === workers) process.send({ ready: true });
}

/**
 * Opens n streams from a pool process and resolves once every one has its
 * snapshot. `got(version)` is how many have that patch so far and
 * `at(version)` when each got it.
 */
export async function openStreams({ url, key, n, workers = 4 }) {
  const child = fork(fileURLToPath(import.meta.url), ['--pool'], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const arrivals = new Map();
  let failure;
  let ready = false;
  child.on('message', (m) => {
    if (m.error) failure = new Error(m.error);
    else if (m.ready) ready = true;
    else
      for (const [id, at] of m.arrivals) {
        const list = arrivals.get(id) ?? [];
        list.push(at);
        arrivals.set(id, list);
      }
  });
  child.on('exit', (code) => {
    if (!ready || code !== 0) failure ??= new Error(`stream pool exited with ${code}`);
  });
  child.send({ url, key, n, workers });
  const check = () => {
    if (failure) throw failure;
  };
  while (!ready) {
    check();
    await new Promise((r) => setTimeout(r, 50));
  }
  let closed = false;
  return {
    n,
    got: (version) => (check(), arrivals.get(version)?.length ?? 0),
    at: (version) => arrivals.get(version) ?? [],
    async close() {
      if (closed) return;
      closed = true;
      ready = false;
      child.removeAllListeners('exit');
      child.kill('SIGKILL');
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((r) => child.once('exit', r));
      }
    },
  };
}

if (process.argv[2] === '--pool') process.once('message', runPool);
