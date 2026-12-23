// A stand-in OpenTelemetry collector for the demo: accepts OTLP/HTTP JSON
// trace exports on /v1/traces and appends each span to a file as one line of
// JSON, so a shell script can find a trace with grep. Each line holds the
// trace and span ids, the parent span id, name, kind, start and end in
// milliseconds, the exporting instance (`service.instance.id`) and the
// span's attributes as plain values. Listens on all addresses, because the
// servers in Docker reach it through host.docker.internal.
//
//   node examples/otlp-collector.mjs spans.jsonl   # OTLP_PORT, default 4318
import { Buffer } from 'node:buffer';
import { appendFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';

const file = process.argv[2];
if (file === undefined) {
  console.error('usage: node examples/otlp-collector.mjs <spans.jsonl>');
  process.exit(2);
}
const port = Number(process.env.OTLP_PORT ?? 4318);
writeFileSync(file, '');

const KINDS = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'];
const plain = (v) =>
  v.stringValue ??
  (v.intValue !== undefined ? Number(v.intValue) : (v.doubleValue ?? v.boolValue ?? null));
const attributes = (list) =>
  Object.fromEntries((list ?? []).map((a) => [a.key, plain(a.value ?? {})]));
const ms = (nanos) => Number(BigInt(nanos ?? 0) / 1000n) / 1000;

let spans = 0;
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
    const lines = [];
    for (const rs of body.resourceSpans ?? []) {
      const instance = attributes(rs.resource?.attributes)['service.instance.id'] ?? null;
      for (const ss of rs.scopeSpans ?? [])
        for (const s of ss.spans ?? []) {
          lines.push(
            JSON.stringify({
              traceId: s.traceId,
              spanId: s.spanId,
              parentSpanId: s.parentSpanId || null,
              name: s.name,
              kind: KINDS[s.kind] ?? 'unspecified',
              startMs: ms(s.startTimeUnixNano),
              endMs: ms(s.endTimeUnixNano),
              instance,
              attributes: attributes(s.attributes),
            }),
          );
        }
    }
    if (lines.length > 0) appendFileSync(file, `${lines.join('\n')}\n`);
    spans += lines.length;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
server.listen(port, '0.0.0.0', () => console.log(`[collector] listening on :${port}`));
const stop = () => {
  console.log(`[collector] ${spans} spans received`);
  server.close(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
