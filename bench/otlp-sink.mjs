// A stand-in OpenTelemetry collector for benchmarks: accepts OTLP/HTTP JSON
// trace exports on /v1/traces and keeps what a benchmark needs to check that
// tracing really happened. It runs on its own thread, so decoding the exports
// never shares an event loop with the code taking the measurements.
import { Worker } from 'node:worker_threads';

const source = `
const http = require('node:http');
const { parentPort } = require('node:worker_threads');
let requests = 0;
let spans = 0;
let lastAt = 0;
// trace id -> [[span name, attributes], ...]; attributes as plain values.
const traces = new Map();
const plain = (v) =>
  v.stringValue ?? (v.intValue !== undefined ? Number(v.intValue) : (v.doubleValue ?? v.boolValue));
const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/traces') {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400).end();
      return;
    }
    requests++;
    lastAt = Date.now();
    for (const rs of body.resourceSpans ?? [])
      for (const ss of rs.scopeSpans ?? [])
        for (const s of ss.spans ?? []) {
          spans++;
          const attributes = {};
          for (const a of s.attributes ?? []) attributes[a.key] = plain(a.value);
          const list = traces.get(s.traceId) ?? [];
          list.push([s.name, attributes]);
          traces.set(s.traceId, list);
        }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ port: server.address().port }));
parentPort.on('message', ({ id, op, arg }) => {
  if (op === 'stats') parentPort.postMessage({ id, value: { requests, spans, lastAt } });
  else if (op === 'trace') parentPort.postMessage({ id, value: traces.get(arg) ?? [] });
  else if (op === 'close') server.close(() => parentPort.postMessage({ id, value: null }));
});
`;

/**
 * Starts the collector. `url` is its base URL for FLAGSHIP_OTLP_ENDPOINT;
 * `trace(id)` maps each span name in that trace to its spans' attributes.
 */
export async function startOtlpSink() {
  const worker = new Worker(source, { eval: true });
  const pending = new Map();
  let next = 0;
  const { port } = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  worker.on('message', (m) => {
    pending.get(m.id)?.(m.value);
    pending.delete(m.id);
  });
  const call = (op, arg) =>
    new Promise((resolve) => {
      const id = next++;
      pending.set(id, resolve);
      worker.postMessage({ id, op, arg });
    });
  return {
    url: `http://127.0.0.1:${port}`,
    /** Export requests and spans received so far. */
    stats: () => call('stats'),
    async trace(traceId) {
      const byName = new Map();
      for (const [name, attributes] of await call('trace', traceId)) {
        const list = byName.get(name) ?? [];
        list.push(attributes);
        byName.set(name, list);
      }
      return byName;
    },
    /** Resolves once no export has arrived for `quietMs`. */
    async settle(quietMs = 500) {
      for (;;) {
        const { lastAt } = await call('stats');
        const wait = lastAt + quietMs - Date.now();
        if (wait <= 0) return;
        await new Promise((r) => setTimeout(r, wait));
      }
    },
    async close() {
      await call('close');
      await worker.terminate();
    },
  };
}
