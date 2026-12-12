// One worker thread of the load generator: holds its share of SDK streams
// (GET /sdk/v1/stream with a server key) the way an SDK does, reconnecting
// with Last-Event-ID, and timestamps every event by the version it carries.
// It reads only each event's `id:` and `event:` lines; the bodies are skipped,
// so the generator spends its CPU on sockets rather than on JSON.
// Started by client.mjs; not meant to be run on its own.
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers';
import { parentPort, workerData } from 'node:worker_threads';

const { targets, key, count, offset, concurrency } = workerData;
const now = () => performance.timeOrigin + performance.now();

const stats = { open: 0, ready: 0, failures: 0, reconnects: 0, gaps: 0, maxVersion: 0 };
/** version -> arrival times (ms since the epoch) of every stream that reached it */
const arrivals = new Map();
/** version -> how many streams reached it; kept apart so status never copies arrays */
const counts = new Map();
let stopped = false;

function record(version) {
  const list = arrivals.get(version);
  const at = now();
  if (list === undefined) arrivals.set(version, [at]);
  else list.push(at);
  counts.set(version, (counts.get(version) ?? 0) + 1);
  if (version > stats.maxVersion) stats.maxVersion = version;
}

/** Parses one event block's id and event lines; anything else (data, comments) is skipped. */
function parseBlock(block) {
  let id;
  let event;
  let start = 0;
  while (start < block.length) {
    let end = block.indexOf('\n', start);
    if (end < 0) end = block.length;
    if (block.startsWith('id: ', start)) id = Number(block.slice(start + 4, end));
    else if (block.startsWith('event: ', start)) event = block.slice(start + 7, end);
    else if (block.startsWith('data:', start) && id !== undefined && event !== undefined) break;
    start = end + 1;
  }
  return { id, event };
}

class Stream {
  constructor(target) {
    this.url = `${target}/sdk/v1/stream`;
    this.lastId = undefined;
    this.ready = false;
    this.backoff = 250;
  }

  /** Resolves once the stream got its first answer (connected or refused). */
  connect() {
    return new Promise((resolve) => {
      const headers = { authorization: `Bearer ${key}`, accept: 'text/event-stream' };
      if (this.lastId !== undefined) headers['last-event-id'] = String(this.lastId);
      let connected = false;
      const req = http.get(this.url, { agent: false, headers }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          this.retry();
          resolve();
          return;
        }
        connected = true;
        this.backoff = 250;
        stats.open++;
        resolve();
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            this.onBlock(block);
          }
        });
        res.on('close', () => {
          stats.open--;
          if (stopped) return;
          stats.reconnects++;
          this.retry();
        });
      });
      req.on('error', () => {
        if (connected) return; // the response's close handler reconnects
        this.retry();
        resolve();
      });
    });
  }

  onBlock(block) {
    const { id, event } = parseBlock(block);
    if (id === undefined || Number.isNaN(id)) return;
    if (event === 'put') {
      if (!this.ready) {
        this.ready = true;
        stats.ready++;
      }
    } else if (event === 'patch') {
      if (this.lastId !== undefined && id !== this.lastId + 1) stats.gaps++;
    } else return;
    this.lastId = id;
    record(id);
  }

  retry() {
    if (stopped) return;
    stats.failures++;
    // Jittered exponential backoff, as the SDKs do, so a refused burst doesn't come back as one.
    const delay = this.backoff / 2 + Math.random() * (this.backoff / 2);
    this.backoff = Math.min(this.backoff * 2, 5000);
    setTimeout(() => void this.connect(), delay).unref();
  }
}

const streams = Array.from(
  { length: count },
  (_, i) => new Stream(targets[(offset + i) % targets.length]),
);
let elu = performance.eventLoopUtilization();

parentPort.on('message', (m) => {
  if (m.type === 'mark') {
    elu = performance.eventLoopUtilization();
    parentPort.postMessage({ id: m.id });
  } else if (m.type === 'status') {
    // Event loop utilisation since the last mark: near 1 means this thread,
    // not the system under test, set the pace.
    const busy = performance.eventLoopUtilization(elu).utilization;
    parentPort.postMessage({
      id: m.id,
      status: { ...stats, utilization: busy, counts: Object.fromEntries(counts) },
    });
  } else if (m.type === 'collect') {
    // Hands over the arrivals for one version and forgets that version and every older one.
    const at = Float64Array.from(arrivals.get(m.version) ?? []);
    for (const v of [...arrivals.keys()]) {
      if (v <= m.version) {
        arrivals.delete(v);
        counts.delete(v);
      }
    }
    parentPort.postMessage({ id: m.id, at }, [at.buffer]);
  } else if (m.type === 'stop') {
    stopped = true;
    process.exit(0);
  }
});

// Open in waves so a listen backlog (128 on macOS) isn't overrun; refused
// connections back off and retry, so this only paces the first attempt.
for (let i = 0; i < streams.length && !stopped; i += concurrency) {
  await Promise.all(streams.slice(i, i + concurrency).map((s) => s.connect()));
}
