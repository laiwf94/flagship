# flagship

A feature-flag and gradual-rollout service: you define flags and targeting rules in an
admin UI or API, and your apps evaluate them locally through an SDK that stays in sync
over Server-Sent Events. Rollouts are sticky, so growing one from 10% to 50% only ever
adds people, and a kill switch turns a feature off everywhere within milliseconds.

Written in TypeScript: a Fastify server on PostgreSQL, a React admin UI, a Node SDK with
an [OpenFeature](https://openfeature.dev) provider, and a browser SDK, all sharing one
evaluation package.

```ts
import { FlagshipClient } from '@flagship/node';

const flags = new FlagshipClient({
  sdkKey: process.env.FLAGSHIP_SDK_KEY!,
  baseUrl: 'https://flags.internal',
});
await flags.ready();

// A function call against the in-memory ruleset: no network, about half a microsecond.
if (
  flags.boolVariation(
    'new-checkout',
    { key: user.id, plan: user.plan, country: user.country },
    false,
  )
) {
  return renderNewCheckout();
}
```

![Flag editor with a rule builder and a live preview of who gets what](docs/screenshots/flag-targeting-1440.png)

## Flags, rules and rollouts

A flag has boolean, string, number or JSON variants and is configured separately in each
environment. Targeting rules look at attributes of the context: equality and lists, string
tests, number and semantic-version comparisons, RFC 3339 dates (`before` and `after`), weekly
time windows in any IANA time zone (`inWindow`, such as weekdays 09:00 to 17:00 in Berlin), and
regular expressions. A linear-time engine runs the patterns, so a bad one can't hang an SDK.
Rules can also point at reusable segments, which have include and exclude lists.

A context can hold several kinds, each with its own key and attributes, such as
`{ kind: 'multi', user: { key: 'u-42' }, organization: { key: 'acme', plan: 'enterprise' } }`.
A clause or a rollout names the kind it reads (`contextKind: 'organization'`), so a rule can
target enterprise companies and a rollout can keep every user of a company together. A segment
names the kind its include and exclude lists hold, so a segment can list companies by key. Flat
contexts are users, and rules and segments that name no kind read the user, so existing
contexts, rules and segments mean what they did.

SDKs report the kinds and attributes they evaluate, with their types and a few sample values,
so the rule builder can offer them. A kind lists attributes whose values must never leave the
app in `privateAttributes` (`{ key: 'u-42', email: '…', privateAttributes: ['email'] }`), and
an SDK can add names for every kind or make every attribute private: those are reported by
name and type only. The Node, edge and Go SDKs report what they evaluate, the browser SDK the
contexts it is given (by `sendBeacon` when the page is hidden), each with
`sendContextCatalog: false` (`DisableContextCatalog` in Go) to turn it off.

Percentage rollouts use consistent hashing. The same user gets the same variant on every
server, and raising the percentage never moves anyone out. You can bucket by user, or by any
attribute such as an organisation. Each flag also has a kill switch, prerequisites on other
flags (cycles are rejected), and scheduled changes that apply on time and exactly once, however
many server instances are running. A progressive rollout steps a variant from a small share to
everyone on its own (1%, 5%, 10%, 25%, 50%, 100% by default, each held as long as you choose),
each step exactly once across instances; turning the flag off pauses it, and nobody who has the
new variant loses it at a later step. Guard metrics on a plan (an error rate, say) are checked after
every hourly rollup: when the new variant is confidently worse than the baseline, the plan
pauses or rolls the serve back to the baseline, and the audit log keeps the numbers.

Server SDKs evaluate locally from a ruleset snapshot, kept current over SSE with resume
(`Last-Event-ID`) and ETag polling as a fallback. Every snapshot and every patch carries a
checksum of the whole ruleset; an SDK that ends up with something else, after a lost or
garbled patch, keeps its last good ruleset and fetches a fresh one. When the service is down,
apps keep the last ruleset or fall back to their own defaults. Browsers use client-side keys,
which get evaluated values only, never rules or other users, and those answers are
checksummed too.

Editing is versioned, and a stale edit gets `409`. A flag's metadata and its targeting in
each environment have separate versions, so editing development never conflicts with an edit
to production. The whole ruleset is validated before a
change commits, and the UI shows a diff and a live preview of who would change variant before
you save. An audit log records every change and who made it, linked into a hash chain with
Ed25519-signed daily checkpoints, so `flagship audit verify` finds the first entry anyone
changed, removed or reordered in an export. Access uses three roles (viewer,
editor, admin) and cookie sessions with CSRF protection, and each environment has its own
server and client keys, stored hashed. Failed sign-ins are limited per email and per address
from one budget in Postgres, so adding instances doesn't add guesses, and if that budget
can't be checked, sign-in answers `503` rather than letting the attempt through. SDKs also
report which variants they served, batched and with backpressure, and the UI shows the counts
per variant. For experiments, `track('purchase', context, 25)` records a conversion, and
SDKs report each context's first exposure to a percentage split once, so a conversion counts
for the variant that context saw first. Every instance rolls these up per variant and hour
of first exposure within about a minute, recomputing each hour from the raw events so
instances always agree. An experiment reads one flag's split against a control variant and
reports, per metric and variant, the conversion rate or mean count or value with a 95%
interval, and the difference and lift over the control with Welch's p-value. A sample ratio
check runs first; when the split doesn't match the weights (chi-square p < 0.001) the
results are hidden behind a warning.

A whole project exports to one JSON document (flags, targeting in every environment and
segments, with each environment's checksum) and imports back into a new project, or a copy
under another key. The import checks everything before it writes anything, and the copy serves
rulesets with the same checksums as the original.

## Running it locally

```console
$ docker compose up -d --build --wait     # Postgres + flagship on http://localhost:8080
$ ./examples/demo.sh                      # two instances, a Node app following a flag live
```

Sign in at <http://localhost:8080> as `admin@example.com` with the demo password from
`docker-compose.yml`. A fresh install has a `default` project with development and production
environments. Create a server key under Settings, then point an SDK at it.

The demo starts a second instance on <http://localhost:8081> (the compose profile `multi`),
makes every change through the first and runs a small Node app on the second, then prints
each step's evidence as it checks it:

- ten wrong passwords for one email, alternating between the instances, get `401`; the next
  attempt gets `429` from both;
- the app sees 0/1000 users on, then about 100 after a 10% rollout;
- development and production are saved from one load of the flag without a conflict, and a
  second save with the same production version gets `409`;
- at 50% about 500 users are on, and every user from the 10% step is still on;
- the app, the first instance and the second report the same ruleset checksum;
- the second instance is SIGKILLed, the kill switch is saved on the first, and when the
  second starts again the app reconnects, resumes and serves 0/1000, on the same checksum;
- the project is exported, imported under a new key, and the copy's checksums match;
- an incident drill on a protected production (one approval, a reason and a ticket link
  required): a direct edit gets `403`; a second user's change request turns the flag on for
  everyone, its author's own approval gets `403` and an unapproved apply `409`, and once an
  admin approves and it is applied the app serves 1000/1000; History search by text, actor
  and time finds the applied change; restoring it opens a change request the restorer can't
  approve, and once the other user approves it the app is back at 0/1000 on the same checksum
  as both instances. Production is unprotected again at the end, and a run that stopped
  half-way through the drill is cleaned up by the next one;
- two experiments on new 50/50 flags in production, fed through the Node SDK on the second
  instance and read on the first. In one, exactly 10% of 4,000 shoppers buy under `off` and
  15% under `on`: the results show exactly those counts and rates with their intervals, a lift
  near +50% whose interval excludes zero, and the revenue per shopper. In the other, a second
  client decides the variant without reporting it, and one in five visitors served `on`
  leaves before the reporting client sees them: the sample ratio check fails (chi-square
  about 44, p far below 0.001) and the metrics are hidden behind the warning unless
  `?showMismatched=true`.
- a webhook for every production flag change, sent to a receiver on the Docker host
  (`examples/node-app/receiver.mjs`) that checks each request with `parseWebhook()` from the
  Node SDK: the secret is shown once, the kill switch on a new flag is verified about 0.2 s
  after it is saved, a request with a made-up signature or none gets `401`, the delivery log
  shows the attempt and its `204`, and a replay arrives with a new delivery id and the same
  event id, which the receiver recognises and doesn't act on twice;
- a guarded rollout of that flag at 20% with a rollback guard on `checkout-error` (25%
  tolerance). A checkout app (`examples/node-app/checkout.mjs`) sends 3,000 checkouts through
  the SDK on the second instance; exactly 10% fail on the new path and 1% on the old. Within
  seconds of the next rollup the guard rolls the plan back: the plan reads `rolled_back` with
  the breached readings (a typical run: 10.0% of about 600 against 1.0% of about 2,400, lift
  about +900% with a 99% interval near [+290%, +1580%]), the app serves 0/3000 on the new
  path, History shows `flag.rollout.rollback` and `flag.rollout.guard` by the guard, the
  receiver verifies both events, and a new plan can start on the flag;
- flags as code with the sample repository in
  [`examples/flags-as-code`](examples/flags-as-code), run through its own `ci.sh` as its
  workflow runs it, with a plan token and an apply token: a push to `main` applies
  `flags.yaml` and the drift check then passes; the shop app on the second instance reads the
  flags through accessors generated by `flagship codegen`; a pull request that gives staff
  search v2 in production, switches production to the compact checkout and adds a flag fails
  on stale accessors, passes once they are regenerated, plans without changing production, and
  can't be applied with the plan token; both branches' code references are on the server;
  merging it reaches the app over SSE; and a kill switch pressed in the console makes the drift
  check exit 3, marked as drift, until the next apply puts it back;
- one change traced from the API call to the app that received it
  (`examples/observability.sh`). Both instances export every span over OTLP to a small
  collector on the Docker host ([`examples/otlp-collector.mjs`](examples/otlp-collector.mjs)).
  A Node app on the second instance follows a new flag, and the flag is turned on through the
  first with a `traceparent`. The app prints the `traceparent` its patch arrived with, and the
  collector then holds one trace: the first instance's request span under the caller, its
  queries, and, under the request, the second instance's fan-out span that wrote to the app's
  stream, the very span the app named. A typical run prints:

  ```text
  trace 675cf679451addf638887e72ba3d3619, 28 spans
  PUT /api/projects/:project/flags/:flag/environments/:environment [A] 14.9 ms
    SELECT sessions [A] 1.0 ms
    …
    INSERT ruleset_changes [A] 0.5 ms
    COMMIT [A] 0.7 ms
    stream fan-out [B] 2.1 ms streams=1 version=4  <- the app received its patch from this one
      SELECT ruleset_changes [B] 1.6 ms
  ```

  `/metrics` on the first instance shows the request in its latency histogram and the spans
  as exported. The app's heartbeats make it a connected instance on that ruleset version,
  read on the first instance although it beats to the second. Once the app is stopped it
  shows as stale after three missed heartbeats (about 30 seconds);

- three more runtimes on the second instance follow one rollout of a new client-side flag
  (`examples/runtimes.sh`): a Go service on `sdk/go` holding a stream
  ([`examples/go-app`](examples/go-app)), a worker on `@flagship/edge` bundled and served by
  workerd ([`examples/edge`](examples/edge)), and a React page rendered on the server from
  `@flagship/node` bootstrap values ([`examples/react-ssr`](examples/react-ssr)). Each
  evaluates the flag for the same 1,000 users and reports which are on as a digest. At 25%,
  at 60% and after the kill switch all three report the same users (about 250, then about
  600, then none), every user from 25% is still on at 60%, the page for one of them shows the
  new checkout with a bootstrap for that user, and all three end on the checksum both
  instances serve;
- a relay in front of the first instance (`examples/relay.sh`, the compose profile `relay`
  on <http://localhost:8090>) starts from a signed offline bundle, and the Node app follows a
  flag through it. The first instance is SIGKILLed. The app keeps evaluating the same users
  from the same checksum, a second app starts cold against the relay, a client key is
  evaluated, and events are answered `202` and buffered on disk. A kill switch saved on the
  second instance waits. The relay restarts from its bundle with its buffer intact. When the
  first instance is back, the app gets the kill switch, the app, the instance and the relay
  agree on the checksum, and the server counts the buffered exposures exactly once;
- last, the audit chain everything above wrote (`examples/audit.sh`). The stack signs the
  chain's head once a day with a demo-only `FLAGSHIP_AUDIT_SIGNING_KEY`; the script holds its
  public half as an auditor would, exports the chain with an `audit:read` token through
  `flagship audit export`, and verifies it. Then it tampers with copies of the export, and
  `flagship audit verify` exits 1 on each, naming where. On a fresh stack:

  ```text
  Intact: 4 entries (1 to 4); 1 signed checkpoints verified.
  rewrote the reason of entry 3 (api_token.create)
    | Broken at line 4 (audit entry 3): entry 3 does not match its hash: it was changed.
  removed entry 2 (project.create)
    | Broken at line 3 (audit entry 3): entry 3 follows entry 1: 1 removed.
  rewrote the actor of entry 1 and rehashed 4 entries
    | Broken at line 6: the checkpoint of 2026-12-27 (entry 2) does not match the entry's hash.
  ```

  The last copy has every link consistent; only the signed checkpoint, which a forger can't
  re-sign, gives it away.

It fails if any check doesn't hold or the app doesn't print a step in time (15 seconds, 60
for the restart, 90 for experiment results and the guard's rollback, 30 for a webhook, 20 for
a trace to reach the collector). The
compose stack rolls experiment results up every 5 seconds rather than every minute, so they
are ready right after the events are sent. The demo starts it with `FLAGSHIP_OTLP_ENDPOINT`
naming the collector on port 4318 (`OTLP_PORT`) and SDK heartbeats every 10 seconds
(`FLAGSHIP_SDK_HEARTBEAT_SECONDS`); a plain `docker compose up` exports no traces and keeps
the 60-second default. It also sets a demo-only `FLAGSHIP_SECRET_KEY`
for webhook secrets, and maps `host.docker.internal` to the Docker host and allow-lists it in
`FLAGSHIP_WEBHOOK_ALLOWED_TARGETS`, since webhooks refuse private addresses otherwise. The
receiver listens on port 9090 (`FLAGSHIP_RECEIVER_PORT`), the worker on 8787
(`FLAGSHIP_EDGE_PORT`), the React page on 3000 (`FLAGSHIP_SSR_PORT`) and the relay on 8090. The Go service needs
Go 1.22 or later.
Like any p < 0.001 check, the fair split's sample ratio check fails about one run in a
thousand by chance. Stop the stack with `docker compose --profile multi --profile relay down -v`.

To watch a deployment, [deploy/observability](deploy/observability) has Prometheus alert rules
(latency objectives, errors, full queues, relays losing the server) and Grafana dashboards for
the server and the relay, with an example scrape configuration.
Exposure counts, conversion events and the audit log are partitioned by month and dropped a
month at a time once past their retention (400, 400 and 730 days by default; set
`FLAGSHIP_RETENTION_EXPOSURE_DAYS`, `FLAGSHIP_RETENTION_EVENT_DAYS` and
`FLAGSHIP_RETENTION_AUDIT_DAYS`, or 0 to keep them forever). See
[Retention](docs/DESIGN.md#retention).
Set `FLAGSHIP_AUDIT_SIGNING_KEY` to the key `flagship audit keygen` prints to have the server
sign the audit chain once a day, and keep the public key to verify exports with.
For single sign-on, register flagship with your OpenID provider with the redirect URL
`https://<host>/auth/oidc/callback`, then set `FLAGSHIP_OIDC_ISSUER`, `FLAGSHIP_OIDC_CLIENT_ID`,
`FLAGSHIP_OIDC_REDIRECT_URL`, `FLAGSHIP_OIDC_CLIENT_SECRET` (leave it out for a public client),
and `FLAGSHIP_OIDC_ROLE_MAP`, a JSON object from your provider's groups to `viewer`, `editor`
or `admin` (for example `{"flag-admins":"admin","engineering":"editor"}`). The sign-in page
then offers **Sign in with** `FLAGSHIP_OIDC_NAME` beside the password form, and explains a
refused sign-in, such as a person in no mapped group. See
[Single sign-on](docs/DESIGN.md#single-sign-on-oidc).

Working on flagship itself needs Node 22, pnpm and Docker.

```console
$ pnpm install
$ pnpm check            # format, lint, typecheck, tests with coverage (Postgres via Testcontainers)
$ pnpm e2e              # build, then Playwright + axe against the real server and UI
$ pnpm --filter @flagship/admin dev   # UI on :5173, proxying to a server on :8080
```

## SDKs

| Package                      | For         | How it works                                                                                                                                                                                |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@flagship/node`             | servers     | holds the ruleset, evaluates locally, SSE with resume, ETag polling fallback with verified deltas, exposure and `track()` batching; `parseWebhook()` checks a webhook's signature and age   |
| `@flagship/node/openfeature` | OpenFeature | `OpenFeature.setProvider(new FlagshipProvider({ sdkKey, baseUrl }))`                                                                                                                        |
| `@flagship/edge`             | edge        | Workers, Deno and other fetch-only runtimes; local evaluation, cold starts from a pluggable cache, events sent per request through `waitUntil`; 20.0 KB gzipped                             |
| `@flagship/browser`          | web apps    | client key; the server evaluates the user's context and the SDK caches the values for synchronous reads; refetches when the version changes, getting only the values that changed, verified |
| `@flagship/react`            | React       | `FlagshipProvider`, `useFlag`, `useFlagDetail` and `useFlags` over `@flagship/browser`; server-rendered pages hydrate from `@flagship/node` bootstrap values                                |
| `sdk/go`                     | Go servers  | standard library only; evaluates locally, matching `@flagship/core` on every generated vector; SSE with resume, ETag polling with deltas, checksums, batched events                         |
| `@flagship/core`             | everything  | model, validation, evaluator; also used by the admin UI's preview                                                                                                                           |
| `@flagship/admin-client`     | tooling     | the admin API over `fetch`, one typed method per operation, generated from `GET /api/openapi.json`; errors are `AdminApiError` with the server's code                                       |
| `@flagship/cli`              | terminals   | the `flagship` command: profiles, flags, segments, change requests, `eval` with a trace, `export`, flags as code; `--json` everywhere                                                       |

### Edge runtimes

`@flagship/edge` needs only `fetch`, Web Streams and Web Crypto, and imports the evaluator from `@flagship/core/evaluator`, which leaves zod out: minified it is 60.5 KB, 20,437 bytes gzipped. A test bundles it on every run and fails at 20 KB (20,480 bytes) gzipped, and the conformance cases run through it under Deno and workerd as well as Node.

```ts
import { EdgeClient, webCache } from '@flagship/edge';

let client: EdgeClient | undefined;

export default {
  async fetch(request: Request, env: { FLAGSHIP_SDK_KEY: string }, ctx: ExecutionContext) {
    client ??= new EdgeClient({
      sdkKey: env.FLAGSHIP_SDK_KEY,
      baseUrl: 'https://flags.example.com',
      cache: webCache(caches.default), // or kvCache(env.FLAGS_KV), or memoryCache()
    });
    return client.run(ctx, (flags) => {
      const user = { key: request.headers.get('x-user-id') ?? 'anonymous' };
      return new Response(flags.boolVariation('new-checkout', user, false) ? 'new' : 'old');
    });
  },
};
```

- **Cold starts.** A new isolate takes the ruleset from memory, then from the cache, then from the server. Only the last case waits on the network, at most `requestTimeoutMs` (5 s). Every copy is verified before it is used: its shape, then its checksum. A copy older than `maxAgeMs` (30 s) is still served while one conditional request refreshes it in the background, and the result goes back into the cache. The cache key is a hash of the server URL and the SDK key. The key itself is never stored.
- **Request scopes.** `client.scope(ctx)` (or `client.run(ctx, handler)`) evaluates against the ruleset that was current when the request began, so one request never sees a flag change halfway through. The scope collects that request's exposure counts, first exposures and `track()` conversions, and `end()` sends them through `ctx.waitUntil`. No timers run between requests. If a send fails, the events wait in a bounded buffer and go out with a later request, after a backoff or the server's `Retry-After`.
- **Streaming.** Where a connection may outlive a request (Deno, Bun, a Durable Object), `client.connect({ signal })` holds `/sdk/v1/stream` open. It applies verified patches, resumes with `Last-Event-ID`, reconnects with jittered backoff and writes each change to the cache. While the stream is up, scopes never refresh.
- **Example.** [`examples/edge`](examples/edge) is a worker that reports which of 1,000 users get a flag. `node serve.ts` bundles it into one self-contained module (45 KB minified) and serves it with workerd, the runtime behind Workers, with its key and server URL as bindings.

### Go servers

`sdk/go` uses only the standard library. The client keeps the environment's ruleset in memory and evaluates locally, with no allocation on the usual path.

```go
import flagship "github.com/laiwf94/flagship/sdk/go"

client, err := flagship.NewClient(flagship.Config{SDKKey: os.Getenv("FLAGSHIP_SDK_KEY"), BaseURL: "https://flags.example.com"})
if err != nil {
	log.Fatal(err)
}
defer client.Close(context.Background()) // sends pending events
ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
client.WaitForReady(ctx) // false after 5 s: variations return their fallbacks until a ruleset arrives
cancel()

user := flagship.Context{"key": userID, "plan": "pro"}
if client.BoolVariation("new-checkout", user, false) {
	// ...
}
client.Track("purchase", user)
```

- **Streaming.** The client holds `/sdk/v1/stream` open and resumes with `Last-Event-ID` after a drop, with jittered backoff (1 s up to 30 s, or the server's `Retry-After`). A stream silent for 60 s is reopened. Stream events that arrive together are applied to a private copy and published as one swap, with one `OnChange` call, up to `MaxStreamBatch` (256) at a time.
- **Polling.** While the stream is down, or with `DisableStreaming`, the client polls `/sdk/v1/ruleset` every 30 s with `If-None-Match` and `?since=<version>`, so a change brings only the flags and segments it touched. A delta is checked against its checksum before it is applied; one that does not check out sends the same poll back for the whole ruleset. `Deltas()` counts the polls a delta answered.
- **Context catalog.** The kinds and attributes evaluated go to `/sdk/v1/contexts` with each events flush, only what the server has not been told, and everything again once a day. `PrivateAttributes` and `AllAttributesPrivate` in `Config`, and a context's own `privateAttributes` list, keep values out: those attributes are reported by name and type only. `DisableContextCatalog` turns it off; a server without the endpoint turns it off by itself.
- **Large segments.** A new ruleset goes into use once the membership files its segments name are fetched from `/sdk/v1/segment-files/:sha256`, checked against their SHA-256 and parsed, so nobody drops out of a segment while its new file downloads; patches that arrive meanwhile stack on top. After `SegmentFileWait` (10 s) it goes into use without the files still missing, which include nobody until they arrive and are attached with an `OnChange` call. Failures are retried with the reconnect backoff and reported as a `*SegmentFileError`. `SegmentFiles()` counts the files attached.
- **Checksums.** Every snapshot and patch is checked against the server's checksum before it is used, one entry hash per patch. On a mismatch or an invalid patch the client keeps its last verified ruleset and reconnects without `Last-Event-ID` to get a full snapshot.
- **Events.** Exposure counts, first exposures for split contexts and `Track` conversions are kept in bounded buffers (`MaxExposureKeys`, `MaxEvents`, 10,000 each). Every 10 s they are sent in requests packed to the server's limits. A failed send is kept and retried after a backoff or `Retry-After`. `Dropped()` counts what didn't fit.
- **Example.** [`examples/go-app`](examples/go-app) follows one flag for 1,000 users and prints which are on after every change: `FLAGSHIP_SDK_KEY=fss_... go run . new-checkout`.

### React and server rendering

`@flagship/react` reads flags through `useSyncExternalStore`. Each hook subscribes to its own flags, so a change re-renders only the components that read a flag whose value changed. An object value that comes back equal keeps its identity.

On the server, evaluate the user's client-side flags with `@flagship/node` and put them in the page:

```tsx
import { serializeBootstrap } from '@flagship/node';
import { FlagshipProvider } from '@flagship/react';

const bootstrap = flagship.bootstrap({ key: user.id, plan: user.plan }); // undefined until ready
const html = renderToString(
  <FlagshipProvider bootstrap={bootstrap}>
    <App />
  </FlagshipProvider>,
);
const flags = `<script type="application/json" id="flags">${serializeBootstrap(bootstrap)}</script>`;
```

In the browser, hydrate with the same values:

```tsx
import { createClient } from '@flagship/browser';
import { FlagshipProvider, useFlag } from '@flagship/react';

const bootstrap = JSON.parse(document.getElementById('flags')!.textContent!);
const client = createClient({ clientKey: 'fsc_...', baseUrl, context: { key: userId }, bootstrap });
hydrateRoot(
  root,
  <FlagshipProvider client={client} bootstrap={bootstrap}>
    <App />
  </FlagshipProvider>,
);

function Checkout() {
  return useFlag('new-checkout', false) ? <NewCheckout /> : <OldCheckout />;
}
```

- **No mismatch.** React hydrates with the bootstrap values, so the markup matches what the server sent. Live values that differ render right after, and only in the components that read them.
- **Bootstrap.** `bootstrap(context)` holds exactly what `POST /sdk/v1/evaluate` would answer a client key: the client-side flags only, values, variants and reasons, no rules and no overrides. A test checks this against the real server on every conformance case. `serializeBootstrap()` escapes `<`, `>`, `&`, U+2028 and U+2029, so the JSON can't close the script element it sits in. The browser client checks the bootstrap's shape, starts ready with it, and ignores it when `contextKey` names another user.
- **Exposures.** Hooks read values without recording anything. An exposure is recorded after commit, once when a component first shows a value and again when that value changes. Re-rendering for other reasons records nothing. `useFlags()` with no keys is for debugging panels and records nothing.
- `useFlagship()` returns the client for `track()` and `identify()`. Built, the package is about 3 KB gzipped.
- **Example.** [`examples/react-ssr`](examples/react-ssr) is a Node server that renders a page this way and bundles its browser side. A Playwright test opens it in Chromium: it hydrates with no mismatch and no second render, then a change saved on the server reaches it over SSE and re-renders only the component that reads the flag.

### Local overrides and offline files

Both SDKs can serve values set on your machine, and can run with no server at all.

```ts
// Node: override a few flags while developing against a shared development environment.
const flags = new FlagshipClient({
  sdkKey: process.env.FLAGSHIP_SDK_KEY,
  baseUrl: 'https://flags.example.com',
  overrides: { 'new-checkout': true },
  overridesFile: 'flags.local.yaml', // JSON or YAML, re-read when it changes; wins over `overrides`
});

// Node: evaluate a saved ruleset in tests or CI, with no key and no network.
const offline = new FlagshipClient({ offlineFile: 'test/ruleset.json' });

// Browser: fixed values for tests and stories, or overrides from a debugging panel.
const web = createClient({ context, offline: { 'new-checkout': true } });
web.setOverrides({ 'homepage-hero': 'video' });
```

- Overridden flags are served for every context with reason `OVERRIDE`. They send no exposures, so experiment results stay clean, and they keep the usual type checks.
- **Overrides are refused for protected environments.** Every SDK answer says whether the key's environment needs approvals (`x-flagship-environment-protected`, and `protected` in `/sdk/v1/evaluate` and `/sdk/v1/environment`). Overrides apply only while it says `false`: a production key, or a server too old to say, evaluates the rules as usual, and the SDK reports `OverrideRefusedError` (Node) or calls `warn` (browser); `overridesActive` says which. The SDK checks again on every poll, reconnect and refetch, so protecting an environment turns overrides off within one round trip.
- An offline file is the JSON that `GET /sdk/v1/ruleset` or `GET /api/projects/:p/environments/:e/ruleset` returns. Offline mode takes no key, so a saved ruleset can't be tied to a live environment. A `checksum` in the file is verified. A bad edit keeps the last good ruleset and emits `LocalFileError` or `ChecksumError`. Offline clients send no events, and `track()` returns `false`.

### Relay

`apps/relay` sits near the apps and answers the SDK routes the way the server does, while it
holds one upstream stream per environment. SDKs point `baseUrl` at it and change nothing else.

```console
$ docker build --target relay -t flagship-relay .
$ docker run --rm flagship-relay dist/bundle-main.js keygen        # an Ed25519 key pair
$ docker run -p 8090:8090 -e FLAGSHIP_UPSTREAM_URL=https://flags.example.com flagship-relay
```

- **One stream upstream.** However many SDK streams it holds, the relay keeps one stream and
  caches key checks (30 seconds) against the server. It checks every ruleset and patch against
  its checksum before passing it on, and SDK streams resume with patches from its last 1,000
  changes.
- **Upstream outages.** With the server gone, the relay keeps its SDK streams open and keeps
  answering known keys from what it has. Apps that start during the outage get the same
  ruleset. When the server is back, the relay resumes from its last version and passes on
  exactly the changes it missed.
- **Signed offline bundles.** `dist/bundle-main.js create bundle.json` writes the rulesets and
  key hashes (never keys) for the keys you list, signed with Ed25519 and valid for 7 days. A
  relay given `FLAGSHIP_RELAY_BUNDLE` and its public key starts from the bundle without the
  server, and refuses to start if the bundle was edited, signed by another key or has expired.
- **Events through outages.** With `FLAGSHIP_RELAY_EVENT_BUFFER_DIR` set, events the server
  can't take are fsynced to disk, answered `202`, and replayed in order once it is back. They
  survive a relay restart and reach the server once.
- **Large segment files.** The relay fetches the membership files each ruleset it follows
  names as soon as the ruleset arrives, checks them against their SHA-256 and keeps up to
  `FLAGSHIP_RELAY_SEGMENT_FILE_CACHE_MB` (64) of them. SDKs behind it get the files from
  memory, one upstream request per file however many SDKs ask, and apps that start while the
  server is down still get them.
- **SDK heartbeats.** The relay answers SDK heartbeats itself and sends the latest beat of
  every SDK behind it upstream with one request per key per interval, so 1,000 apps behind a
  relay cost the server one heartbeat request a minute per key, not 1,000.
- **Demo.** `examples/relay.sh` (the end of `examples/demo.sh`) starts a relay from a fresh
  bundle in front of the first instance, SIGKILLs that instance, and checks that the apps
  still evaluate: the running app answers the same 1,000 users, a cold-started app gets the
  same checksum, a client key is answered and events are buffered, and the relay restarts
  from its bundle. Then the instance starts again, and the change saved on the other instance
  during the outage reaches the app through the relay (0.9 to 2.3 seconds in five local runs).
  The buffered exposures are counted on the server exactly once.

## Command line

`@flagship/cli` installs a `flagship` command (Node 22.12 or later) over the admin API. Every
command takes `--json` for machine-readable output, with errors as JSON on stderr; the exit
status is 0, 1 when the server or the command failed, and 2 for bad arguments.

```console
$ flagship login --server https://flags.internal --email me@example.com -p shop -e production
Password for me@example.com:
$ flagship flag list
$ flagship flag off new-checkout --reason 'error rate alarm' --link https://tickets/42
$ flagship flag get new-checkout -e production --json | jq .environments.production > t.json
$ flagship cr propose flag new-checkout --file t.json --title 'Roll out to 25%'
$ flagship eval new-checkout --key user-1 --attr country=gb --attr plan=pro
new-checkout = true (variant on, TARGETING_MATCH by rule uk-pro)
  in shop/production for {"country":"gb","plan":"pro","key":"user-1"}

  1. kill switch: on
  2. rule uk-pro: matched, serves on
      yes  country in "gb", "ie"
      yes  plan equals "pro"
```

`login` saves a session (or, with `--token-stdin`, an API token) in a profile in
`~/.config/flagship/config.json`, written with mode 0600; the CLI refuses to read the file if
other users can. `--profile`, `flagship profile use` and `flagship profile set` switch between
servers and set a default project and environment. In CI, `FLAGSHIP_TOKEN`, `FLAGSHIP_SERVER`,
`FLAGSHIP_PROJECT` and `FLAGSHIP_ENVIRONMENT` work without any config file. There are commands
for flags (`list`, `get`, `create`, `update`, `on`, `off`, `target`, `archive`, `restore`),
segments (`list`, `get`, `create`, `update`, `delete`), change requests (`cr list`, `get`,
`propose`, `approve`, `request-changes`, `comment`, `apply`, `rebase`, `close`), `eval`,
`export`, and the audit chain (`audit export`, `audit verify`, `audit keygen`; see
[the audit chain](docs/DESIGN.md#the-audit-chain)). Edits send the version just read, or the one given with `--if-version`, so a
concurrent change gets `409` instead of being overwritten. `eval` fetches the ruleset (or reads
a saved one with `--ruleset`) and evaluates it locally with `@flagship/core`, showing each rule
tried, each clause's result and the bucket of a split. `flagship <command> --help` lists the
options.

### Flags as code

Flags can live in a YAML file in your repository instead of the console. `flagship plan` shows
what the file would change, marking anything edited outside the file since the last apply as
drift; `flagship apply` makes the server match, sending the version the plan read with every
write, and proposes a change request (once) where an environment is protected or the token's
owner is below its write role. `flagship pull`
writes existing flags out as a file to start from.

```yaml
version: 1
project: shop
source: github.com/acme/shop/flags.yaml
flags:
  new-checkout:
    name: New checkout
    environments:
      development:
        enabled: true
        rules:
          - id: staff
            clauses: [{ attribute: email, operator: endsWith, values: ['@acme.com'] }]
            serve: on
        fallthrough: off
```

```console
$ flagship plan                 # flags.yaml by default; --check exits 3 when there are changes
$ flagship plan --out plan.json && flagship apply --plan plan.json
$ flagship apply --prune        # also archive flags the file no longer lists
```

Mistakes are reported with the file's line numbers before anything is written, including what
the server would refuse: unknown variants or segments and prerequisite cycles. A flag the file
manages is locked in the console, apart from the kill switch.

[`examples/flags-as-code`](examples/flags-as-code) is a sample repository to copy: a flags
file, generated accessors, a small app using them, and a GitHub Actions workflow that checks
the accessors and posts the plan on pull requests, applies the saved plan on `main` with a
separate token, and runs `flagship plan --check` daily to catch console edits. The demo runs it
against the Docker stack.

### Code references

`flagship scan` finds every flag key of the project in quotes or backticks across a repository,
honouring `.gitignore`, on worker threads, and uploads where each one is used for the current
branch. The flag page's Code tab shows the lines with links to them, so you can see what uses a
flag before changing it and what still needs cleaning up after archiving it.

```console
$ flagship scan                 # repository, branch and commit from GitHub Actions or git
Scanned 842 files in 0.3 s on 1 thread: 4 references to 1 of 12 flags.
$ flagship refs get new-checkout
$ flagship refs delete --repository github.com/acme/shop --branch feature/x   # once merged
```

A CI token for scanning needs the `flags:read` and `code-references:write` scopes. `--context`
sets the lines of source kept around each reference (0 to 5, default 2) and `--no-source` uploads
only paths and line numbers.

Code that reads flags through the accessors from [`flagship codegen`](#typed-accessors) never
names a key, so the scan also counts a `.newCheckout(` call in a `.ts`, `.tsx`, `.mts`, `.cts` or
`.go` file (`.NewCheckout(` in Go) as a reference to `new-checkout`. Files that start with the
codegen header are skipped, so the generated module doesn't count itself. A name that two keys
would share is not matched. If a key such as `filter` makes `.filter(` too noisy, `--no-accessors`
goes back to quoted keys only.

### Typed accessors

`flagship codegen` writes a module with a constant per flag key and one typed accessor per flag,
so a misspelt key or a removed flag fails the build instead of quietly serving the fallback.
TypeScript gets `serverFlags(client)` for `@flagship/node` and `browserFlags(client)` for
`@flagship/browser` (client-side flags only); a string flag returns the union of its variant
values, and the fallback if the server ever serves anything else. Go gets constants, a string
type per string flag and an `Evaluator` interface for the Go SDK, formatted as gofmt would.

```console
$ flagship codegen --out src/flags.ts            # language from the extension
$ flagship codegen --out internal/flags/flags.go # package name from the directory
$ flagship codegen --file flags.yaml --out src/flags.ts --check   # in CI: exit 3 when stale
```

```ts
import { serverFlags } from './flags.js';
const flags = serverFlags(client);
if (flags.newCheckout(user, false)) render(flags.theme(user, 'light')); // 'light' | 'dark'
```

Flags come from the server (a token with `flags:read` is enough when an environment is set), or
from a flags file with `--file`, so the CI check needs no credentials. The output depends only
on the flags, never on the time or the command line, so `--check` is stable; keep the file out
of your formatter.

## HTTP API

Admin routes use the session cookie and need `X-CSRF-Token` on writes, or an API token in
`Authorization: Bearer fst_...` with no cookie or CSRF token. A token acts as the user who made
it, limited to its scopes, to one project or all, and optionally to some of that project's
environments; it expires after 1 to 365 days and can't manage sessions, users or tokens. Any
write can carry `Flagship-Reason` (percent-encoded) and `Flagship-Link` headers, recorded on its
audit entry. SDK routes take `Authorization: Bearer <key>`.

```sh
curl -X POST "$FLAGSHIP/api/projects/default/flags/new-checkout/environments/production/kill-switch" \
  -H "Authorization: Bearer $FLAGSHIP_TOKEN" -H 'Content-Type: application/json' \
  -H 'Flagship-Reason: error%20rate%20alarm' -d '{"enabled": true}'
```

The contract is `GET /api/openapi.json`, an OpenAPI 3.1 document built from the Zod schemas the
routes validate with; a route that doesn't declare its operation fails to register, and a copy
is committed at `packages/admin-client/openapi.json`. After changing a route, run `pnpm openapi`
to refresh it and the generated client; `pnpm test` fails until you do.

```ts
import { AdminClient } from '@flagship/admin-client';

const api = new AdminClient({ baseUrl: process.env.FLAGSHIP!, token: process.env.FLAGSHIP_TOKEN });
await api.setKillSwitch({
  path: { project: 'default', flag: 'new-checkout', environment: 'production' },
  body: { enabled: false },
});
```

Scopes: `flags`, `segments`, `change-requests` and `experiments` each `:read` and `:write`;
`audit:read`, `audit:restore`; `projects`, `sdk-keys` and `webhooks` each `:read` and `:write`.

| Endpoint                                                                    | Purpose                                                                                                    |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `POST /api/session`, `GET /api/session`, `DELETE /api/session`              | sign in (returns the CSRF token), current user, sign out                                                   |
| `PUT /api/session/password`                                                 | change password, ending other sessions                                                                     |
| `GET/POST /api/users`, `PATCH /api/users/:id`                               | people and roles (admin)                                                                                   |
| `GET/POST /api/tokens`, `DELETE /api/tokens/:id`                            | your API tokens; the secret is returned once (an admin can revoke anyone's)                                |
| `GET/POST /api/projects`, `POST /api/projects/:p/environments`              | projects and environments                                                                                  |
| `GET /api/projects/:p`                                                      | one project with its environments and their protection                                                     |
| `GET/POST/DELETE /api/projects/:p/environments/:e/api-keys[/:id]`           | SDK keys; the secret is returned once (admin)                                                              |
| `GET /api/projects/:p/export`                                               | the whole project as one JSON document, streamed (admin)                                                   |
| `POST /api/projects/import?key=&name=`                                      | create a project from an export, validated first (admin)                                                   |
| `GET/POST /api/projects/:p/flags`                                           | list with `q`, `status`, `type` filters; create                                                            |
| `GET/PUT /api/projects/:p/flags/:f`                                         | read; edit name, description, variants (with `version`)                                                    |
| `PUT /api/projects/:p/flags/:f/environments/:e`                             | replace targeting (with that environment's `version`)                                                      |
| `POST /api/projects/:p/flags/:f/environments/:e/kill-switch`                | `{"enabled": false}`, no version needed                                                                    |
| `POST /api/projects/:p/flags/:f/archive`, `/restore`                        | archive and restore                                                                                        |
| `PUT/DELETE /api/projects/:p/flags/:f/managed-by`                           | mark a flag as managed by a flags file (with the versions an apply left), or release it                    |
| `GET/POST/DELETE /api/projects/:p/flags/:f/environments/:e/schedules[/:id]` | scheduled changes                                                                                          |
| `GET/POST /api/projects/:p/flags/:f/environments/:e/rollout-plans`          | progressive rollouts; start applies the first step                                                         |
| `POST .../rollout-plans/:id/pause`, `/resume`, `/cancel`                    | pause, resume (restarts the step's hold) or cancel a rollout                                               |
| `GET .../rollout-plans/:id/guards`                                          | what each guard metric reads now: both means, the lift with its 99% interval, the state                    |
| `GET /api/projects/:p/flags/:f/exposures?environment=&hours=`               | per-variant counts                                                                                         |
| `GET /api/projects/:p/flags/:f/code-references`                             | where a flag is used in code, per branch, from `flagship scan`                                             |
| `GET/PUT/DELETE /api/projects/:p/code-references`                           | list scanned branches (and the flag keys to look for), replace one branch's references, or forget a branch |
| `GET/POST /api/projects/:p/experiments?environment=&flag=&status=`          | experiments; start one on a flag's live split, with a control and metrics                                  |
| `GET /api/projects/:p/experiments/:x`, `POST .../experiments/:x/stop`       | read or stop an experiment                                                                                 |
| `GET /api/projects/:p/experiments/:x/results?showMismatched=`               | per-variant rates, intervals and lift; hidden behind a warning on a failed SRM check                       |
| `GET/POST/PUT/DELETE /api/projects/:p/environments/:e/segments[/:s]`        | segments (with `version`)                                                                                  |
| `GET/PUT/DELETE /api/projects/:p/environments/:e/segments/:s/members`       | a large segment's membership file: upload up to 1,000,000 keys as text lines (with `?version=`)            |
| `GET /api/projects/:p/environments/:e/ruleset`                              | the environment's ruleset, for tooling and the UI                                                          |
| `GET /api/projects/:p/environments/:e/sdk-instances?limit=`                 | connected SDK instances from their heartbeats, with stale, lagging and outdated ones marked                |
| `GET /api/projects/:p/audit?flag=&segment=&actor=&q=&from=&to=&cursor=`     | change history with diffs, searchable, keyset-paged                                                        |
| `GET /api/projects/:p/audit/:id/restore?to=before\|after`                   | what restoring an entry would change, against what is live                                                 |
| `POST /api/projects/:p/audit/:id/restore`                                   | restore it, or open a change request in a protected env                                                    |
| `GET /api/audit/chain?after=&limit=`                                        | every project's linked audit entries in chain order, for `flagship audit export` (admin)                   |
| `GET /api/audit/checkpoints`                                                | the chain's head, its signed daily checkpoints and the signing key's id (admin)                            |
| `PUT /api/projects/:p/environments/:e/change-notes`                         | require a reason and/or ticket link on every change (admin)                                                |
| `PUT /api/projects/:p/environments/:e/write-role`                           | `{"writeRole": "admin"}`: only admins change it directly; editors propose change requests (admin)          |
| `GET/POST/PATCH/DELETE /api/projects/:p/webhooks[/:id]`                     | signed webhooks for change events; the secret is shown once (admin, needs a secret key)                    |
| `POST /api/projects/:p/webhooks/:id/secret`                                 | rotate the signing secret; the old one also signs for 24 hours (admin)                                     |
| `GET /api/projects/:p/webhooks/:id/deliveries?status=&event=&cursor=`       | the delivery log, newest first, keyset-paged (admin)                                                       |
| `GET /api/projects/:p/webhooks/:id/deliveries/:d`                           | one delivery with its payload and every attempt (admin)                                                    |
| `POST .../deliveries/:d/replay, POST .../webhooks/:id/replay`               | send one finished delivery again, or every one in a window not yet replayed (admin)                        |
| `GET /sdk/v1/environment`                                                   | project, environment, key kind and whether the environment is `protected` (server and client keys)         |
| `GET /sdk/v1/ruleset`                                                       | snapshot with ETag and `checksum`, brotli or gzip; `?since=<version>` answers with a delta (server keys)   |
| `GET /sdk/v1/stream`                                                        | SSE: `put`, then `patch` per change, each with `checksum`                                                  |
| `POST /sdk/v1/evaluate`                                                     | values for a context (client keys see client-side flags only); `?since=&base=` for only the changed ones   |
| `GET /sdk/v1/client-stream?key=`                                            | SSE of version numbers for browsers                                                                        |
| `POST /sdk/v1/events`                                                       | exposure counts, first exposures and conversions; `429` + `Retry-After` when a queue is full               |
| `POST /sdk/v1/heartbeat`                                                    | SDK instances report their SDK, version, runtime and ruleset version; answers with the interval to keep    |
| `GET /sdk/v1/segment-files/:sha256`                                         | a membership file a segment names, immutable and cacheable (server keys)                                   |
| `GET /healthz`, `GET /readyz`, `GET /metrics`                               | liveness, readiness (checks Postgres), Prometheus                                                          |

Errors look like `{"error":{"code":"version_conflict","message":"...","request_id":"...","details":{...}}}`
with stable codes: `invalid_argument` 400 (with field paths in `details`), `unauthenticated` 401,
`permission_denied` 403, `not_found` 404, `already_exists` / `version_conflict` 409,
`payload_too_large` 413, `unsupported_media_type` 415, `resource_exhausted` 429,
`unavailable` 503.

## Testing

| What         | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Evaluator    | A second, plainly written implementation agrees with it on 1,000 random valid rulesets and contexts. Deliberately broken evaluators (exclusion after inclusion, ignoring a disabled prerequisite, rollout ranges walked backwards, negation matching missing attributes) fail it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Bucketing    | MurmurHash3 checked against published vectors and a BigInt reference on random Unicode; property tests for stickiness as percentages grow and for distribution over 100k users.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Regex engine | 5,000 random patterns compared with JavaScript's `RegExp`; catastrophic patterns on 1 KB inputs finish in microseconds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Go SDK       | About 60,000 checks generated from the TypeScript core (MurmurHash3, number formatting, semver, 5,000 regex patterns, validation issues on mutated rulesets, evaluations of generated rulesets and contexts, context catalog reports for generated steps, byte for byte) reproduced exactly by `go test`, after `gofmt` and `go vet`, plus every conformance case. The client is tested against a fake HTTP server: snapshots and patches with the conformance checksums, resume, resyncs, polling with ETags, idle timeouts, event batching, retries and bounds, and the context catalog through 429, 5xx, outages, 404 and the daily resend.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Conformance  | 6 JSON case files (every operator and reason, segments, prerequisites, pinned rollout buckets, checksums of a ruleset and four patches, canonical JSON vectors) run against the core evaluator, the Node SDK over HTTP, the server's evaluate endpoint, the browser SDK against the real server, the Go SDK (`Evaluate` and a client fed over a stream) and the edge SDK in Node, Deno and workerd, where a bundle of it streams the checksum patches too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Server       | Every route against a real Postgres 17 (Testcontainers): concurrent edits get one winner, two scheduler instances apply a change once, a stream resumes with exactly the missed patches, a project exported and imported again serves rulesets with the same checksums, a change made on one instance reaches a stream on another, the listener recovers when its connection is killed, revoked keys lose their streams, and tokens and contexts never reach the logs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Sign-in      | OIDC against Dex in Testcontainers: the code flow with PKCE through the real routes for confidential and public clients, and Dex's own tokens tried forged, expired, for another client, issued to another client with us in the audience, and after Dex rotates its keys.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Faults       | Two real server processes behind a TCP load balancer with 40 SDK clients evaluating through it: pooled Postgres connections killed, LISTEN sessions killed and an instance SIGKILLed, each followed at once by a kill-switch change. Every SDK serves the change within about a second, no evaluation falls back to a default, and every SDK ends on the server's checksum.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| SDKs         | The Node SDK against a stub server that dies mid-stream and comes back, loses a patch or sends a bad checksum; against the real server for a 10% → 50% rollout, the kill switch and a corrupted stored patch it resyncs past; the OpenFeature provider through the OpenFeature SDK; the browser SDK in jsdom.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Experiments  | A property test drives random rollout plans through three racing instances with the kill switch thrown at random, against a model of every step; a model-based property sends exposures and conversions around the attribution window's edges, with retries, in random order and batches across two instances and two rollup workers, and compares the results route with a direct computation; the sample ratio check passes fair splits of 20,000 real evaluations and catches lost or misreported exposures and a rollout that stepped mid-experiment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Admin UI     | Component tests with Testing Library; Playwright against the built server for the main journeys, a two-editor conflict, a keyboard-only run, single sign-on from the sign-in page through Dex (in Testcontainers) back to the page asked for, with a forged callback refused and explained, and axe (no serious or critical WCAG 2.1 AA findings) on every page at 1440 and 390 px and in dark mode. The React SSR example hydrated in Chromium, then following a live change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Whole stack  | `examples/demo.sh` against two containers of the Docker image: the shared sign-in budget, per-environment versions, checksums on both instances, an instance killed and restarted, an export imported as a copy, an incident drill (a bad change through a change request, found by search, restored through another), two seeded experiments, one with a known +50% effect and one with a known sample ratio mismatch, checked against the results route, a webhook receiver verifying signatures, refusing forgeries and recognising a replay, a guarded rollout rolled back by its error rate, flags as code through a sample repository's CI, and a Go service, an edge worker under workerd and a server-rendered React page agreeing user for user through a rollout, and apps still evaluating through a relay started from a signed bundle while its upstream is killed, and one change traced from the API call through the other instance's fan-out to the app that received it, followed by that app shown as stale once stopped, and the audit chain exported and verified against the signing key's public half, then failing verification after an entry is edited, removed, or edited with the whole chain rehashed. |

2,636 Vitest tests at 98.0% line coverage (the gate requires 90%), plus 13 Playwright tests.

## Benchmarks

On an Apple M4 Max with Node 22, local evaluation, with the context matching no rule (so
every clause is checked), takes:

| Case                                                | Time       |
| --------------------------------------------------- | ---------- |
| One flag, no rules                                  | 24 ns      |
| 5 rules × 3 clauses, 1k-member segment, 10% rollout | 0.54 µs    |
| 50 rules with regex, 2 prerequisites                | 45 µs      |
| All 200 typical flags for one browser request       | 114–147 µs |

The Go SDK on the same cases, on a 4-vCPU Xeon with Go 1.24, allocating nothing per
evaluation:

| Case                                                | Time   |
| --------------------------------------------------- | ------ |
| One flag, no rules                                  | 38 ns  |
| 5 rules × 3 clauses, 1k-member segment, 10% rollout | 276 ns |
| 50 rules with regex, 2 prerequisites                | 9.5 µs |
| All 200 typical flags for one browser request       | 77 µs  |

Update latency, from the API call that makes a change to each connected SSE stream receiving
it, 20 changes per run, client threads on the same machine:

| Streams | p50     | p99     | max     |
| ------- | ------- | ------- | ------- |
| 1,000   | 15.3 ms | 23.2 ms | 24.5 ms |
| 10,000  | 53.8 ms | 78.0 ms | 81.3 ms |

Recovery, from injecting a fault to each step, with two instances behind a load balancer and
40 SDKs evaluating through it; 10 rounds per fault on a 4-vCPU Xeon with Node 22 and
PostgreSQL 17, median / p95 in ms:

| Fault                                          | First accepted write | Every SDK serves the change | Every SDK ready again |
| ---------------------------------------------- | -------------------- | --------------------------- | --------------------- |
| None (baseline)                                | 42 / 154             | 42 / 157                    | never stale           |
| Every pooled Postgres connection cut           | 52 / 151             | 103 / 165                   | never stale           |
| Both LISTEN sessions cut                       | 28 / 45              | 1,015 / 1,043               | never stale           |
| One instance SIGKILLed (41–67 connections cut) | 84 / 204             | 1,038 / 1,067               | 1,003 / 1,038         |

No evaluation fell back to a default in any round. A lost LISTEN session costs the
listener's 1 s reconnect delay, and a killed instance the SDK's 0.5–1 s jittered first
reconnect.

`pnpm bench:audit` seeds 1,000,000 audit entries and times search by flag, actor, text and
dates: every query's p95 is under 3 ms against a 50 ms budget
([`bench/results/audit.json`](bench/results/audit.json)).

`pnpm bench`, `pnpm bench:go` and `pnpm bench:fanout` reproduce the first three tables;
`pnpm bench:fanout --trace` measures what exporting traces adds to the fan-out: on a server
running on AsyncContextFrame, as the image does, under 5% at 1,000 and 10,000 streams
([`bench/results/fanout-tracing.json`](bench/results/fanout-tracing.json)). `pnpm bench:faults` runs
the fault suite with 10 rounds per fault and writes recovery times to
[`bench/results/faults.json`](bench/results/faults.json); a nightly CI job runs it too and
keeps the JSON as an artifact. `pnpm bench:scale` runs the server, relays and load generators in
Docker and times changes reaching every stream through the relays; `bench/scale/local.sh` runs
the same stack as local processes. On one 4-vCPU host, a change reaches 10,000 streams through
two relays at p50 43 ms / p99 113 ms, and 50,000 streams through four relays at p50 175 ms /
p99 429 ms ([`bench/results/scale-50k.json`](bench/results/scale-50k.json)), with the server
holding one stream per relay.

## Admin screens

| Flags                                                                              | Flag on a phone                                                   |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| ![Flag list with search, status chips and badges](docs/screenshots/flags-1440.png) | ![Flag editor at 390 px](docs/screenshots/flag-targeting-390.png) |

More in [docs/screenshots](docs/screenshots), all produced by the end-to-end run.

## Docs and source

[docs/DESIGN.md](docs/DESIGN.md) covers the data model, evaluation order, the bucketing
algorithm, why there is a regex engine, how streaming resumes and fans out across instances,
client-side evaluation, sessions and CSRF, scheduled changes, exposure backpressure, failure
modes, limits and what would change to scale further. The code is laid out like this:

```text
packages/core          ruleset model, validation, evaluator, bucketing, semver, regex engine, diff
packages/conformance   JSON cases every evaluator must pass, and the runner
packages/stats         distributions, Welch's t-test, delta-method lift and the sample ratio check
packages/streaming     SSE fan-out hub shared by the server and the relay, and its HTTP helpers
packages/sdk-node      Node SDK and OpenFeature provider
packages/sdk-browser   browser SDK
packages/sdk-edge      edge SDK: fetch, Web Streams and Web Crypto only
packages/sdk-react     React provider and hooks over the browser SDK, with server-rendered bootstrap
sdk/go                 Go server SDK: evaluator ported from packages/core, streaming client, events
packages/admin-client  typed admin API client, generated from the OpenAPI document
packages/cli           the flagship command line
apps/server            Fastify server: admin API, SDK endpoints, streaming hub, scheduler, exposures
apps/relay             relay: holds SDK streams, subscribes to the server once per environment
apps/admin             React admin UI
e2e                    Playwright and axe tests
bench                  evaluation, fan-out, fault, audit search and scale benchmarks
examples               demo script, small Node apps and a webhook receiver
deploy/observability   Prometheus alert rules and Grafana dashboards, checked against /metrics by a test
```
