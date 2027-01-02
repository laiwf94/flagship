/**
 * The relay's `/metrics` page. Every family is printed on each scrape, with
 * every label value it can take, even at zero, so a dashboard or alert rule
 * never waits for a first event before its series exists.
 */

/** Events requests by what the relay did with them. */
export interface RelayEventStats {
  forwarded: number;
  buffered: number;
  replayed: number;
  dropped: number;
  full: number;
}

/** What one scrape reports. */
export interface RelayMetricsSnapshot {
  streams: { server: number; client: number };
  environments: number;
  upstreamConnected: number;
  keyChecks: { cached: number; upstream: number; refused: number; failed: number; bundle: number };
  events: RelayEventStats;
  heartbeats: { accepted: number; refused: number; forwarded: number; dropped: number };
  heartbeatRequests: { delivered: number; retry: number; refused: number };
  heartbeatInstances: number;
  eventsBuffered: number;
  /** Membership file requests by how they were answered, and the bytes of files held. */
  segmentFiles: { cached: number; fetched: number; missing: number; failed: number };
  segmentFileBytes: number;
}

function family(
  name: string,
  type: 'counter' | 'gauge',
  help: string,
  values: number | Record<string, number>,
  label = '',
): string[] {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  if (typeof values === 'number') {
    lines.push(`${name} ${values}`);
  } else {
    for (const [value, n] of Object.entries(values))
      lines.push(`${name}{${label}="${value}"} ${n}`);
  }
  return lines;
}

/** Prometheus text exposition (format 0.0.4) of one snapshot. */
export function renderRelayMetrics(m: RelayMetricsSnapshot): string {
  return [
    ...family(
      'flagship_sse_connections',
      'gauge',
      'Open Server-Sent Events connections.',
      m.streams,
      'kind',
    ),
    ...family(
      'flagship_relay_environments',
      'gauge',
      'Environments the relay follows upstream.',
      m.environments,
    ),
    ...family(
      'flagship_relay_upstream_connected',
      'gauge',
      'Upstream streams currently connected.',
      m.upstreamConnected,
    ),
    ...family(
      'flagship_relay_key_checks_total',
      'counter',
      'Key checks by outcome.',
      m.keyChecks,
      'result',
    ),
    ...family(
      'flagship_relay_events_total',
      'counter',
      'Events requests by what the relay did with them.',
      { ...m.events },
      'result',
    ),
    ...family(
      'flagship_relay_heartbeats_total',
      'counter',
      'SDK instance heartbeats by what the relay did with them.',
      m.heartbeats,
      'result',
    ),
    ...family(
      'flagship_relay_heartbeat_requests_total',
      'counter',
      'Heartbeat batches sent upstream by outcome.',
      m.heartbeatRequests,
      'result',
    ),
    ...family(
      'flagship_relay_heartbeat_instances',
      'gauge',
      "SDK instances whose latest heartbeat waits for its key's next batch.",
      m.heartbeatInstances,
    ),
    ...family(
      'flagship_relay_events_buffered',
      'gauge',
      'Events requests waiting on disk for the upstream.',
      m.eventsBuffered,
    ),
    ...family(
      'flagship_relay_segment_files_total',
      'counter',
      'Membership file requests, SDK and ahead of SDKs, by how they were answered.',
      m.segmentFiles,
      'result',
    ),
    ...family(
      'flagship_relay_segment_file_cache_bytes',
      'gauge',
      'Bytes of membership files the relay holds.',
      m.segmentFileBytes,
    ),
    '',
  ].join('\n');
}
