/**
 * Checks the dashboards and alert rules in deploy/observability against what
 * the server and the relay really put on /metrics: every metric a query
 * names exists, every label it matches on or groups by belongs to that
 * metric, every `le` it picks is a bucket bound, and every label value of a
 * relay family is one the relay prints. Renaming a metric, dropping a label
 * or moving a bucket bound fails here instead of leaving a dashboard blank or
 * an alert that can never fire.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  Counter,
  Gauge,
  Histogram,
  LATENCY_BUCKETS,
  LATENCY_OBJECTIVES,
  createMetrics,
} from '../../server/src/metrics.js';
import { renderRelayMetrics } from './metrics.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../deploy/observability',
);

interface Family {
  name: string;
  type: 'counter' | 'gauge' | 'histogram';
  labels: Set<string>;
  /** Bucket bounds as /metrics prints them in `le`. */
  bounds?: Set<string>;
  /** Every value each label can take, when the exporter prints them all. */
  values?: Map<string, Set<string>>;
}

type Families = Map<string, Family>;

/** Labels Prometheus adds to every scraped series. */
const TARGET_LABELS = ['job', 'instance'];

function serverFamilies(): Families {
  const out: Families = new Map();
  for (const metric of Object.values(createMetrics())) {
    if (metric instanceof Histogram) {
      out.set(metric.name, {
        name: metric.name,
        type: 'histogram',
        labels: new Set(metric.labelNames),
        bounds: new Set([...metric.buckets.map(String), '+Inf']),
      });
    } else if (metric instanceof Counter || metric instanceof Gauge) {
      out.set(metric.name, {
        name: metric.name,
        type: metric instanceof Counter ? 'counter' : 'gauge',
        labels: new Set(metric.labelNames),
      });
    }
  }
  return out;
}

/** Parses an exposition where every family prints all its series. */
function parseExposition(text: string): Families {
  const out: Families = new Map();
  for (const line of text.split('\n')) {
    const type = /^# TYPE (\S+) (counter|gauge|histogram)$/.exec(line);
    if (type !== null) {
      const [, name = '', kind = ''] = type;
      out.set(name, {
        name,
        type: kind as Family['type'],
        labels: new Set(),
        values: new Map(),
      });
      continue;
    }
    if (line === '' || line.startsWith('#')) continue;
    const sample = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? \S+$/.exec(line);
    if (sample === null) throw new Error(`not an exposition line: ${line}`);
    const [, name = '', labels = ''] = sample;
    const family = out.get(name);
    if (family === undefined) throw new Error(`sample before its TYPE: ${line}`);
    for (const [, label = '', value = ''] of labels.matchAll(/(\w+)="([^"]*)"/g)) {
      family.labels.add(label);
      const values = family.values?.get(label) ?? new Set<string>();
      values.add(value);
      family.values?.set(label, values);
    }
  }
  return out;
}

function relayFamilies(): Families {
  return parseExposition(
    renderRelayMetrics({
      streams: { server: 0, client: 0 },
      environments: 0,
      upstreamConnected: 0,
      keyChecks: { cached: 0, upstream: 0, refused: 0, failed: 0, bundle: 0 },
      events: { forwarded: 0, buffered: 0, replayed: 0, dropped: 0, full: 0 },
      heartbeats: { accepted: 0, refused: 0, forwarded: 0, dropped: 0 },
      heartbeatRequests: { delivered: 0, retry: 0, refused: 0 },
      heartbeatInstances: 0,
      eventsBuffered: 0,
      segmentFiles: { cached: 0, fetched: 0, missing: 0, failed: 0 },
      segmentFileBytes: 0,
    }),
  );
}

// ---------------------------------------------------------------------------
// A PromQL scanner: enough to find every selector, matcher and grouping label
// in the expressions these files use, and to refuse anything it can't place.

const FUNCTIONS = new Set([
  'abs',
  'absent',
  'absent_over_time',
  'avg',
  'avg_over_time',
  'bottomk',
  'ceil',
  'changes',
  'clamp',
  'clamp_max',
  'clamp_min',
  'count',
  'count_over_time',
  'delta',
  'deriv',
  'floor',
  'group',
  'histogram_quantile',
  'increase',
  'irate',
  'label_replace',
  'last_over_time',
  'max',
  'max_over_time',
  'min',
  'min_over_time',
  'predict_linear',
  'quantile',
  'rate',
  'resets',
  'round',
  'scalar',
  'sort',
  'sort_desc',
  'stddev',
  'sum',
  'sum_over_time',
  'time',
  'topk',
  'vector',
]);
const GROUPING = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right']);
const OPERATORS = new Set(['and', 'or', 'unless', 'bool']);

interface Token {
  kind: 'ident' | 'string' | 'number' | 'variable' | 'punct';
  text: string;
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const rest = expr.slice(i);
    const c = expr[i] ?? '';
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '[') {
      // A range or subquery: durations and Grafana interval variables only.
      const end = expr.indexOf(']', i);
      if (end < 0) throw new Error(`unclosed [ in ${expr}`);
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < expr.length && expr[j] !== c) j += expr[j] === '\\' ? 2 : 1;
      if (j >= expr.length) throw new Error(`unclosed string in ${expr}`);
      tokens.push({ kind: 'string', text: expr.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    const variable = /^\$(?:\{[^}]+\}|\w+)/.exec(rest);
    if (variable !== null) {
      tokens.push({ kind: 'variable', text: variable[0] });
      i += variable[0].length;
      continue;
    }
    const number = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(rest);
    if (number !== null) {
      tokens.push({ kind: 'number', text: number[0] });
      i += number[0].length;
      continue;
    }
    const ident = /^[a-zA-Z_:][a-zA-Z0-9_:]*/.exec(rest);
    if (ident !== null) {
      tokens.push({ kind: 'ident', text: ident[0] });
      i += ident[0].length;
      continue;
    }
    const punct = /^(?:=~|!~|!=|==|>=|<=|[(){},=<>+\-*/%^])/.exec(rest);
    if (punct === null) throw new Error(`unexpected ${JSON.stringify(c)} in ${expr}`);
    tokens.push({ kind: 'punct', text: punct[0] });
    i += punct[0].length;
  }
  return tokens;
}

interface Matcher {
  label: string;
  op: string;
  value: string;
}
interface Selector {
  name: string;
  matchers: Matcher[];
}
interface Scanned {
  selectors: Selector[];
  grouping: string[];
}

function scan(expr: string): Scanned {
  const tokens = tokenize(expr);
  const selectors: Selector[] = [];
  const grouping: string[] = [];
  const at = (i: number) => tokens[i];
  let i = 0;
  const take = (kind: Token['kind'], text?: string): Token => {
    const t = at(i);
    if (t?.kind !== kind || (text !== undefined && t.text !== text)) {
      throw new Error(`expected ${text ?? kind} at token ${i} of ${expr}, got ${t?.text}`);
    }
    i++;
    return t;
  };
  while (i < tokens.length) {
    const t = at(i);
    if (t === undefined) break;
    if (t.kind === 'punct' && t.text === '{') {
      throw new Error(`a selector without a metric name in ${expr}`);
    }
    if (t.kind !== 'ident') {
      i++;
      continue;
    }
    const next = at(i + 1);
    if (next?.kind === 'punct' && next.text === '(') {
      if (GROUPING.has(t.text)) {
        i += 2;
        while (at(i)?.text !== ')') {
          grouping.push(take('ident').text);
          if (at(i)?.text === ',') i++;
        }
        i++;
      } else if (FUNCTIONS.has(t.text)) {
        i += 2;
      } else {
        throw new Error(`unknown function ${t.text} in ${expr}`);
      }
      continue;
    }
    if (OPERATORS.has(t.text)) {
      i++;
      continue;
    }
    if (FUNCTIONS.has(t.text) && next?.kind === 'ident' && GROUPING.has(next.text)) {
      // An aggregation with its grouping first: sum by (job) (...).
      i++;
      continue;
    }
    const selector: Selector = { name: t.text, matchers: [] };
    i++;
    if (at(i)?.text === '{') {
      i++;
      while (at(i)?.text !== '}') {
        const label = take('ident').text;
        const op = at(i);
        if (op === undefined || !['=', '!=', '=~', '!~'].includes(op.text)) {
          throw new Error(`expected a match operator after ${label} in ${expr}`);
        }
        i++;
        selector.matchers.push({ label, op: op.text, value: take('string').text });
        if (at(i)?.text === ',') i++;
      }
      i++;
    }
    selectors.push(selector);
  }
  return { selectors, grouping };
}

/** The family a selector reads, with the extra labels its series carry. */
function resolve(name: string, families: Families): { family: Family; extra: string[] } {
  const direct = families.get(name);
  if (direct !== undefined && direct.type !== 'histogram') return { family: direct, extra: [] };
  if (name === 'up') {
    return { family: { name, type: 'gauge', labels: new Set() }, extra: [] };
  }
  const suffix = /^(.*)_(bucket|sum|count)$/.exec(name);
  const histogram = suffix === null ? undefined : families.get(suffix[1] ?? '');
  if (histogram?.type === 'histogram') {
    return { family: histogram, extra: suffix?.[2] === 'bucket' ? ['le'] : [] };
  }
  throw new Error(
    direct === undefined
      ? `${name} is not on /metrics`
      : `${name} is a histogram: read _bucket, _sum or _count`,
  );
}

/** Literal alternatives of a regex like `dropped|full`, or undefined for anything else. */
function alternatives(regex: string): string[] | undefined {
  return /^[\w-]+(?:\|[\w-]+)*$/.test(regex) ? regex.split('|') : undefined;
}

/**
 * Checks one expression against the families of the job it reads. Returns
 * the labels its result can carry, for checking alert templates.
 */
function check(expr: string, familiesOf: (s: Selector) => Families): Scanned {
  const scanned = scan(expr);
  if (scanned.selectors.length === 0) throw new Error(`no metric in ${expr}`);
  const known = new Set(TARGET_LABELS);
  for (const s of scanned.selectors) {
    const { family, extra } = resolve(s.name, familiesOf(s));
    const labels = new Set([...family.labels, ...extra, ...TARGET_LABELS]);
    for (const l of labels) known.add(l);
    for (const m of s.matchers) {
      if (!labels.has(m.label)) throw new Error(`${s.name} has no label ${m.label}`);
      if (m.label === 'le') {
        if (m.op !== '=' || family.bounds?.has(m.value) !== true) {
          throw new Error(`${s.name}: le="${m.value}" is not a bucket bound`);
        }
      }
      const values = family.values?.get(m.label);
      if (values === undefined || m.value.includes('$')) continue;
      const wanted = m.op === '=' || m.op === '!=' ? [m.value] : alternatives(m.value);
      for (const v of wanted ?? []) {
        if (!values.has(v)) throw new Error(`${s.name} never has ${m.label}="${v}"`);
      }
    }
  }
  for (const g of scanned.grouping) {
    if (!known.has(g)) throw new Error(`no metric in ${expr} has the label ${g}`);
  }
  return scanned;
}

// ---------------------------------------------------------------------------

const SERVER = serverFamilies();
const RELAY = relayFamilies();

interface Rule {
  alert?: string;
  record?: string;
  expr: string;
  for?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

const prometheus = parseYaml(
  readFileSync(path.join(ROOT, 'prometheus/prometheus.yml'), 'utf8'),
) as {
  rule_files: string[];
  scrape_configs: { job_name: string }[];
};
const JOBS: Record<string, Families> = { flagship: SERVER, 'flagship-relay': RELAY };
const rules = (
  parseYaml(readFileSync(path.join(ROOT, 'prometheus/flagship-alerts.yml'), 'utf8')) as {
    groups: { name: string; rules: Rule[] }[];
  }
).groups.flatMap((g) => g.rules.map((rule) => ({ group: g.name, rule })));

function jobOf(s: Selector): string {
  const job = s.matchers.find((m) => m.label === 'job');
  if (job?.op !== '=') throw new Error(`${s.name} in an alert rule must select job="..."`);
  return job.value;
}

describe('the scanner', () => {
  const families = () => SERVER;
  it('finds selectors, matchers and grouping labels', () => {
    const { selectors, grouping } = check(
      'sum by (job, route) (rate(flagship_admin_request_duration_seconds_bucket{le="0.25", method!="GET"}[$__rate_interval])) > 0.5',
      families,
    );
    expect(selectors).toEqual([
      {
        name: 'flagship_admin_request_duration_seconds_bucket',
        matchers: [
          { label: 'le', op: '=', value: '0.25' },
          { label: 'method', op: '!=', value: 'GET' },
        ],
      },
    ]);
    expect(grouping).toEqual(['job', 'route']);
  });

  it.each([
    ['flagship_no_such_metric', /not on \/metrics/],
    ['rate(flagship_evaluate_duration_seconds[5m])', /is a histogram/],
    ['flagship_sse_connections{reason="slow"}', /has no label reason/],
    ['flagship_evaluate_duration_seconds_count{le="0.025"}', /has no label le/],
    ['flagship_evaluate_duration_seconds_bucket{le="0.02"}', /not a bucket bound/],
    ['flagship_evaluate_duration_seconds_bucket{le=~"0.025"}', /not a bucket bound/],
    ['sum by (rout) (flagship_http_requests_total)', /has the label rout/],
    ['flagship_http_requests_total{status=~"5.."} > ignoring(x) up', /has the label x/],
    ['quantile_over_tim(0.5, flagship_sse_connections[5m])', /unknown function/],
    ['{__name__="flagship_sse_connections"}', /without a metric name/],
    ['42', /no metric/],
  ])('refuses %s', (expr, error) => {
    expect(() => check(expr, families)).toThrow(error);
  });

  it('knows the label values the relay prints', () => {
    const relay = () => RELAY;
    expect(() => check('flagship_relay_events_total{result=~"dropped|full"}', relay)).not.toThrow();
    expect(() => check('flagship_relay_events_total{result="lost"}', relay)).toThrow(
      /never has result="lost"/,
    );
    expect(() => check('flagship_relay_events_total{result=~"dropped|lost"}', relay)).toThrow(
      /never has result="lost"/,
    );
  });

  it('reads every relay family, with its label values', () => {
    expect([...RELAY.keys()]).toContain('flagship_relay_heartbeat_requests_total');
    expect(RELAY.get('flagship_relay_key_checks_total')?.values?.get('result')).toEqual(
      new Set(['cached', 'upstream', 'refused', 'failed', 'bundle']),
    );
    expect(() => parseExposition('flagship_x 1\n')).toThrow(/before its TYPE/);
    expect(() => parseExposition('# TYPE flagship_x gauge\nflagship_x\n')).toThrow(
      /not an exposition/,
    );
  });
});

describe('alert rules', () => {
  it('load the rule file from the example Prometheus configuration', () => {
    expect(prometheus.rule_files).toEqual(['flagship-alerts.yml']);
    expect(prometheus.scrape_configs.map((c) => c.job_name).sort()).toEqual(
      Object.keys(JOBS).sort(),
    );
    expect(rules.length).toBeGreaterThan(20);
  });

  it.each(rules.map(({ group, rule }) => [rule.alert ?? rule.record ?? '?', group, rule] as const))(
    '%s reads only metrics, labels and bounds that exist',
    (name, group, rule) => {
      expect(rule.record, 'recording rules are not used').toBeUndefined();
      expect(name).toMatch(/^Flagship[A-Z][A-Za-z]+$/);
      expect(rule.for).toMatch(/^\d+[smh]$/);
      expect(['critical', 'warning', 'info']).toContain(rule.labels?.severity);
      expect(rule.annotations?.summary).toBeTruthy();
      expect(rule.annotations?.description).toBeTruthy();
      const scanned = check(rule.expr, (s) => {
        const families = JOBS[jobOf(s)];
        if (families === undefined) throw new Error(`no scrape job ${jobOf(s)}`);
        return families;
      });
      // A relay rule reads relay metrics only, and a server rule server metrics only.
      const jobs = new Set(scanned.selectors.map(jobOf));
      expect([...jobs]).toEqual([group === 'flagship-relay' ? 'flagship-relay' : 'flagship']);
      // Templates may only name labels the result keeps: the grouping
      // labels, or every label when nothing is aggregated away.
      const kept = new Set(
        scanned.grouping.length > 0
          ? scanned.grouping
          : [
              ...TARGET_LABELS,
              ...scanned.selectors.flatMap((s) => [
                ...resolve(s.name, JOBS[jobOf(s)] ?? SERVER).family.labels,
              ]),
            ],
      );
      for (const text of Object.values(rule.annotations ?? {})) {
        for (const [, label = ''] of text.matchAll(/\$labels\.(\w+)/g)) {
          expect(kept, `${name} templates $labels.${label}`).toContain(label);
        }
      }
    },
  );

  it('have unique names', () => {
    const names = rules.map(({ rule }) => rule.alert);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(Object.entries(LATENCY_OBJECTIVES))(
    'alert on the %s latency objective at its bound and share',
    (key, objective) => {
      const buckets = LATENCY_BUCKETS[key as keyof typeof LATENCY_BUCKETS];
      const histogram = Object.values(createMetrics()).find(
        (m): m is Histogram => m instanceof Histogram && m.buckets === buckets,
      );
      expect(histogram).toBeDefined();
      const matching = rules.filter(({ rule }) => rule.labels?.objective === key);
      expect(matching).toHaveLength(1);
      const expr = matching[0]?.rule.expr ?? '';
      const slow = Number((1 - objective.share).toFixed(6));
      expect(expr).toContain(
        `${histogram?.name}_bucket{job="flagship", le="${objective.seconds}"}`,
      );
      expect(expr).toMatch(new RegExp(`\\n> ${String(slow).replace('.', '\\.')}\\n`));
      const { selectors } = scan(expr);
      expect(new Set(selectors.map((s) => s.name.replace(/_(bucket|count)$/, '')))).toEqual(
        new Set([histogram?.name]),
      );
    },
  );
});

interface Panel {
  type: string;
  id: number;
  title: string;
  gridPos: { h: number; w: number; x: number; y: number };
  datasource?: { uid: string };
  targets?: { expr: string; refId: string; datasource?: { uid: string } }[];
}
interface Dashboard {
  uid: string;
  title: string;
  panels: Panel[];
  templating: { list: { name: string; type: string; query: string }[] };
}

const DASHBOARDS: Record<string, Families> = {
  'flagship-server.json': SERVER,
  'flagship-relay.json': RELAY,
};

describe('dashboards', () => {
  it('cover every file in the dashboards directory', () => {
    expect(readdirSync(path.join(ROOT, 'grafana/dashboards')).sort()).toEqual(
      Object.keys(DASHBOARDS).sort(),
    );
    const provider = parseYaml(
      readFileSync(path.join(ROOT, 'grafana/provisioning/dashboards.yml'), 'utf8'),
    ) as { providers: { type: string; options: { path: string } }[] };
    expect(provider.providers[0]?.type).toBe('file');
  });

  const loaded = Object.entries(DASHBOARDS).map(([file, families]) => ({
    file,
    families,
    dashboard: JSON.parse(
      readFileSync(path.join(ROOT, 'grafana/dashboards', file), 'utf8'),
    ) as Dashboard,
  }));

  it('have unique uids', () => {
    const uids = loaded.map((d) => d.dashboard.uid);
    expect(new Set(uids).size).toBe(uids.length);
  });

  describe.each(loaded)('$file', ({ dashboard, families }) => {
    const panels = dashboard.panels.filter((p) => p.type !== 'row');
    const exprs = panels.flatMap((p) =>
      (p.targets ?? []).map((t) => ({ panel: p.title, expr: t.expr })),
    );

    it('reads only metrics, labels and bounds that exist, for the chosen job and instances', () => {
      for (const { panel, expr } of exprs) {
        let scanned: Scanned;
        try {
          scanned = check(expr, () => families);
        } catch (err) {
          throw new Error(`${dashboard.title} / ${panel}: ${(err as Error).message}`, {
            cause: err,
          });
        }
        for (const s of scanned.selectors) {
          expect(s.matchers, `${panel}: ${s.name}`).toEqual(
            expect.arrayContaining([
              { label: 'job', op: '=~', value: '$job' },
              { label: 'instance', op: '=~', value: '$instance' },
            ]),
          );
        }
      }
    });

    it('shows every metric the exporter has', () => {
      const shown = new Set(
        exprs.flatMap(({ expr }) =>
          scan(expr).selectors.map((s) => resolve(s.name, families).family.name),
        ),
      );
      expect([...families.keys()].filter((name) => !shown.has(name))).toEqual([]);
    });

    it('pick the job and instances from metrics that exist', () => {
      const variables = dashboard.templating.list;
      expect(variables.map((v) => v.name)).toEqual(['datasource', 'job', 'instance']);
      for (const v of variables.filter((x) => x.type === 'query')) {
        const m = /^label_values\((.+), (\w+)\)$/.exec(v.query);
        expect(m, v.query).not.toBeNull();
        const scanned = check(m?.[1] ?? '', () => families);
        expect(TARGET_LABELS).toContain(m?.[2]);
        expect(scanned.selectors).toHaveLength(1);
      }
    });

    it('lay out panels on the grid without overlaps, each with a query', () => {
      const ids = dashboard.panels.map((p) => p.id);
      expect(new Set(ids).size).toBe(ids.length);
      const cells = new Set<string>();
      for (const p of dashboard.panels) {
        const { x, y, w, h } = p.gridPos;
        expect(x + w, p.title).toBeLessThanOrEqual(24);
        for (let cx = x; cx < x + w; cx++) {
          for (let cy = y; cy < y + h; cy++) {
            const cell = `${cx},${cy}`;
            expect(cells.has(cell), `${p.title} overlaps at ${cell}`).toBe(false);
            cells.add(cell);
          }
        }
      }
      for (const p of panels) {
        expect(p.targets?.length, p.title).toBeGreaterThan(0);
        expect(p.datasource?.uid).toBe('${datasource}');
        const refIds = (p.targets ?? []).map((t) => t.refId);
        expect(new Set(refIds).size).toBe(refIds.length);
      }
    });
  });

  it('show every latency objective as a line on its panel', () => {
    const server = loaded.find((d) => d.file === 'flagship-server.json')?.dashboard;
    for (const [key, objective] of Object.entries(LATENCY_OBJECTIVES)) {
      const buckets = LATENCY_BUCKETS[key as keyof typeof LATENCY_BUCKETS];
      const histogram = Object.values(createMetrics()).find(
        (m): m is Histogram => m instanceof Histogram && m.buckets === buckets,
      );
      const panel = (server?.panels ?? []).find(
        (p) =>
          p.type === 'timeseries' &&
          (p.targets ?? []).some((t) =>
            t.expr.includes(`histogram_quantile(0.99, sum by (le) (rate(${histogram?.name}_bucket`),
          ),
      ) as
        | (Panel & {
            fieldConfig: { defaults: { thresholds: { steps: { value: number | null }[] } } };
          })
        | undefined;
      expect(panel, key).toBeDefined();
      expect(panel?.fieldConfig.defaults.thresholds.steps.at(-1)?.value).toBe(objective.seconds);
      const share = (server?.panels ?? []).find((p) =>
        (p.targets ?? []).some((t) =>
          t.expr.includes(
            `${histogram?.name}_bucket{job=~"$job", instance=~"$instance", le="${objective.seconds}"}[$__range]`,
          ),
        ),
      );
      expect(share, key).toBeDefined();
    }
  });
});
