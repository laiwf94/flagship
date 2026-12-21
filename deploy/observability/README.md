# Dashboards and alert rules

Files for watching flagship servers and relays with Prometheus and Grafana. Nothing here
runs on its own: copy the files into your monitoring setup, or mount them.

```text
prometheus/prometheus.yml            example scrape configuration: jobs flagship and flagship-relay
prometheus/flagship-alerts.yml       27 alert rules: latency objectives, errors, queues, retention, relays
grafana/dashboards/flagship-server.json   traffic, latency objectives, streaming, ingestion, automation
grafana/dashboards/flagship-relay.json    streams, upstream health, key checks, events, heartbeats
grafana/provisioning/dashboards.yml  loads the dashboards from /var/lib/grafana/dashboards/flagship
grafana/provisioning/datasources.yml a Prometheus data source at http://prometheus:9090
```

## Prometheus

The rules select on `job="flagship"` and `job="flagship-relay"`. Keep those job names, or
change every `job="..."` in `flagship-alerts.yml` with them. The server answers `/metrics`
on loopback only unless `FLAGSHIP_METRICS_TOKEN` is set; put the same token in the file
named by `credentials_file`. The relay's `/metrics` needs no token, so keep its port inside
your network.

```console
$ promtool check config prometheus/prometheus.yml
```

## Alert rules

Severity `critical` is for paging, `warning` for a channel, and `info` tells you that flagship
paused or rolled back a guarded rollout on its own.

| Group              | Alerts                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flagship-latency` | one per latency objective: admin API, browser evaluate, ingestion, event flush and change fan-out                                                                                                               |
| `flagship-server`  | down, 5xx share, slow streams closed, fan-out errors, full event queues, dropped exposures, failing flushes, change consumer errors, webhooks that gave up, failed schedules, guard errors and actions, tracing |
| `flagship-relay`   | down, upstream stream lost, key checks failing, events held on disk or dropped, heartbeats refused or undelivered                                                                                               |

A latency alert fires when more than 1% of a path's observations in 10 minutes were over its
objective, for 10 minutes, and only with enough traffic for the share to mean something (20
requests, or 5 flushes or fan-outs). It reads the share straight from the histogram bucket at
the objective, so there is no quantile estimate to go wrong.

## Grafana

Mount `grafana/provisioning` at `/etc/grafana/provisioning` and `grafana/dashboards` at
`/var/lib/grafana/dashboards/flagship`, or import the JSON files by hand. Each dashboard
has a data source, job and instance picker. The latency panels draw the objective as a red
line, and the stat row above them shows the share of observations under it over the chosen
time range.

## Kept in step with the code

`apps/relay/src/observability.test.ts` reads these files and checks every query against what
the server and the relay put on `/metrics`: each metric exists, each label matched or grouped
on belongs to it, each `le` is a bucket bound, label values on relay metrics are ones the
relay prints, each latency alert uses the bound and share in `LATENCY_OBJECTIVES`, and every
metric either exporter has appears on its dashboard. A new metric without a panel fails
the test.
