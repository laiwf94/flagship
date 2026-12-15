import { describe, expect, it } from 'vitest';
import {
  Counter,
  EVALUATE_ROUTE,
  Gauge,
  Histogram,
  INGEST_ROUTE,
  LATENCY_BUCKETS,
  LATENCY_OBJECTIVES,
  Registry,
  createMetrics,
  observeRequest,
  type FinishedRequest,
} from './metrics.js';

describe('metrics', () => {
  it('renders counters with escaped labels', () => {
    const c = new Counter('requests_total', 'Requests.\nSecond line \\', ['route']);
    c.inc({ route: '/a"b\\c\nd' });
    c.inc({ route: '/a"b\\c\nd' }, 2);
    c.inc();
    expect(c.get({ route: '/a"b\\c\nd' })).toBe(3);
    expect(c.render()).toBe(
      '# HELP requests_total Requests.\\nSecond line \\\\\n' +
        '# TYPE requests_total counter\n' +
        'requests_total{route="/a\\"b\\\\c\\nd"} 3\n' +
        'requests_total{route=""} 1\n',
    );
    expect(() => {
      c.inc({}, -1);
    }).toThrow(RangeError);
  });

  it('renders gauges, including lazily collected ones', () => {
    const g = new Gauge('open', 'Open things.');
    let n = 1;
    g.collect(() => {
      g.set(n);
    });
    expect(g.render()).toContain('open 1\n');
    n = 5;
    expect(g.render()).toContain('open 5\n');
    const special = new Gauge('special', 'x');
    special.set(Infinity);
    expect(special.render()).toContain('special +Inf');
    special.set(-Infinity);
    expect(special.render()).toContain('special -Inf');
    special.set(Number.NaN);
    expect(special.render()).toContain('special NaN');
  });

  it('renders cumulative histogram buckets with sum and count', () => {
    const h = new Histogram('latency_seconds', 'Latency.', [0.1, 1], ['route']);
    h.observe(0.05, { route: 'a' });
    h.observe(0.5, { route: 'a' });
    h.observe(5, { route: 'a' });
    expect(h.render()).toBe(
      '# HELP latency_seconds Latency.\n# TYPE latency_seconds histogram\n' +
        'latency_seconds_bucket{route="a",le="0.1"} 1\n' +
        'latency_seconds_bucket{route="a",le="1"} 2\n' +
        'latency_seconds_bucket{route="a",le="+Inf"} 3\n' +
        'latency_seconds_sum{route="a"} 5.55\n' +
        'latency_seconds_count{route="a"} 3\n',
    );
    expect(() => new Histogram('bad', 'x', [1, 1])).toThrow(RangeError);
  });

  it('collects everything in a registry', () => {
    const r = new Registry();
    r.register(new Counter('a_total', 'A.')).inc();
    r.register(new Gauge('b', 'B.')).set(2);
    expect(r.render()).toContain('a_total 1\n');
    expect(r.render()).toContain('b 2\n');
    expect(createMetrics().registry.render()).toContain(
      '# TYPE flagship_http_requests_total counter',
    );
  });

  describe('latency buckets', () => {
    const paths = Object.keys(LATENCY_BUCKETS) as (keyof typeof LATENCY_BUCKETS)[];

    it.each(paths)('%s: positive, strictly increasing and few enough to keep series cheap', (p) => {
      const b = LATENCY_BUCKETS[p];
      expect(b.length).toBeGreaterThanOrEqual(8);
      // Each label set costs one series per bucket plus three.
      expect(b.length).toBeLessThanOrEqual(12);
      expect(b[0]).toBeGreaterThan(0);
      for (let i = 1; i < b.length; i++) expect(b[i]).toBeGreaterThan(b[i - 1] ?? Infinity);
      // No step wider than 2.5x, so a quantile read from them is within one step of the truth.
      for (let i = 1; i < b.length; i++) {
        expect((b[i] ?? 0) / (b[i - 1] ?? 1)).toBeLessThanOrEqual(2.5 + 1e-9);
      }
      // Bounds print as plain decimals, with no float noise or exponent.
      for (const x of b) expect(String(x)).toMatch(/^\d+(\.\d{1,5})?$/);
    });

    it.each(paths)('%s: a bound at the objective, with room below and above it', (p) => {
      const b = LATENCY_BUCKETS[p];
      const { seconds, share } = LATENCY_OBJECTIVES[p];
      expect(b).toContain(seconds);
      expect(share).toBeGreaterThan(0.5);
      expect(share).toBeLessThan(1);
      // At least a factor of 20 resolved below the objective and 4 above it.
      expect(b[0]).toBeLessThanOrEqual(seconds / 20);
      expect(b[b.length - 1]).toBeGreaterThanOrEqual(seconds * 4);
      expect(b.filter((x) => x < seconds).length).toBeGreaterThanOrEqual(4);
    });

    it('resolves the latencies measured in docs/DESIGN.md', () => {
      // 200 flags evaluated in 77 µs (Go, similar in Node): the first evaluate bucket is above
      // a typical answer, so the histogram can tell typical from slow.
      expect(LATENCY_BUCKETS.evaluate[0]).toBeGreaterThanOrEqual(0.0001);
      expect(LATENCY_BUCKETS.evaluate).toContain(0.001);
      // Fan-out to 50,000 streams through relays took up to 480 ms end to end, inside the range.
      expect(LATENCY_BUCKETS.fanOut[LATENCY_BUCKETS.fanOut.length - 1]).toBeGreaterThan(0.48);
      // Audit search p99 is under 10 ms: the admin histogram separates 2.5, 5 and 10 ms.
      expect(LATENCY_BUCKETS.admin.slice(0, 3)).toEqual([0.0025, 0.005, 0.01]);
    });

    it('renders every bound of every latency histogram on /metrics', () => {
      const m = createMetrics();
      const by = {
        admin: [
          'flagship_admin_request_duration_seconds',
          m.adminDuration,
          { method: 'GET', route: '/api/x' },
        ],
        evaluate: ['flagship_evaluate_duration_seconds', m.evaluateDuration, { answer: 'full' }],
        fanOut: ['flagship_sse_fanout_duration_seconds', m.fanOutDuration, { result: 'changes' }],
        ingest: ['flagship_ingest_duration_seconds', m.ingestDuration, { result: 'accepted' }],
        flush: [
          'flagship_ingest_flush_duration_seconds',
          m.flushDuration,
          { queue: 'exposures', result: 'ok' },
        ],
      } as const;
      for (const p of paths) {
        const [name, h, labels] = by[p];
        expect(h.name).toBe(name);
        expect(h.buckets).toEqual(LATENCY_BUCKETS[p]);
        h.observe(LATENCY_OBJECTIVES[p].seconds, labels);
      }
      const text = m.registry.render();
      for (const p of paths) {
        const [name] = by[p];
        expect(text).toContain(`# TYPE ${name} histogram\n`);
        const les = [...text.matchAll(new RegExp(`^${name}_bucket\\{.*le="([^"]+)"\\}`, 'gm'))].map(
          (x) => x[1],
        );
        expect(les).toEqual([...LATENCY_BUCKETS[p].map(String), '+Inf']);
        // The objective's own bucket holds the observation made exactly at it.
        expect(text).toMatch(
          new RegExp(`^${name}_bucket\\{.*le="${LATENCY_OBJECTIVES[p].seconds}"\\} 1$`, 'm'),
        );
      }
    });
  });

  describe('observeRequest', () => {
    const req = (r: Partial<FinishedRequest>): FinishedRequest => ({
      method: 'GET',
      route: '/api/projects/:project',
      status: 200,
      seconds: 0.003,
      stream: false,
      delta: false,
      ...r,
    });
    const count = (h: Histogram, labels: string) =>
      Number(new RegExp(`_count\\{${labels}\\} (\\d+)`).exec(h.render())?.[1] ?? 0);

    it('puts each request in the histogram of its path', () => {
      const m = createMetrics();
      observeRequest(m, req({}));
      observeRequest(m, req({ method: 'PUT', status: 409 }));
      observeRequest(m, req({ method: 'POST', route: EVALUATE_ROUTE }));
      observeRequest(m, req({ method: 'POST', route: EVALUATE_ROUTE, delta: true }));
      observeRequest(m, req({ method: 'POST', route: EVALUATE_ROUTE, status: 401, delta: true }));
      observeRequest(m, req({ method: 'POST', route: INGEST_ROUTE, status: 202 }));
      observeRequest(m, req({ method: 'POST', route: INGEST_ROUTE, status: 429 }));
      observeRequest(m, req({ method: 'POST', route: INGEST_ROUTE, status: 400 }));
      expect(count(m.adminDuration, 'method="GET",route="/api/projects/:project"')).toBe(1);
      expect(count(m.adminDuration, 'method="PUT",route="/api/projects/:project"')).toBe(1);
      expect(count(m.evaluateDuration, 'answer="full"')).toBe(1);
      expect(count(m.evaluateDuration, 'answer="delta"')).toBe(1);
      expect(count(m.evaluateDuration, 'answer="error"')).toBe(1);
      expect(count(m.ingestDuration, 'result="accepted"')).toBe(1);
      expect(count(m.ingestDuration, 'result="refused"')).toBe(1);
      expect(count(m.ingestDuration, 'result="error"')).toBe(1);
      expect(count(m.httpDuration, `route="${EVALUATE_ROUTE}"`)).toBe(3);
      expect(
        m.httpRequests.get({ method: 'PUT', route: '/api/projects/:project', status: '409' }),
      ).toBe(1);
    });

    it('counts streams and unmatched requests but keeps them out of the latency histograms', () => {
      const m = createMetrics();
      observeRequest(m, req({ route: '/sdk/v1/stream', stream: true, seconds: 600 }));
      observeRequest(
        m,
        req({ route: '/api/projects/:project/stream', stream: true, seconds: 600 }),
      );
      observeRequest(m, req({ route: undefined, status: 404 }));
      observeRequest(m, req({ route: '/healthz' }));
      expect(m.httpRequests.get({ method: 'GET', route: '/sdk/v1/stream', status: '200' })).toBe(1);
      expect(m.httpRequests.get({ method: 'GET', route: 'unmatched', status: '404' })).toBe(1);
      expect(m.adminDuration.render()).not.toContain('_count');
      expect(m.evaluateDuration.render()).not.toContain('_count');
      expect(m.ingestDuration.render()).not.toContain('_count');
      expect(m.httpDuration.render()).not.toContain('/stream"');
      expect(count(m.httpDuration, 'route="unmatched"')).toBe(1);
    });
  });
});
