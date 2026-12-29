/**
 * Prometheus text exposition (format 0.0.4) without a client library: three
 * metric kinds, labels, and nothing else we don't use.
 */

type Labels = Record<string, string>;

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function labelKey(names: readonly string[], labels: Labels): string {
  return names.map((n) => labels[n] ?? '').join('\u0000');
}

function renderLabels(names: readonly string[], values: readonly string[], extra = ''): string {
  const parts = names.map((n, i) => `${n}="${escapeLabel(values[i] ?? '')}"`);
  if (extra !== '') parts.push(extra);
  return parts.length === 0 ? '' : `{${parts.join(',')}}`;
}

function formatNumber(n: number): string {
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return Number.isNaN(n) ? 'NaN' : String(n);
}

interface Metric {
  render(): string;
}

abstract class Base implements Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly type: string,
    readonly labelNames: readonly string[],
  ) {}

  protected header(): string {
    return `# HELP ${this.name} ${this.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}\n# TYPE ${this.name} ${this.type}\n`;
  }

  abstract render(): string;
}

export class Counter extends Base {
  private readonly values = new Map<string, { labels: string[]; value: number }>();

  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, 'counter', labelNames);
  }

  inc(labels: Labels = {}, by = 1): void {
    if (by < 0) throw new RangeError('counters only go up');
    const key = labelKey(this.labelNames, labels);
    const entry = this.values.get(key);
    if (entry === undefined) {
      this.values.set(key, { labels: this.labelNames.map((n) => labels[n] ?? ''), value: by });
    } else {
      entry.value += by;
    }
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(this.labelNames, labels))?.value ?? 0;
  }

  render(): string {
    let out = this.header();
    for (const { labels, value } of this.values.values()) {
      out += `${this.name}${renderLabels(this.labelNames, labels)} ${formatNumber(value)}\n`;
    }
    return out;
  }
}

export class Gauge extends Base {
  private readonly values = new Map<string, { labels: string[]; value: number }>();
  private readonly collectors: (() => void)[] = [];

  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, 'gauge', labelNames);
  }

  set(value: number, labels: Labels = {}): void {
    this.values.set(labelKey(this.labelNames, labels), {
      labels: this.labelNames.map((n) => labels[n] ?? ''),
      value,
    });
  }

  /** Sets the value lazily, right before each scrape. */
  collect(fn: () => void): void {
    this.collectors.push(fn);
  }

  render(): string {
    for (const fn of this.collectors) fn();
    let out = this.header();
    for (const { labels, value } of this.values.values()) {
      out += `${this.name}${renderLabels(this.labelNames, labels)} ${formatNumber(value)}\n`;
    }
    return out;
  }
}

export class Histogram extends Base {
  private readonly series = new Map<
    string,
    { labels: string[]; counts: number[]; sum: number; count: number }
  >();

  constructor(
    name: string,
    help: string,
    readonly buckets: readonly number[],
    labelNames: readonly string[] = [],
  ) {
    super(name, help, 'histogram', labelNames);
    if (buckets.some((b, i) => i > 0 && b <= (buckets[i - 1] ?? -Infinity))) {
      throw new RangeError('histogram buckets must increase');
    }
  }

  observe(value: number, labels: Labels = {}): void {
    const key = labelKey(this.labelNames, labels);
    let s = this.series.get(key);
    if (s === undefined) {
      s = {
        labels: this.labelNames.map((n) => labels[n] ?? ''),
        counts: this.buckets.map(() => 0),
        sum: 0,
        count: 0,
      };
      this.series.set(key, s);
    }
    const index = this.buckets.findIndex((b) => value <= b);
    if (index >= 0) s.counts[index] = (s.counts[index] ?? 0) + 1;
    s.sum += value;
    s.count += 1;
  }

  render(): string {
    let out = this.header();
    for (const s of this.series.values()) {
      let cumulative = 0;
      this.buckets.forEach((b, i) => {
        cumulative += s.counts[i] ?? 0;
        out += `${this.name}_bucket${renderLabels(this.labelNames, s.labels, `le="${formatNumber(b)}"`)} ${cumulative}\n`;
      });
      out += `${this.name}_bucket${renderLabels(this.labelNames, s.labels, 'le="+Inf"')} ${s.count}\n`;
      out += `${this.name}_sum${renderLabels(this.labelNames, s.labels)} ${formatNumber(s.sum)}\n`;
      out += `${this.name}_count${renderLabels(this.labelNames, s.labels)} ${s.count}\n`;
    }
    return out;
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];

  register<M extends Metric>(metric: M): M {
    this.metrics.push(metric);
    return metric;
  }

  render(): string {
    return this.metrics.map((m) => m.render()).join('');
  }
}

/**
 * Bucket upper bounds, in seconds, for the latency histograms. Each list
 * spans from well under the path's typical latency to well past its
 * objective below, and has a bound at the objective itself so an alert can
 * read the share of requests over it straight from one bucket. A test checks
 * all of that, so changing a list cannot quietly break a dashboard.
 */
export const LATENCY_BUCKETS = {
  /** Admin API calls: mostly one transaction, a few milliseconds. */
  admin: [0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  /** /sdk/v1/evaluate: one in-memory evaluation of every flag, tens of microseconds. */
  evaluate: [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25],
  /** One change from notify to its last stream write, which grows with the streams held. */
  fanOut: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  /** /sdk/v1/events: validating a batch and adding it to the in-memory queues. */
  ingest: [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25],
  /** Writing a queue of exposures or experiment events to Postgres. */
  flush: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25],
} as const satisfies Record<string, readonly number[]>;

/**
 * Latency objectives, in seconds, that the alert rules use: the time under
 * which the given share of each path should finish.
 */
export const LATENCY_OBJECTIVES = {
  admin: { seconds: 0.25, share: 0.99 },
  evaluate: { seconds: 0.025, share: 0.99 },
  fanOut: { seconds: 0.5, share: 0.99 },
  ingest: { seconds: 0.025, share: 0.99 },
  flush: { seconds: 5, share: 0.99 },
} as const satisfies Record<keyof typeof LATENCY_BUCKETS, { seconds: number; share: number }>;

/** The metrics the server records. One instance per app, so tests don't share counters. */
export function createMetrics() {
  const registry = new Registry();
  return {
    registry,
    httpRequests: registry.register(
      new Counter('flagship_http_requests_total', 'HTTP requests by route and status.', [
        'method',
        'route',
        'status',
      ]),
    ),
    httpDuration: registry.register(
      new Histogram(
        'flagship_http_request_duration_seconds',
        'HTTP request latency by route, excluding streams.',
        [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
        ['route'],
      ),
    ),
    adminDuration: registry.register(
      new Histogram(
        'flagship_admin_request_duration_seconds',
        'Admin API latency (/api), from the request arriving to the response being sent, by method and route.',
        LATENCY_BUCKETS.admin,
        ['method', 'route'],
      ),
    ),
    evaluateDuration: registry.register(
      new Histogram(
        'flagship_evaluate_duration_seconds',
        '/sdk/v1/evaluate latency by answer: full, delta, or error for a refused request.',
        LATENCY_BUCKETS.evaluate,
        ['answer'],
      ),
    ),
    ingestDuration: registry.register(
      new Histogram(
        'flagship_ingest_duration_seconds',
        '/sdk/v1/events latency by outcome: accepted, refused (a queue was full) or error.',
        LATENCY_BUCKETS.ingest,
        ['result'],
      ),
    ),
    flushDuration: registry.register(
      new Histogram(
        'flagship_ingest_flush_duration_seconds',
        'Time to write a queue of SDK events to Postgres, by queue (exposures or experiments) and outcome (ok or error).',
        LATENCY_BUCKETS.flush,
        ['queue', 'result'],
      ),
    ),
    fanOutDuration: registry.register(
      new Histogram(
        'flagship_sse_fanout_duration_seconds',
        "Time from a change notification to its last write to this instance's streams, by result: changes, snapshot (resent in full) or error.",
        LATENCY_BUCKETS.fanOut,
        ['result'],
      ),
    ),
    streams: registry.register(
      new Gauge('flagship_sse_connections', 'Open Server-Sent Events connections.', ['kind']),
    ),
    streamEvents: registry.register(
      new Counter('flagship_sse_events_total', 'Events written to SSE connections.', ['event']),
    ),
    streamDrops: registry.register(
      new Counter('flagship_sse_dropped_total', 'Streams closed by the server.', ['reason']),
    ),
    exposures: registry.register(
      new Counter('flagship_exposure_counts_total', 'Exposure counts by outcome.', ['result']),
    ),
    exposureQueue: registry.register(
      new Gauge('flagship_exposure_queue_entries', 'Distinct exposure rows waiting to be flushed.'),
    ),
    sdkHeartbeats: registry.register(
      new Counter(
        'flagship_sdk_heartbeats_total',
        'SDK instance heartbeats, by outcome (accepted or refused while the queue is full).',
        ['result'],
      ),
    ),
    sdkInstanceQueue: registry.register(
      new Gauge(
        'flagship_sdk_instance_queue_entries',
        'SDK instances with a heartbeat waiting to be flushed.',
      ),
    ),
    contextCatalog: registry.register(
      new Counter(
        'flagship_context_catalog_attributes_total',
        'Context attributes reported by SDKs, by outcome (accepted, refused while the queue is full, dropped past the bound per environment).',
        ['result'],
      ),
    ),
    contextCatalogQueue: registry.register(
      new Gauge(
        'flagship_context_catalog_queue_entries',
        'Context attributes waiting to be flushed.',
      ),
    ),
    experimentEvents: registry.register(
      new Counter(
        'flagship_experiment_events_total',
        'First exposures and conversions reported by SDKs, by kind and outcome.',
        ['kind', 'result'],
      ),
    ),
    experimentQueue: registry.register(
      new Gauge(
        'flagship_experiment_queue_entries',
        'First exposures and conversions waiting to be flushed.',
      ),
    ),
    experimentRollups: registry.register(
      new Counter(
        'flagship_experiment_rollups_total',
        'Cohort hours of experiment results rolled up, by outcome.',
        ['result'],
      ),
    ),
    oidcSignIns: registry.register(
      new Counter(
        'flagship_oidc_sign_ins_total',
        'Single sign-on callbacks, by outcome: ok or the reason sign-in was refused.',
        ['result'],
      ),
    ),
    schedules: registry.register(
      new Counter('flagship_scheduled_changes_total', 'Scheduled changes processed.', ['result']),
    ),
    rolloutSteps: registry.register(
      new Counter('flagship_rollout_steps_total', 'Due rollout plan steps processed, by outcome.', [
        'result',
      ]),
    ),
    rolloutGuardChecks: registry.register(
      new Counter(
        'flagship_rollout_guard_checks_total',
        'Guarded rollout plans checked after a rollup, by outcome.',
        ['result'],
      ),
    ),
    flagsByLifecycle: registry.register(
      new Gauge(
        'flagship_flags_lifecycle',
        'Flag targeting rows per lifecycle stage, as of the last lifecycle check.',
        ['stage'],
      ),
    ),
    lifecycleTransitions: registry.register(
      new Counter(
        'flagship_lifecycle_transitions_total',
        'Flags that became stale, or stopped being stale, by new stage.',
        ['stage'],
      ),
    ),
    busEvents: registry.register(
      new Counter('flagship_bus_events_total', 'Change events handled by bus consumers.', [
        'consumer',
        'result',
      ]),
    ),
    webhookDeliveries: registry.register(
      new Counter(
        'flagship_webhook_attempts_total',
        'Webhook delivery attempts by outcome: succeeded, retry, failed (gave up) or stale.',
        ['result'],
      ),
    ),
    webhookDuration: registry.register(
      new Histogram(
        'flagship_webhook_attempt_duration_seconds',
        'Time from sending a webhook delivery to its response, timeout or error.',
        [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      ),
    ),
    rulesetBuilds: registry.register(
      new Counter('flagship_ruleset_builds_total', 'Rulesets rebuilt from the database.'),
    ),
    rulesetSnapshots: registry.register(
      new Counter(
        'flagship_ruleset_snapshots_total',
        'Snapshot versions this instance started serving, by source: built here or read from the store.',
        ['source'],
      ),
    ),
    rulesetDeltas: registry.register(
      new Counter(
        'flagship_ruleset_deltas_total',
        'Deltas between two ruleset versions this instance made ready, by source: built here or read from the store.',
        ['source'],
      ),
    ),
    evaluationAnswers: registry.register(
      new Counter(
        'flagship_evaluation_answers_total',
        'Answers to /sdk/v1/evaluate, by kind: full, or a delta holding only the flags that changed since an answer the caller holds.',
        ['kind'],
      ),
    ),
    retentionRuns: registry.register(
      new Counter(
        'flagship_retention_runs_total',
        'Retention turns, by outcome: ok, error (a policy failed), or busy (another instance held the lock).',
        ['result'],
      ),
    ),
    retentionDropped: registry.register(
      new Counter(
        'flagship_retention_partitions_dropped_total',
        'Monthly partitions dropped for being past their retention policy, by table.',
        ['table'],
      ),
    ),
    retentionPartitions: registry.register(
      new Gauge(
        'flagship_retention_partitions',
        'Monthly partitions of each retained table, as of the last retention turn on this instance.',
        ['table'],
      ),
    ),
    retentionCoveredUntil: registry.register(
      new Gauge(
        'flagship_retention_covered_until_timestamp_seconds',
        'End of the newest monthly partition of each retained table, in Unix seconds, as of the last retention turn on this instance.',
        ['table'],
      ),
    ),
    traceSpans: registry.register(
      new Counter(
        'flagship_trace_spans_total',
        'Spans sent to the OTLP collector, by outcome: exported, rejected by the collector, dropped when the queue was full, or failed after retries.',
        ['result'],
      ),
    ),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/** What the onResponse hook knows about one finished request. */
export interface FinishedRequest {
  method: string;
  /** The matched route pattern, such as `/api/projects/:project`, or undefined when none matched. */
  route: string | undefined;
  status: number;
  seconds: number;
  /** Long-lived stream: its duration is the stream's life, not a latency. */
  stream: boolean;
  /** Set by the evaluate handler when it answered with a delta. */
  delta: boolean;
}

export const EVALUATE_ROUTE = '/sdk/v1/evaluate';
export const INGEST_ROUTE = '/sdk/v1/events';

/** Records one finished request in the request counter and the latency histograms it belongs to. */
export function observeRequest(metrics: Metrics, r: FinishedRequest): void {
  const route = r.route ?? 'unmatched';
  metrics.httpRequests.inc({ method: r.method, route, status: String(r.status) });
  if (r.stream) return;
  metrics.httpDuration.observe(r.seconds, { route });
  const ok = r.status < 400;
  if (route.startsWith('/api/')) {
    metrics.adminDuration.observe(r.seconds, { method: r.method, route });
  } else if (route === EVALUATE_ROUTE) {
    metrics.evaluateDuration.observe(r.seconds, {
      answer: !ok ? 'error' : r.delta ? 'delta' : 'full',
    });
  } else if (route === INGEST_ROUTE) {
    metrics.ingestDuration.observe(r.seconds, {
      result: ok ? 'accepted' : r.status === 429 ? 'refused' : 'error',
    });
  }
}
