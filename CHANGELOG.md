# Changelog

Notable changes to flagship. Each entry links the roadmap issue it belongs to.

## Unreleased

### Identity and access ([#34](https://github.com/laiwf94/flagship/issues/34), 2026-12-28 to 2027-01-03)

Migrations 024 (`oidc_logins` and the provider and subject on `users`), 025 (`project_roles`),
026 (`environments.write_role`) and 027 (the audit chain: `chain_seq`, `chain_prev` and
`chain_hash` on `audit_log`, `audit_chain` and `audit_checkpoints`). New server settings:
`FLAGSHIP_OIDC_ISSUER`, `FLAGSHIP_OIDC_CLIENT_ID`, `FLAGSHIP_OIDC_CLIENT_SECRET`,
`FLAGSHIP_OIDC_REDIRECT_URL`, `FLAGSHIP_OIDC_SCOPES` (`openid email profile`),
`FLAGSHIP_OIDC_GROUPS_CLAIM` (`groups`), `FLAGSHIP_OIDC_ROLE_MAP`, `FLAGSHIP_OIDC_DEFAULT_ROLE`
(`none`), `FLAGSHIP_OIDC_NAME` (`Single sign-on`), `FLAGSHIP_OIDC_ALLOW_HTTP` (false) and
`FLAGSHIP_AUDIT_SIGNING_KEY`. Single sign-on and checkpoints are off until set.

#### Added

- OIDC single sign-on written against `node:crypto`: the authorization code flow with PKCE
  (S256), a state bound to the browser by a cookie, and a nonce; ID tokens (RS256 and ES256)
  verified against a JWKS cached for its max-age and fetched again on rotation; groups mapped
  to roles on every sign-in. Tested against a scriptable provider and against Dex in
  Testcontainers with forged, expired and wrong-audience tokens.
- The sign-in page offers **Sign in with** the provider's name when single sign-on is set,
  from the new public `GET /api/session/options`, and explains each refusal it is sent back
  with. Playwright signs in through Dex from the page.
- Roles per project (`/api/projects/:p/members`): a grant can only add to a user's role
  everywhere. Every `/api` request is decided by one pure policy function, with a registry
  test over every route.
- Environment write roles (`PUT .../environments/:e/write-role`): below the role, editors
  propose change requests and only holders approve and apply. The admin UI has a Settings
  control for it, and offers propose-only editing below it.
- A tamper-evident audit log. Entries are hash-chained in commit order, and with a signing key
  the head is signed with Ed25519 once a UTC day. `GET /api/audit/chain` and
  `GET /api/audit/checkpoints` serve the chain and its checkpoints to admins (tokens with
  `audit:read`). `flagship audit export` writes JSON lines, `flagship audit verify`
  names the first broken link, and `flagship audit keygen` makes a key pair.
- `examples/audit.sh`, run at the end of `examples/demo.sh`, verifies an export from the Docker
  stack against the demo key's public half. It then shows verify failing on an edited entry, a
  removed entry, and an edited entry with the whole chain rehashed.

#### Fixed

- The event bus sorted transaction ids as text, so it delivered events again once the ids
  gained a digit ([#104](https://github.com/laiwf94/flagship/issues/104)).

### Operability ([#33](https://github.com/laiwf94/flagship/issues/33), 2026-12-21 to 2026-12-27)

Migrations 022 (`sdk_instances`) and 023 (monthly partitions for `exposure_counts`,
`conversion_events` and `audit_log`). New server settings: `FLAGSHIP_OTLP_ENDPOINT`,
`FLAGSHIP_OTLP_HEADERS`, `FLAGSHIP_TRACE_SAMPLE_RATIO` (1), `FLAGSHIP_SERVICE_NAME`
(`flagship`), `FLAGSHIP_SDK_HEARTBEAT_SECONDS` (60) and `FLAGSHIP_RETENTION_EXPOSURE_DAYS`,
`FLAGSHIP_RETENTION_EVENT_DAYS` and `FLAGSHIP_RETENTION_AUDIT_DAYS` (400, 400, 730; 0 keeps
forever). New relay setting: `FLAGSHIP_RELAY_HEARTBEAT_INSTANCES` (100,000). Tracing is off
until an endpoint is set.

#### Added

- `packages/telemetry`: spans, W3C `traceparent` and `tracestate`, parent-based ratio
  sampling and a batching OTLP/HTTP JSON exporter that encodes and sends on a thread of its
  own, drops rather than holds spans when the collector is slow, and counts them in
  `flagship_trace_spans_total{result}`. The server traces requests (joined to the caller's
  trace), their queries, and the stream fan-out on every instance, carried through the change
  NOTIFY.
- Patches from a traced fan-out carry its `traceparent`, and the Node SDK passes it on in its
  `change` event, so an app can tie a change it received to the API call that made it.
- Latency histograms with buckets per objective for the admin API, `/sdk/v1/evaluate`,
  event ingestion and its flushes, and the SSE fan-out, with the bounds checked by a test.
- SDK heartbeats (`POST /sdk/v1/heartbeat`) from the Node, browser, edge and Go SDKs, held in
  memory per instance and flushed in batches to `sdk_instances`. Relays answer them and send
  one batch per key per interval. `GET /api/projects/:p/environments/:e/sdk-instances` and a
  connected SDKs page in the admin mark stale, lagging and outdated instances.
- `deploy/observability`: an example Prometheus configuration, 27 alert rules, server and
  relay Grafana dashboards and provisioning files, with a test that checks every query
  against the metrics the code registers.
- Retention policies for exposure counts, conversion events and the audit log: monthly
  partitions made ahead and dropped past their policy by an hourly turn on the scheduler.
- `pnpm bench:fanout --trace` times the fan-out with and without a server exporting every
  span, fails at 5% added to p50 or p99, and checks that each traced change reaches the
  collector as one trace (+2.4% / −1.5% at 1,000 streams, −4.1% / −2.9% at 10,000).
- The demo exports both instances' spans to `examples/otlp-collector.mjs`, and
  `examples/observability.sh` checks one trace from an API call on one instance through the
  other's fan-out to the app that received it, then a stopped app shown as stale.

#### Changed

- The server runs on AsyncContextFrame (`--experimental-async-context-frame`) in the image,
  `pnpm --filter @flagship/server start`, the benchmarks and the tests, which removes the
  async_hooks cost of `AsyncLocalStorage` on Node 22. A test fails if a launch site loses
  the flag.
- The conversion events' unique key now includes `occurred_at`, and audit entries are keyed
  `(id, created_at)`, because a partition key must be in every unique key.
- `docker-compose.yml` passes `FLAGSHIP_OTLP_ENDPOINT` and `FLAGSHIP_SDK_HEARTBEAT_SECONDS`
  through from the environment.

#### Fixed

- The heartbeat body limit fits 500 maximum-size instances
  ([#101](https://github.com/laiwf94/flagship/issues/101)).
- Retention partition changes no longer deadlock with flag changes that write the audit log
  ([#102](https://github.com/laiwf94/flagship/issues/102)).
- `pnpm audit` passes again with parse5 pinned to 8.1.1
  ([#103](https://github.com/laiwf94/flagship/issues/103)).

### Scale ([#32](https://github.com/laiwf94/flagship/issues/32), 2026-12-14 to 2026-12-20)

Migration 021 adds `ruleset_snapshots` and `ruleset_deltas`. New server settings:
`FLAGSHIP_SNAPSHOT_DIR` (store snapshots on disk instead of Postgres) and
`FLAGSHIP_SNAPSHOT_KEEP` (8). SDKs that predate deltas keep working: the server answers them in
full.

#### Added

- Immutable ruleset snapshots (`apps/server/src/storage`). Each version is built once, with
  single-flight at every step and an advisory lock across instances, then stored with gzip and
  brotli bodies in Postgres or in files. 10,000 streams connecting with a cold cache cost one
  build, and two instances asked 2,000 times for a new version build it once between them.
  `/sdk/v1/ruleset` serves brotli, gzip or plain JSON with a strong ETag for each.
- Ruleset deltas: `GET /sdk/v1/ruleset?since=<version>` answers only the changed flags and
  segments, or the whole ruleset when the history is gone (`x-flagship-ruleset: delta|full`).
  The Node, edge and Go SDKs poll with `since`, check a delta whole against its checksum
  before applying it, and fetch the full ruleset in the same poll when anything is off.
- Answer deltas for browsers: `POST /sdk/v1/evaluate?since=<version>&base=<checksum>` answers
  only the flags whose evaluated values changed, with no state per browser on the server. The
  browser SDK verifies the result with SHA-256 and falls back to a full answer.
- `apps/relay` and the `relay` target of the Dockerfile. It answers the SDK routes like the
  server and holds one upstream stream per environment, verifying every put and patch. It
  caches key checks from upstream and keeps serving known keys through upstream outages. The
  fan-out hub it shares with the server moved to `packages/streaming`.
- Signed offline bundles: `flagship-relay-bundle keygen|create|verify` writes the rulesets and
  key hashes, signed with Ed25519 and expiring after `FLAGSHIP_RELAY_BUNDLE_TTL_HOURS` (168).
  A relay given one starts without the server and refuses an edited, foreign or expired
  bundle.
- A disk-backed event buffer in the relay (`FLAGSHIP_RELAY_EVENT_BUFFER_DIR`): events the
  server can't take are fsynced, answered `202` and replayed in order. They survive restarts,
  reach the server once and never put an SDK key on disk.
- The scale benchmark: `bench/scale/client.mjs` (generators holding SDK streams, and a driver
  timing each change to every stream), `pnpm bench:scale` on a compose stack, and
  `bench/scale/local.sh` as local processes. On one 4-vCPU host, a change reaches 10,000
  streams through two relays at p50 43 ms / p99 113 ms, and 50,000 streams through four relays
  at p50 175 ms / p99 429 ms, with the server holding one stream per relay
  ([`bench/results/scale-50k.json`](bench/results/scale-50k.json)).
- `examples/relay.sh`, run at the end of `examples/demo.sh`, and the compose profile `relay`.
  A relay starts from a fresh bundle in front of instance A, and A is SIGKILLed. The Node app
  keeps evaluating, a cold-started app gets the same checksum, a client key is answered and
  events are buffered. A change saved on B waits, and the relay restarts from its bundle. When
  A is back the app gets the change, everything agrees on one checksum and the buffered
  exposures are counted once. `examples/node-app/app.mjs` takes `FLAGSHIP_FLAG` and
  re-evaluates on `SIGUSR1`.

#### Changed

- The hub encodes each patch, version and put event once and writes the same bytes to every
  stream. Before, it encoded them once per stream. This cut p50 at 50,000 streams from 208 ms
  to 175 ms.
- Stop the demo stack with `docker compose --profile multi --profile relay down -v`.

#### Fixed

- A stream joining while a change was broadcast could make open streams miss that change
  ([#98](https://github.com/laiwf94/flagship/issues/98)).

### More SDKs ([#31](https://github.com/laiwf94/flagship/issues/31), 2026-12-07 to 2026-12-13)

No migrations and no server settings change. The new SDKs talk to the existing SDK routes.

#### Added

- `@flagship/edge`, for Workers, Deno and other fetch-only runtimes. It uses only `fetch`, Web
  Streams and Web Crypto and evaluates locally from the zod-free `@flagship/core/evaluator`
  entry: 15 KB gzipped, and a test fails the build at 20 KB. Cold starts read the last
  verified ruleset from a pluggable cache (`memoryCache`, `webCache`, `kvCache`) before
  trying the server. A copy older than `maxAgeMs` is served while one conditional request
  refreshes it. `connect()` streams with `Last-Event-ID` resume where a connection may outlive
  a request. Request scopes (`client.run(ctx, …)`) collect exposures and conversions and send
  them through `ctx.waitUntil`.
- `@flagship/react`: `FlagshipProvider`, `useFlag`, `useFlagDetail`, `useFlags` and
  `useFlagship` on `useSyncExternalStore`. Each component re-renders only when a flag it
  reads changes value. Exposures are recorded after commit. `bootstrap(context)` and
  `serializeBootstrap()` in `@flagship/node` give a server-rendered page the values to
  render and hydrate with, matching what `/sdk/v1/evaluate` answers a client key.
- `sdk/go`, a Go server SDK on the standard library alone: the model, validation and
  evaluator ported from `@flagship/core`, held to it by about 60,000 generated vectors
  (MurmurHash3, number formatting, semver, regex, validation issues, evaluations). It
  streams with `Last-Event-ID` resume, falls back to ETag polling, verifies every snapshot
  and patch against its checksum, applies stream events in batches, and sends bounded,
  retried event batches. Evaluation allocates nothing on the usual path, and a test fails
  if it does. `pnpm bench:go` runs the benchmarks, and fuzz tests cover the ruleset decoder.
- The conformance cases now run through the Go SDK (`Evaluate` and a streamed client) and
  through `@flagship/edge` in Node, Deno and workerd.
- [`examples/go-app`](examples/go-app), [`examples/edge`](examples/edge) (bundled with
  rolldown and served by workerd) and [`examples/react-ssr`](examples/react-ssr) (server
  rendering with bootstrap values, hydrated by `@flagship/browser`). `examples/demo.sh` now
  ends with `examples/runtimes.sh`: all three follow one rollout on the second instance and
  report the same users at 25%, at 60% and after the kill switch. Users from 25% stay on at
  60%, and all three end on the checksum both instances serve. A Playwright test hydrates
  the React example in Chromium with no mismatch and no second render, then follows a live
  change that re-renders only the component reading the flag.

#### Changed

- The CI docker job installs Go 1.24 for the Go example. The edge SDK pins deno, workerd and
  rolldown as dev dependencies, so CI runs the same runtimes as a local run.
- The zod equivalence property test runs as seeded parts that each fit the default timeout.

#### Fixed

- The Go SDK decodes invalid UTF-8 as `TextDecoder` does, so such keys hash and compare the
  same as in JavaScript ([#96](https://github.com/laiwf94/flagship/issues/96)).
- `pnpm audit` passes again with the cross-spawn 7.1.1 and minimatch 11.0.10 fixes
  ([#95](https://github.com/laiwf94/flagship/issues/95)).
- Tests cover negation over list attributes and the lenient semver forms in attribute
  clauses ([#94](https://github.com/laiwf94/flagship/issues/94)).

### Developer workflow ([#30](https://github.com/laiwf94/flagship/issues/30), 2026-11-30 to 2026-12-06)

Upgrading runs two migrations (`019_flags_managed_by`, `020_code_references`) on start.
Nothing else changes for existing installs; SDK answers gain a header and a field.

#### Added

- `GET /api/openapi.json`: an OpenAPI 3.1 document built from the Zod schemas every `/api`
  route now declares (operation id, summary, path, query and body schemas, success statuses,
  scope and role). The server refuses to start with a route that has no declaration, so the
  document can't fall behind; a test fails when the live document differs from the committed
  `packages/admin-client/openapi.json`.
- `@flagship/admin-client`: a typed client generated from that document, one method per
  operation, over `fetch` with a bearer token or a session (CSRF added on writes), with errors
  as `AdminApiError`.
- `@flagship/cli`, the `flagship` command on `node:util` `parseArgs`: `login` with sessions or
  API tokens in profiles written with mode 0600 (and refused if other users can read them),
  `profile`, `flag` (`list`, `get`, `create`, `update`, `on`, `off`, `target`, `archive`,
  `restore`), `segment`, `cr` (change requests from proposal to apply and rebase), `eval` with
  a step-by-step trace from the new `explain()` in `@flagship/core`, and `export`. Every command
  takes `--json`; exit status 0, 1 for failures and 2 for bad arguments; edits send the version
  they read, so concurrent changes get `409`.
- Flags as code: `flagship plan`, `apply` and `pull` over a YAML flags file read by a strict
  YAML subset parser in `@flagship/core` with line-numbered errors. Plans mark changes made
  outside the file as drift, validate the resulting rulesets before anything is written, and
  `--check` exits 3 for CI; apply writes with version preconditions in phases, proposes a
  change request once for protected environments, and writes nothing when nothing changed.
  `PUT/DELETE /api/projects/:p/flags/:f/managed-by` records the file, and the console locks a
  managed flag apart from its kill switch. `GET /api/projects/:p` lets project-scoped tokens
  read environments.
- Code references: `flagship scan` finds flag keys across a repository on worker threads,
  honouring `.gitignore` as git does, and uploads them per branch to
  `PUT /api/projects/:p/code-references` (new scope `code-references:write`); the flag page has
  a Code tab with links to each line, and `flagship refs` lists, shows and deletes branches.
- `flagship scan` counts `.name(` calls to the accessors that `flagship codegen` generates
  (`--no-accessors` to turn it off) and skips the generated files, so the Code tab points at the
  code that uses a flag.
- Typed accessors: `flagship codegen` writes TypeScript (`serverFlags`, `browserFlags`, string
  flags typed as the union of their values) or gofmt-formatted Go from the server or a flags
  file, with `--check` exiting 3 when the file on disk is stale.
- Local overrides and offline files in `@flagship/node` (`overrides`, `overridesFile`,
  `offlineFile`, re-read on change) and `@flagship/browser` (`overrides`, `offline`). Overrides
  apply only when the server says the key's environment is not protected: SDK routes send
  `x-flagship-environment-protected`, and `/evaluate` and `/environment` carry `protected`.
- [`examples/flags-as-code`](examples/flags-as-code): a sample repository with a flags file,
  generated accessors, an app using them, a `ci.sh` and a GitHub Actions workflow that checks
  the accessors and plans on pull requests with a read token, applies the saved plan on
  `main` with a write token, and checks for drift daily. `examples/demo.sh` now ends by running
  it against the Docker stack: apply, a pull request caught on stale accessors and then
  planned without writing, a refused apply with the plan token, both branches' code
  references, the merge reaching the app over SSE, and a console kill switch reported as
  drift and undone by the next apply.

#### Changed

- CI installs Go 1.24 in the check job to build, vet and test the generated Go.
- The compose demo builds the admin client and CLI along with the SDK.

### Automation and integrations ([#29](https://github.com/laiwf94/flagship/issues/29), 2026-11-23 to 2026-11-29)

Upgrading runs five migrations (`014_event_bus`, `015_webhooks`, `016_webhook_replays`,
`017_api_tokens`, `018_rollout_guards`) on start. Webhooks need the new
`FLAGSHIP_SECRET_KEY` (32 bytes, base64); without it everything else works and creating a
webhook answers `409 failed_precondition`.

#### Added

- An internal event bus (`apps/server/src/events.ts`) on the audit log: each entry is
  stamped with its writing transaction, a statement trigger sends `pg_notify` at commit, so a
  rolled-back change publishes nothing, and readers take entries in `(tx, id)` order only
  from transactions that can no longer commit behind them, so nothing is skipped. Live
  handlers run on every instance; durable consumers keep a position in `event_consumers`
  and handle each event exactly once across instances, in the transaction that advances
  it. It reuses the stream hub's LISTEN connection. New metric
  `flagship_bus_events_total{consumer,result}`.
- Signed webhooks: `GET/POST/PATCH/DELETE /api/projects/:p/webhooks[/:id]` (admin), limited
  to one environment and to action patterns such as `flag.*`, at most 50 per project. The
  server generates each secret, shows it once and stores it sealed with AES-256-GCM;
  `POST .../webhooks/:id/secret` rotates it, with the old one also signing for 24 hours.
  A transactional outbox on the event bus writes one delivery per event and webhook, and a
  worker on every instance sends it with `Flagship-Signature: t=<unix>,v1=<HMAC-SHA256 of
"t.body">`, a 10-second deadline, no redirects and at most 64 KiB of response read,
  retrying with backoff (10 s up to hourly, `Retry-After` honoured) for 24 hours. Settings
  `FLAGSHIP_WEBHOOK_TIMEOUT_MS`, `_CONCURRENCY`, `_POLL_MS` and `_RETENTION_DAYS`; metrics
  `flagship_webhook_attempts_total{result}` and `flagship_webhook_attempt_duration_seconds`.
- A delivery log and replay: `GET .../webhooks/:id/deliveries` (keyset-paged, filtered by
  status and event) and `.../deliveries/:d` with the payload and every attempt;
  `POST .../deliveries/:d/replay` sends a finished delivery again as a new delivery with the
  same event id, and `POST .../webhooks/:id/replay` replays a time window once, at most 1000
  per call.
- `verifyWebhookSignature()` and `parseWebhook()` in `@flagship/node`: the raw body, one
  secret or several, a 5-minute tolerance either way, constant-time comparison, and a
  `WebhookSignatureError` with a `code` on failure.
- Scoped, expiring API tokens: `GET/POST /api/tokens` and `DELETE /api/tokens/:id`, managed
  under Settings. A `fst_` token (stored hashed, shown once) carries scopes such as
  `flags:write` or `audit:read`, an optional project and environments, and a required expiry
  of 1 to 365 days. Bearer requests need no cookie or CSRF token; every `/api` route
  declares its scope or that it is session-only, and the server refuses to start otherwise.
  The owner's current role still applies, so demoting or disabling them narrows or ends
  their tokens, and changes are audited as `<user> (token <name>)`.
- Guarded rollouts: a rollout plan takes up to five guards, each an event tracked by the
  SDKs, measured as a conversion, count or value per exposed context, with the bad
  direction, a relative threshold, a minimum of contexts per side and `pause` or `rollback`.
  After every rollup turn `services/guards.ts` checks guarded plans with 99% delta-method
  intervals; on a breach it pauses the plan or writes the baseline back through the normal
  write path and ends the plan as `rolled_back`, storing the readings on the plan and in a
  `flag.rollout.guard` audit entry, which webhooks receive. A hand-edited serve is never
  overwritten. `GET .../rollout-plans/:id/guards` reads them now; the Rollout tab edits and
  explains them. New metric `flagship_rollout_guard_checks_total{result}`.
- `examples/demo.sh` adds a webhook receiver on the Docker host
  (`examples/node-app/receiver.mjs`) that verifies every delivery with `parseWebhook()`,
  refuses forged and unsigned requests with `401` and recognises a replay by its event id,
  and a guarded rollout whose checkout app (`examples/node-app/checkout.mjs`) fails ten
  times as often on the new path, so the guard rolls the plan back within seconds and the
  receiver verifies the guard and rollback events. The compose stack sets a demo-only
  `FLAGSHIP_SECRET_KEY` and allow-lists `host.docker.internal` for webhooks.

#### Security

- Webhook targets are checked after DNS resolution, at connect time: loopback, private,
  link-local (including cloud metadata), carrier-grade NAT, multicast, reserved and
  documentation ranges, and IPv6 forms that embed them are refused, so DNS rebinding can't
  reach them either. Literal addresses and `localhost` are refused with `400` when saving.
  `FLAGSHIP_WEBHOOK_ALLOWED_TARGETS` lists addresses, CIDR ranges or host names to allow
  for self-hosted receivers.

#### Fixed

- `welchTTest` returned non-finite degrees of freedom, and threw, at very small or very
  large variances ([#83](https://github.com/laiwf94/flagship/issues/83)).
- Live event handlers could receive events committed before they registered, behind an older
  open transaction ([#86](https://github.com/laiwf94/flagship/issues/86)).

### Experiments ([#28](https://github.com/laiwf94/flagship/issues/28), 2026-11-16 to 2026-11-22)

Upgrading runs four migrations (`010_rollout_plans`, `011_experiment_events`,
`012_experiment_rollups`, `013_experiments`) on start.

#### Added

- Progressive rollouts: `POST .../flags/:flag/environments/:env/rollout-plans` starts a plan
  that steps a variant over a baseline on the default rule or one rule, through growing
  weights to 100%, holding each step for 1 minute to 30 days. The first step applies at once
  and the scheduler applies each later one exactly once across instances. Turning the flag
  off pauses the plan, a hand edit to the targeted serve pauses it rather than being
  overwritten, and `.../rollout-plans/:id/pause`, `/resume` and `/cancel` control it by hand.
  Stickiness holds across steps. The flag page has a Rollout tab to start, follow and control
  one, and `flagship_rollout_steps_total` counts steps by outcome.
- Conversion events: `track(event, context, value?)` in `@flagship/node` and
  `track(event, value?)` in `@flagship/browser` queue conversions with an id, so a retried
  batch is stored once. SDKs also report each context's first exposure to a percentage split,
  once per context and flag. `POST /sdk/v1/events` takes both as new `exposures` and
  `conversions` lists next to the counts (1,000 items in all) and refuses a request whole
  with `429` when its queue is full. The server keeps the earliest exposure per context in
  `experiment_exposures`, whatever order reports arrive in, and attributes conversions to
  it inside a window. SDK buffers are bounded by `maxEvents` (`droppedEvents` counts what
  didn't fit), and `flagship_experiment_events_total` and
  `flagship_experiment_queue_entries` are new metrics.
- Hourly experiment rollups: results per variant and cohort hour (the hour of each
  context's first exposure), with exposed and converted contexts, conversions, value sums
  and per-context sums of squares for variance, counting conversions within 7 days of the
  first exposure. Writes mark the hours they touch from triggers in the same transaction,
  and every instance's scheduler loop recomputes marked hours from the raw events, each
  exactly from one snapshot, so any number of instances agree. Runs every
  `FLAGSHIP_ROLLUP_INTERVAL_MS` (60000); `flagship_experiment_rollups_total` counts hours
  rolled up and yielded.
- `@flagship/stats`, a dependency-free statistics package for experiment results: normal,
  chi-square and Student's t distributions (density, both tails, quantiles), Welch's t-test
  with an interval for the difference, delta-method intervals for relative lift and ratio
  metrics, Wilson intervals for rates, and a chi-square sample ratio mismatch check
  (p < 0.001 by default). `summarize()` reads a variant straight from the hourly rollup's
  sums. Checked against tabulated critical values and SciPy.
- Experiments: `POST /api/projects/:p/experiments` starts one on a flag's live percentage
  split (the default rule or one rule) with a control variant and up to ten metrics, each a
  conversion rate, a count or a value per exposed context; one runs per flag and
  environment, `.../experiments/:x/stop` stops it, and archiving the flag stops it too.
  `GET .../experiments/:x/results` reports each variant's mean with a 95% interval (Wilson
  for rates, t otherwise) and the difference and lift over the control with Welch's p-value,
  from the hourly rollup for contexts first exposed while it ran. A chi-square sample ratio
  check against the recorded split runs first; below p = 0.001 the metrics are withheld
  behind a `sample_ratio_mismatch` warning unless `?showMismatched=true`. `allocationChanged`
  says when the live split no longer matches.
- `examples/demo.sh` runs two seeded experiments through the Node SDK on the Docker stack and
  checks the results route: one with a known +50% effect (10% to 15%), reported with exact
  counts and a lift interval around it, and one that loses one in five treatment exposures,
  whose results the sample ratio check hides behind its warning. The compose stack rolls
  results up every 5 seconds (`FLAGSHIP_ROLLUP_INTERVAL_MS`).

#### Fixed

- A targeting write and the lifecycle check running at once could deadlock, failing one of
  them ([#81](https://github.com/laiwf94/flagship/issues/81)).
- Flushing the exposure or experiment event queue while a timer flush was running returned
  before records added since that flush started were written, so shutdown could lose them
  ([#82](https://github.com/laiwf94/flagship/issues/82)).

### Safe changes ([#27](https://github.com/laiwf94/flagship/issues/27), 2026-11-09 to 2026-11-15)

Upgrading runs five migrations (`005_change_requests`, `006_segment_change_requests`,
`007_audit_search`, `008_audit_snapshots`, `009_flag_lifecycle`) on start. Clients paging the
audit log with `before=<id>` need to send the `cursor` from the previous page instead (see
Changed).

#### Added

- Protected environments and change requests: `PUT .../environments/:env/approvals` (admins,
  0 to 5). Above zero, targeting edits, segment writes and new scheduled changes there are
  refused with `403` and go through change requests instead; the kill switch still works
  directly, for incidents. A request proposes a flag's whole targeting
  (`POST .../flags/:flag/environments/:env/change-requests`) or a segment create, edit or
  delete (`POST .../environments/:env/segments/:segment/change-requests`) against a live base
  version. Reviews (comment, approve, request changes) count for the revision they saw, and
  authors can't approve or reject their own request. Apply needs `max(1, required)` approvers
  and no standing request for changes, and of concurrent applies only one lands. A stale
  request shows a three-way merge of base, proposal and live; rebase writes it as a new
  revision that needs approving again. Routes for list, read, reviews, apply, rebase and close,
  and a new error code `failed_precondition` (`409`).
- The console's Changes list and review page (diff, rollout preview, discussion by revision,
  apply, rebase and close), and proposing from the targeting and segment editors in a
  protected environment.
- Change reasons and links: every write takes `Flagship-Reason` (percent-encoded UTF-8) and
  `Flagship-Link` headers, recorded on its audit entry. `PUT .../environments/:env/change-notes`
  makes either mandatory per environment, and the console asks for them in every dialog that
  writes there, with the rule set in Settings.
- Audit search: `GET .../audit` takes `flag`, `segment`, `actor`, `q` (web-search syntax over
  action, target, actor, reason and link, on a GIN-indexed `tsvector`), `from`, `to`, `cursor`
  and `limit`, with keyset paging on `(created_at, id)`. History has the same filters, kept in
  the URL. `pnpm bench:audit` seeds 1,000,000 entries and fails if any query's p95 reaches
  50 ms; on 4 vCPUs every p95 is between 0.9 and 2.8 ms.
- Rollback: every entry that changed a flag, its targeting or a segment holds the whole state
  before and after (`snapshot`). `GET .../audit/:id/restore?to=before|after` reviews a restore
  as a diff against live, and `POST` applies it against that live version, or opens a change
  request in a protected environment. History has a Restore action.
- Flag lifecycle: `@flagship/core` `lifecycleOf` gives each flag `new`, `active`, `launched`
  (one variant for everyone and untouched for 30 days), `inactive` (not evaluated for 30
  days) or `archived`, with the reasons. Last evaluation is tracked from exposures in
  `flag_evaluations`; an hourly job, shared between instances, records `flag.lifecycle`
  entries when a flag becomes stale or stops being stale and exports
  `flagship_flags_lifecycle` and `flagship_lifecycle_transitions_total`. The flag list returns
  `lifecycle` and `lastEvaluatedAt`, `GET .../environments/:env/stale-flags` lists stale flags,
  and the console shows lifecycle chips and a Cleanup view.
- `examples/demo.sh` ends with an incident drill on a protected production: a bad change goes
  out through an approved change request, History search finds it, and a restore puts it back
  through a second change request, with self-approvals refused and checksums compared on the
  app and both instances.

#### Changed

- `GET .../audit` pages with an opaque `cursor` (the previous page's `next`) instead of
  `before=<id>`, so entries with the same timestamp are neither skipped nor repeated.
- Entries in the audit listing carry `reason`, `link` and `restorable`.

### Correctness under many instances ([#26](https://github.com/laiwf94/flagship/issues/26), 2026-11-02 to 2026-11-08)

Upgrading runs three migrations (`002_login_attempts`, `003_flag_config_versions`,
`004_ruleset_change_checksums`) on start. Editors that still send the flag's version when
saving targeting need to send the environment's version instead (see Changed).

#### Added

- One sign-in budget for every instance: failed sign-ins are counted in the new
  `login_attempts` table, 10 per email and 50 per address in a sliding 15 minutes, with one
  `INSERT ... ON CONFLICT ... RETURNING` per attempt, so concurrent guesses across instances
  can't overrun it. A refused attempt doesn't extend the lockout. The scheduler prunes expired
  rows, 1,000 at a time.
- Ruleset checksums: canonical JSON (RFC 8785) and SHA-256 in `@flagship/core`.
  `GET /sdk/v1/ruleset`, the stream's `put` and every `patch` carry the checksum of the whole
  ruleset, and `POST /sdk/v1/evaluate` a checksum of its values. The Node SDK verifies every
  snapshot and patch, keeps its last verified ruleset on a mismatch or an invalid patch, and
  reconnects for a full snapshot with backoff; it exposes `checksum`, `resyncs` and
  `ChecksumError`. The browser SDK verifies answers with WebCrypto and refetches on a mismatch.
  A new conformance case file pins the checksums.
- Project export and import: `GET /api/projects/:p/export` streams the whole project (every
  flag with its targeting in each environment, segments, and each environment's checksum) from
  one consistent snapshot. `POST /api/projects/import?key=&name=` checks the whole document
  before writing anything and creates the project, or a copy under another key, in one
  transaction. Both are admin only. `FLAGSHIP_IMPORT_MAX_MB` (32) limits the import body.
- A fault-injection suite in `apps/server/test/faults`: two server processes behind a load
  balancer with 40 SDKs evaluating through it, with pooled Postgres connections cut, LISTEN
  sessions cut and an instance SIGKILLed. It runs in `pnpm test` with 3 rounds per fault.
- `pnpm bench:faults` writes recovery times to `bench/results/faults.json` (schema 1). Median
  time until every SDK serves a change made right after the fault: 103 ms with pooled
  connections cut, 1,015 ms with LISTEN sessions cut, 1,038 ms with an instance killed. No
  evaluation fell back to a default. A nightly workflow re-runs it with 10 rounds per fault and
  keeps the report for 90 days.
- `examples/demo.sh` runs two instances (the new `multi` compose profile adds one on port 8081) and checks the shared sign-in budget, per-environment versions, matching checksums on
  the app and both instances, recovery from a killed instance, and an export imported as a copy.

#### Changed

- Each environment's targeting has its own version (`flag_configs.version`, backfilled from
  the flag's). `PUT .../flags/:f/environments/:e` takes that environment's version, which
  `GET` on a flag returns as `environments.<env>.version`, so editing development no longer
  conflicts with an edit to production. The flag's own `version` now covers only its name,
  description, variants and archive state. SDKs still see a version that goes up by one with
  every change to their environment.
- `POST /api/session` fails closed: if the sign-in budget can't be checked it answers `503`
  with `Retry-After: 5` and issues no session.

#### Fixed

- A Postgres connection terminated while a client was checked out from the pool (between
  statements of a transaction, for example) crashed the server with an unhandled `error`
  event. The request now fails and the pool replaces the connection. Found by the fault suite.

#### Security

- glob 14.0.3 and minimatch 11.0.4, for an AbortSignal bypass and a denial of service on
  crafted patterns ([#79](https://github.com/laiwf94/flagship/issues/79)).

## 0.1.0 (2026-10-25)

The first version: flags with boolean, string, number and JSON variants per environment;
targeting rules, segments, sticky percentage rollouts, prerequisites, a kill switch and
scheduled changes; a linear-time regex engine; ruleset snapshots and SSE streaming with resume
and ETag polling; a Node SDK with an OpenFeature provider and a browser SDK; exposure counts
with backpressure; users, roles, cookie sessions with CSRF protection and an audit log; a
React admin UI; the conformance suite; and a Docker image with a compose stack.
