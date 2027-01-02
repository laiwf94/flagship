# flagship design

A flag should get the same answer wherever it is evaluated. The server, the Node SDK and the
admin UI's preview run one evaluator from one package, and a shared set of JSON cases proves
it. Evaluation never waits on the network: server SDKs hold the ruleset in memory, so a flag
check is a function call, and when the service is down apps keep working on the last ruleset
they saw, or on their own defaults if they never saw one.

Changes have to be safe to make. Edits are versioned, validated as a whole ruleset before
they commit, previewed before they are saved, and recorded with who made them. Every input
has a size limit, and no rule can make an SDK do unbounded work, regular expressions
included.

This version records first exposures and conversions for experiments but doesn't yet compute
significance, per-user overrides beyond segments, and multi-region replication. See
[Larger deployments](#larger-deployments).

## Data model

A **project** has **environments** (development, production, ...). A **flag** belongs to
a project and has a type (`boolean`, `string`, `number`, `json`) and two to twenty
**variants**, each a key and a value. Its targeting is per environment:

```text
enabled        kill switch: false means everyone gets offVariant, nothing else runs
offVariant     served when off or when a prerequisite isn't met
prerequisites  [{flag, variant}]: other flags that must be on and serve that variant
rules          [{id, clauses[], serve}]: first rule whose clauses all match wins
fallthrough    the default rule: one variant, or a percentage rollout
```

A **segment** is a reusable audience in one environment: an include list of context
keys, an exclude list, and rules made of attribute clauses.

What SDKs receive is a **ruleset**: one environment's flags (in the form above) and
segments, plus a version number that goes up by one with every change. The Zod schemas
in `packages/core/src/model.ts` are the single definition; the server, both SDKs and
the UI import them.

A **context** is whoever a flag is evaluated for: `{ "key": "user-42", "country": "de",
"groups": ["beta"] }`. Attributes are flat: strings, numbers, booleans, null or lists
of those. A context can also hold several kinds, such as a user, their organization and
their device, each with its own key and attributes (see [Context kinds](#context-kinds)).

## How a flag is evaluated

`evaluate(ruleset, flagKey, context)` never throws. In order:

1. Unknown flag, or a context that is neither a flat context with a non-empty string `key`
   nor a valid multi-kind context: reason `ERROR` with a code; the caller uses its own
   default.
2. Kill switch off: `offVariant`, reason `DISABLED`.
3. Each prerequisite is evaluated recursively. It is met only if that flag is **on** and
   serves the required variant; a disabled flag whose off variant happens to match does
   not count. Unmet: `offVariant`, reason `PREREQUISITE_FAILED`.
4. Rules top to bottom; all clauses of a rule must match. First match: reason
   `TARGETING_MATCH` with the rule id.
5. The default rule: `DEFAULT` for a fixed variant, `SPLIT` for a rollout.

Reason names follow the OpenFeature specification so the provider can pass them through.

## Context kinds

Real products target more than people: a rule may be about the company a user belongs to, a
rollout may need everyone in one company to get the same variant, and a device has attributes
of its own. A context can hold several **kinds**, each with its own key and attributes:

```json
{
  "kind": "multi",
  "user": { "key": "user-42", "role": "admin" },
  "organization": { "key": "acme", "plan": "enterprise", "seats": 250 },
  "device": { "key": "d-9", "os": "ios" }
}
```

A context is multi-kind exactly when its `kind` is `"multi"` and it has no `key`. Every context
that worked before has a string `key`, so it is read as it always was: a flat context is a
context of kind `user`, and one that sends an attribute named `kind`, even `"multi"`, keeps it
as an attribute. A single context of another kind is a multi-kind context with one kind. Kind
names are lower-case letters, digits, `_` and `-`, start with a letter, are at most 64
characters and are not `kind`, `key` or `multi`; a context holds 1 to 10 kinds, each with a
non-empty string key. Anything else is `INVALID_CONTEXT`, and the evaluate endpoint answers
`400` with the path of the problem (`context.organization.key`).

Rules and rollouts name the kind they read, and default to `user`, so every existing ruleset
means what it meant:

```text
clause   { "contextKind": "organization", "attribute": "plan", "operator": "in", "values": ["enterprise"] }
rollout  { "contextKind": "organization", "variants": [{ "variant": "on", "weight": 10000 }, ...] }
```

- An attribute clause reads the attribute from its kind. `key` is an attribute of every kind,
  so `organization.key equals acme` is a clause like any other. A context without the kind is
  missing the attribute, and a missing attribute never matches, negated or not: "device os is
  not ios" says nothing about a context with no device.
- A rollout hashes the key of its kind, or its `bucketBy` attribute of that kind, so a rollout
  by `organization` keeps every user of a company together. A context without the kind gets
  the last bucket (99,999), so it lands on the last variant with any weight: with
  `[on: p, off: 100% - p]` it stays off until the rollout reaches 100%, and raising `p` never
  moves it before then. A rollout plan names its kind once and writes it into every step.
- A segment's include and exclude lists hold keys of the segment's `contextKind`, `user` when
  it names none: `{ "key": "pilot-orgs", "contextKind": "organization", "included": ["acme"] }`
  lists companies. A context without that kind is on neither list, and a flat context's key is
  never read as an organization's. Exclusion still wins over inclusion and over the rules.
  Segment rules are attribute clauses and name their own kinds, so a segment of "enterprise
  organizations" is a segment rule on `organization.plan`, whatever kind its lists hold.
- The server keeps a segment's kind in `segments.context_kind` (migration 028, `user` for every
  segment written before it, with the same check on names as the evaluator). The segment API,
  change requests, history, export and import, the CLI (`flagship segment update --kind`) and
  the admin segment editor carry it as `contextKind`, and leave it out for `user`: a user
  segment's ruleset entry, checksum and history read exactly as before. A change request
  merges the kind as one value, and conflicts at `contextKind` when one side changes the kind
  and the other changes the lists, since those keys were written for the old kind.

Exposure and conversion events identify a context by one string, so experiment results can
match a conversion with the exposure of the same context. For a flat context, and for a
multi-kind context that holds only a user, it is the user key, as it always was. Otherwise it
is the kinds in sorted order as `kind:key`, with `%` and `:` in keys escaped as `%25` and
`%3A`, joined by `:`: `organization:acme:user:user-42`. Every SDK computes it the same way
(`canonicalContextKey` in `packages/core/src/context.ts`, `CanonicalContextKey` in Go,
`contextKey` in the browser SDK), and a page bootstrapped by the Node SDK carries it as its
`contextKey`.

The kinds are read in `packages/core/src/context.ts`, which has no zod, so the edge SDK
carries it: 475 bytes gzipped, from 18,887 to 19,362 bytes of its 20 KB budget. The Go SDK reads
a context once per evaluation into the kind lookups the clauses use (`sdk/go/context.go`). The
`contexts` conformance case covers clauses, rollouts and segment rules by kind through every
SDK and the evaluate endpoint, and the Go port is checked against generated rulesets with
clauses and splits by kind, generated multi-kind contexts, odd ones evaluation refuses, and
canonical keys.

## Private attributes and the context catalog

The rule builder should offer the kinds and attributes apps really send, so SDKs report what
they evaluate: each kind, each attribute's name and the types its values had (`string`,
`number`, `boolean`, `list`), and up to five sample values. That is the first thing that
sends context attributes out of an app, so it is also where **private attributes** are
honoured. A kind lists its own, and an SDK can add more for every kind or make them all private:

```ts
flags.boolVariation(
  'new-checkout',
  {
    kind: 'multi',
    user: { key: 'u-42', email: 'ana@example.com', plan: 'pro', privateAttributes: ['email'] },
    organization: { key: 'acme', seats: 250 },
  },
  false,
);

new FlagshipClient({ sdkKey, baseUrl, privateAttributes: ['phone'] }); // or allAttributesPrivate: true
```

- A private attribute is reported by name and type, never a value, so the rule builder can
  still offer it. `key` is never private, since events already identify a context by it, and
  its values are never sampled either: a few user ids are no use for building rules.
- Once any context marks an attribute private, the SDK forgets the samples it held for it and
  takes no more, and the server does the same once any SDK reports it private: it empties the
  stored samples and never stores one again (a check on `context_attributes` holds it to
  that). Marking a field private on some contexts is enough, and the safe outcome wins when
  two apps disagree.
- `privateAttributes` is still an attribute to evaluation, which reads contexts exactly as it
  did, but is never reported as one.
- Only strings of 1 to 64 characters, finite numbers and booleans are sampled; a list
  attribute's items are sampled one by one. A longer string is left out, not cut.
- Evaluation requests from the browser SDK still carry the whole context: the server needs
  the attributes to evaluate, and it keeps none of them.

**Collecting.** `ContextCatalog` in `packages/core/src/catalog.ts` has no zod, so
`@flagship/core/evaluator` exports it and the edge SDK carries it. `observe(context)` runs on evaluations, `track()` and `bootstrap()`, but reads
at most 100 contexts between two reports, so a busy service spends nothing measurable on it;
what it misses one round it sees in the next. It holds at most 20 kinds and 100 attributes
per kind, five samples each, and counts what the bounds leave out (`dropped`). It remembers
what the server already has, so a report holds only what is new: an attribute seen for the
first time, a new type or new samples. A report carries at most 250 attributes and 128 KiB
of JSON (counted in UTF-8, escapes included), half the server's 256 KiB body limit, and the
rest wait for the next one. Once a day an SDK offers everything again, so the server can tell
what is still in use.

**Sending.** Every SDK sends reports to `POST /sdk/v1/contexts`, with a server or client key
(`?key=` too, like events):

- The **Node SDK** observes contexts on evaluations, `track()` and `bootstrap()`, and sends a
  report with each events flush (every 10 s).
- The **edge SDK** observes contexts on a scope's evaluations and `track()`. An isolate has no
  timer it can trust, so a report rides on a request, as heartbeats do: a scope that ends at
  least a minute after the last report sends what is new through `waitUntil`, along with its
  events. The catalog costs the bundle 1,071 bytes gzipped, from 19,366 to 20,437 bytes of
  its 20,480-byte budget. To fit, `ContextCatalog` was rewritten without changing what it
  reports: samples are an array compared by strict equality rather than a map keyed by type
  and value, report sizes are counted with `TextEncoder`, the limits are plain constants a
  bundler inlines, and the edge client's three POSTs (heartbeats, events, catalog) share one
  helper.
- The **browser SDK** has one context at a time, so it observes the context it is created
  with and each one `identify()` is given. Reports go with the events flush, and by
  `sendBeacon` (as `text/plain`, with the key in the query string) when the page is hidden or
  the client closes. A beacon has no answer: one the browser queued counts as sent, one it
  refused stays pending. The browser SDK has no dependencies, so `catalog.ts` there repeats
  the collector, and a property test drives it and the core one through the same random
  contexts, reports, deliveries and resends, failing on the first report that differs.
- The **Go SDK** ports `ContextCatalog` to `sdk/go/catalog.go`. It observes contexts on
  every variation and `Track`, and sends a report after each events flush (every 10 s, and at
  `Close`), even while events wait out a backoff. Options are `PrivateAttributes`,
  `AllAttributesPrivate` and `DisableContextCatalog` in `Config`. A Go map has no order, so it
  reads a context's kinds and attributes sorted, where the TypeScript catalog reads them in
  insertion order; given contexts whose keys are in sorted order, the two produce the same
  reports byte for byte. `goSdk.test.ts` checks exactly that on about 400 generated sequences of
  observations, reports, late and missing answers and resends, plus sequences that reach every
  bound (kinds, attributes per kind, attributes and bytes per report). Reports are written as
  `JSON.stringify` writes them, not by `encoding/json`, which escapes `<`, `>`, `&`, U+2028 and
  U+2029, so sizes are counted the same on both sides. Once a round's 100 contexts are read,
  a variation checks one atomic flag and takes no lock: `BenchmarkVariation` went from 84 to
  87 ns for a boolean flag, still without allocating.

A report looks like this:

```json
{
  "kinds": [
    {
      "kind": "user",
      "attributes": [
        { "name": "key", "types": ["string"] },
        { "name": "plan", "types": ["string"], "samples": ["pro", "free"] },
        { "name": "email", "types": ["string"], "private": true }
      ]
    }
  ]
}
```

The server answers `202 {"accepted": n}`. A report it can't take now (`429` with `Retry-After`,
`5xx`, the network) stays pending and goes with the next flush; one it refuses otherwise
would be refused again, so it is dropped with a warning. A server without the endpoint
(`404`) turns reporting off for the client's life. The edge SDK waits at least the
`Retry-After` of a `429` or `5xx` before its next report; the Node and browser SDKs send no
report until then. `sendContextCatalog: false` turns reporting off in every SDK, and offline
clients never send. The relay checks a report against the server's schema
(`catalogReportSchema`, shared from `@flagship/core`) and passes it on under the SDK's key,
answering `503` while the upstream is unreachable; it buffers nothing, since the SDK keeps
the report.

**Storing.** `ContextCatalogQueue` merges reports in memory per (environment, kind,
attribute), sharing `FLAGSHIP_EVENTS_QUEUE_LIMIT` and `FLAGSHIP_EVENTS_FLUSH_MS` with the event
queues: a thousand SDKs reporting the same attributes write one row each. A report that
would pass the bound is refused whole with `429`. Each flush upserts into
`context_attributes` (migration 029) in key order: types are unioned, samples keep the ten
oldest distinct values, `private` once set stays set and empties them, and `last_seen_at`
only moves forward. An environment holds at most 1,000 attributes across kinds; ones it has
are always updated, and new ones past the bound are left out and counted (two servers
flushing new attributes for one environment at once can pass it by one flush). Attributes
nobody has reported for 30 days are deleted hourly, 5,000 at a time.

**Reading.** `GET /api/projects/:p/environments/:e/context-catalog` (`projects:read`) lists the
kinds, `user` first, then each kind's attributes, `key` first, with their types, samples,
whether they are private, and when they were first and last seen. Reports this server holds
but has not written are merged in, so an attribute shows up as soon as an SDK reports it.
Metrics: `flagship_context_catalog_attributes_total{result}` (`accepted`, `refused`,
`dropped`), `flagship_context_catalog_queue_entries`, and flushes in
`flagship_ingest_flush_duration_seconds{queue="context_catalog"}`.

## Targeting rules

| Operator                             | Matches when                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `equals`, `in`                       | the attribute equals the value / one of the values, same type (no coercion)                                                          |
| `contains`, `startsWith`, `endsWith` | string tests                                                                                                                         |
| `matches`                            | the pattern finds a match (see [Regex safety](#regex-safety))                                                                        |
| `lt`, `lte`, `gt`, `gte`             | number comparisons                                                                                                                   |
| `semverEq`, `semverLt`, `semverGt`   | Semantic Versioning 2.0.0 precedence, pre-releases included; `2` and `2.1` are read as `2.0.0` and `2.1.0`, a leading `v` is ignored |
| `before`, `after`                    | the attribute's instant is strictly earlier / later than the value's (see [Dates](#dates))                                           |
| `inWindow`                           | the attribute's instant falls in a weekly window in the clause's time zone (see [Recurring windows](#recurring-windows))             |
| `inSegment`                          | the context is in any of the listed segments                                                                                         |

A list attribute matches if any element does. A **missing or null attribute never
matches, even when the clause is negated**: "country is not US" says nothing about
someone whose country we don't know, and treating them as a match would quietly widen
a rollout to every context that forgot to send the attribute. Type mismatches (a
number operator on a string) are no match, not an error.

Segment membership checks the exclude list first, then the include list, then the
segment's rules. Exclusion wins over everything because it is the explicit "never this
person" an operator reaches for. Include and exclude lists are indexed into sets the first
time a segment object is evaluated, so a 10,000-member segment costs a hash lookup.

### Dates

`before` and `after` take one RFC 3339 timestamp, such as `2027-01-04T09:00:00Z` or
`2027-01-04T10:00:00+01:00`, and compare instants, so the offset either side is written in
doesn't matter. The attribute can be an RFC 3339 string or a number of milliseconds since the
epoch, compared as it is. A context can send `now` to target by the time of the request,
which keeps evaluation a pure function of the ruleset and the context.

Every SDK reads timestamps with the same hand-written parser in `packages/core/src/time.ts`,
ported line for line to `sdk/go/time.go`, rather than `Date.parse` or `time.Parse`, which
accept more and differ between engines. A timestamp has a four-digit year and two-digit
fields, each in range for its month and year (no 30 February, no leap second); `T`, `t` or a
space between date and time; an optional fraction of 1 to 9 digits, cut to milliseconds; and
`Z`, `z` or a `+hh:mm` / `-hh:mm` offset. Anything else, a bare date included, is not a
timestamp: a clause value that isn't one is rejected on write, and an attribute that isn't
one is no match. The instant is computed in integers from the civil date, so both SDKs get
the same number for the year 0000 as for 2027.

### Recurring windows

`inWindow` matches an instant (the same attribute values as `before` and `after`) that falls in
any of the clause's weekly windows, read on the wall clock of the clause's time zone:

```json
{
  "attribute": "now",
  "operator": "inWindow",
  "values": ["mon-fri 09:00-17:00", "sat 10:00-14:00"],
  "zone": { "name": "Europe/Berlin", "rule": "CET-1CEST,M3.5.0,M10.5.0/3" }
}
```

A window is lower-case weekdays and ranges (`mon-fri`, `fri-mon` wraps), a space, and a start
and an end as `hh:mm`. One that ends before it starts runs past midnight and belongs to the
day it starts on, so `fri,sat 22:00-02:00` covers Friday and Saturday nights. `24:00` is only
an end. Local time is the zone's clock at that instant, so in the hour clocks go back a
window is checked twice and in the hour they skip it is never checked, which is what someone
reading a wall clock in that city would see.

**Zone rules travel with the clause.** Evaluating local time needs the zone's offsets, and the
whole tz database does not fit the edge SDK: its 598 zone and link names alone take 3.3 KB
gzipped, nearly all of the 3.4 KB the bundle had left. So a window clause carries the rules of the one zone it
names. `zone.rule` is a POSIX TZ string as RFC 8536 writes it in the footer of a TZif file,
which describes the current yearly rule in a few dozen bytes. Where a zone's offsets since
2020 differ from that rule, the generator appends `;` and the exceptions as
`seconds=offset,...,end`: from each instant the offset holds until the next, and the rule
applies again from `end`. Havana's 2026 decision to stay on daylight time through the winter is
one such exception; Gaza's predicted transitions up to 2086 are the longest, at 3.2 KB, under the
8 KB limit. Before 2020 the yearly rule is used, because a window is a schedule, not a history.

`packages/core/src/zones.data.ts` is generated from tzdata 2026f by `pnpm zones`
(`packages/core/test/tzif.ts` reads the compiled TZif files): it computes each zone's rule,
then checks it gives the TZif offset at every transition and every 7 hours from 2020 to 2040,
for all 598 names. The test suite also compares every rule with Node's Intl data from 2021 to
2030 (only Havana differs, as Node's ICU still has tzdata 2026e) and regenerates the table when
the machine's zoneinfo is the same release. `zoneRule(name)` and `clauseZone(name)` look a zone
up for the server, the admin UI and the CLI; the evaluator never imports the table. The cost to
the edge bundle is the evaluator itself: 1.7 KB gzipped, from 17,112 to 18,887 bytes.

A zone's rules are copied when the clause is written, so a later tzdata release reaches a
clause when it is next saved with the new table's rule. Both SDKs parse the rule and the
windows with the same hand-written code (`packages/core/src/window.ts`, `sdk/go/window.go`), in
integer seconds, and instants beyond what a JavaScript `Date` holds (±8.64e15 ms) never match.
A clause with `zone` on any other operator, an `inWindow` clause without one, a rule that does
not parse and a window that does not parse are all rejected on write.

### Large segments

Include lists in the ruleset stop at 10,000 keys, because every SDK holds and checksums the
whole ruleset. A segment of up to 1,000,000 keys keeps them outside it, in a membership file
that `packages/core/src/bigsegment.ts` writes and reads and `sdk/go/bigsegment.go` reads. A
segment names its file by SHA-256 in `memberFile`, so the ruleset checksum covers which file it
is, and the file's bytes are checked against the hash. The server stores and serves the files,
the relay passes them through and keeps them, and the Node and Go SDKs fetch them when a
ruleset names a new one; the rest comes next (see below).

```text
0   "FSBS"                 magic
4   1                      version
5   0 0 0                  reserved
8   uint32 n               number of member hashes
12  uint32                 MurmurHash3 of bytes 16 onwards, seeded with n
16  n × uint64             member hashes, strictly ascending
```

Numbers are big-endian. A member hash is MurmurHash3 (x86, 32-bit, the same function as
bucketing) of the key's UTF-8 bytes, seeded with `bsg1` for the high half and `bsg2` for the low
half. A million keys take 8 MB whatever their length, and the chance that a given non-member
collides with one of them is n / 2^64, about 1 in 18 trillion. Keys themselves never leave the
server, so a file says who is in a segment only to someone who already has a candidate key.

`BigSegmentBuilder` reads an upload as newline-separated keys in chunks of any size, as they
arrive. It drops a trailing `\r`, skips blank lines and trims nothing else. It holds 8 bytes per key
and at most one partial line, and stops at the first problem with its line number: a key longer
than 256 UTF-16 units (`KEY_TOO_LONG`, raised as soon as a partial line passes 769 bytes, so an
endless line is never held), bytes that are not well-formed UTF-8 (`INVALID_UTF8`), or a
1,000,001st key, duplicates counted (`TOO_MANY_KEYS`). `finish` sorts the hashes as 64-bit
numbers in place, drops duplicates and writes the file.

`parseBigSegment` checks the header, the length, the checksum and the order, in that order, and
throws `BigSegmentError` with the first failing code (`TRUNCATED`, `BAD_MAGIC`,
`UNSUPPORTED_VERSION`, `BAD_HEADER`, `TOO_MANY_KEYS`, `LENGTH_MISMATCH`, `CHECKSUM_MISMATCH`,
`NOT_SORTED`). Lookups then binary-search the file's bytes in place, so a parsed segment costs
its file and nothing more. Empty keys and keys over the length limit are never members. A
lookup encodes the key into a reused buffer and hashes both halves in one pass, because a
block's mixed value does not depend on the seed, so it allocates nothing.

`goSdk.test.ts` builds 150 files from generated keys (lone surrogates and keys at and over the
length limit among them), one of 20,000 keys and 13 damaged ones. The Go reader must report
the same error code, size and checksum for each, and answer every one of about 5,000 lookups the
same way. On the development container a 1,000,000-key file builds from 11.9 MB of lines in
about 0.2 s and parses in 23 ms. A lookup takes about 0.4 µs in Node and 182 ns with no
allocations in Go (`BenchmarkBigSegmentHas`).

**Evaluation.** A file's keys are included like the include list's: of the segment's context
kind, after the exclude list, which still wins, and before the rules. An SDK that has checked a
file's hash and parsed it gives it to the segment object with `attachMemberFile(segment, file)`
(`attachMemberFile` on the segment in Go), the way the member sets are indexed once per segment
object, so `evaluate` keeps its arguments and costs a segment without a file nothing. Until a
file is attached it includes nobody, and the lists and rules still apply. A patch replaces the
segment object, so the file must be attached to the new one. The edge SDK pays for this in its
bundle, the `memberFile` check in the zod-free validator and one lookup in `inSegment`: 20 bytes
gzipped after two small simplifications in the client and the delta code, 20,464 of 20,480. The
generated rulesets of the evaluation property test and the Go vectors name two files, one held
and one not, and both SDKs must give the same answers as the reference model.

**On the server.** `PUT /api/projects/:p/environments/:e/segments/:s/members?version=` takes the
keys as `text/plain` (or `application/octet-stream`) lines. The body reaches the handler as the
request stream and goes through `BigSegmentBuilder` as it arrives, so the server holds 8 bytes
per key and never the keys; `FLAGSHIP_SEGMENT_UPLOAD_MAX_MB` (256) caps the body. The version is
checked before the body is read and again under the environment lock. The file goes into
`segment_files`, once per environment under its hash, and the segment's `member_file` points at
it, as a new segment version: a change for SDKs and an audit entry
(`segment.members.upload`, with the old and new hash and key count). Uploading the same keys
again changes nothing. `DELETE .../members?version=` stops naming a file
(`segment.members.remove`). Every other segment edit, change request and restore keeps the file:
it is not part of the content those compare and write, and a foreign key keeps a named file
stored. Like other direct segment writes these are refused in protected environments. A bad line
is a `400` whose details name the builder's code and the line.

`GET /sdk/v1/segment-files/:sha256` serves a file that the key's environment holds (server keys
only), with the hash as its ETag and `cache-control: private, max-age=31536000, immutable`: a
hash names one set of bytes for good. An hourly housekeeping turn deletes files no segment names
once they are a day old and the environment has had no segment change for a day, so an SDK
still on an older ruleset can fetch the file it names.

**In the relay.** `GET /sdk/v1/segment-files/:sha256` on the relay answers like the server's
(server keys only, the same ETag and cache headers, `304` for a matching `If-None-Match`).
`apps/relay/src/segmentFiles.ts` keeps files by hash, least recently used first out, within
`FLAGSHIP_RELAY_SEGMENT_FILE_CACHE_MB` (64 MB, eight files of a million keys; 0 keeps none and
passes every request through). Bytes are checked against the hash before they are passed on or
kept, and a body longer than a million-key file is cut off as it arrives. A held file is served
only to SDKs of an environment the upstream has said holds it: another environment's key costs
one conditional request, which the server answers with `304` or `404`. Concurrent requests for
the same file and environment share one upstream request. Whenever a followed ruleset changes,
the relay fetches the files it names that it does not hold, with the key its feed subscribes
with, so SDKs that swap to the ruleset, or start while the upstream is down, find them in
memory. Without the file and without the upstream an SDK gets `503`. Signed offline bundles
carry no files. `/metrics` counts requests by result
(`flagship_relay_segment_files_total{result="cached|fetched|missing|failed"}`) and the bytes held
(`flagship_relay_segment_file_cache_bytes`).

**In the Node SDK.** The client keeps two rulesets: the one in use, which every evaluation reads,
and the newest verified one, which patches and deltas apply to and whose checksum `checksum`
reports. A new ruleset from the stream, a poll or a delta goes into use once every file it names
is held: each missing one is fetched from `/sdk/v1/segment-files/:sha256`, refused unless its
bytes match the hash and parse, and attached to the new segment objects before the swap, so
nobody drops out of a segment while its new file downloads. Patches that arrive meanwhile
apply on top of the waiting ruleset, and one `change` event then names everything that changed.
A file that can't be had is retried with the reconnect backoff (and reported as a
`SegmentFileError` on `error`) for as long as a ruleset names it. After `segmentFileWaitMs`
(10 s) the ruleset goes into use without the files still missing, which include nobody until
they arrive, when they are attached in place with a `change` event for their segments; later
rulesets no longer wait for them. Files no ruleset in use or waiting names are dropped. Offline
the client fetches nothing, and a file a saved ruleset names includes nobody.

**In the Go SDK.** The client works the same way. `latest`, the newest verified ruleset, is
what stream batches and polled deltas apply to and what `Checksum()` reports; the snapshot
evaluations read is the one in use, and `Version()`, `Ruleset()` and heartbeats report that one.
A file is fetched by its own goroutine with `RequestTimeout`, refused unless it is at most a
million-key file, its bytes match the hash and it parses, and retried with the reconnect backoff
(each failure a `*SegmentFileError`, or an `*AuthError` for `401` and `403`, on `OnError`) for as
long as a ruleset names it. A stream read never waits for a file: the batch is installed as
`latest` and goes into use when its files are held, or after `SegmentFileWait` (10 s) without the
missing ones. Evaluations read segments without locks, so a file is never attached to a segment
object that may already be shared: the swap, and a late file for the ruleset in use, put a copy
of the ruleset with copies of the segments that gain the file, and a late file comes with an
`OnChange` call naming its segments. Change listeners can therefore also run on a fetching
goroutine. `Close` stops the fetches and waits for them. `SegmentFiles()` counts the files
attached. Ten tests on the fake server cover the first ruleset, a segment patch waiting while a
flag patch stacks on top, a held file reused, polled deltas and snapshots, a hash mismatch and a
`503` retried, refusals (`403`, too large, not a membership file), the wait running out with a
late file, dropping a file no ruleset names, `Close` during a fetch, and evaluations racing file
swaps under `-race`.

**Still to come.** What the edge SDK does with a segment it cannot hold; the server's own
evaluation (`/sdk/v1/evaluate`, explanations and previews) reading files; uploads
through change requests, export and import, the CLI and the admin segment editor.

## Sticky percentage rollouts

A percentage rollout must give each context the same variant on every server and SDK,
and growing it from 10% to 50% must not move anyone out of the 10%.

```text
bucket = murmur3_x86_32(utf8(salt + ":" + value)) mod 100,000
```

`value` is the context key, or the attribute named by `bucketBy` (for example `org`, so
everyone in a company gets the same variant), of the rollout's context kind (`user` unless it
names another; see [Context kinds](#context-kinds)). A missing `bucketBy` attribute falls back
to the key rather than to a fixed bucket. A fixed bucket would put every context without
the attribute into the first variant.

Variants take cumulative ranges in the order they are declared: with `[on: p, off: 100% - p]`
a context is on exactly when `bucket < p`, so raising `p` only adds contexts. The flag's
`salt` defaults to its key, which makes two flags at 50% split users independently
(checked: the overlap of two 50% flags over 100k users is 25% within one point).

MurmurHash3 is the hash Unleash uses for the same job and is simple to reproduce in any
language; it needs no async API, so the browser preview runs it synchronously. The modulo
has a bias of 67,296 buckets getting one extra hash value in about 42,950, a relative
skew of 2.3e-5, which no rollout can observe. Weights are integers out of 100,000, so
the smallest step is 0.001%.

The tests use published MurmurHash3 vectors, a property test against a BigInt reference
implementation on arbitrary Unicode (lone surrogates included, since UTF-8 is encoded by
hand to match `TextEncoder`), stickiness for random keys and percentages, and a
distribution test over 100k keys. Pinned bucket outcomes in the conformance suite make
any other implementation prove it hashes the same way.

## Regex safety

`matches` patterns are typed into the UI and then run in every SDK on every evaluation.
JavaScript's `RegExp` backtracks, so `(a+)+$` on thirty `a`s and a `!` takes minutes.
Recognising dangerous patterns is a losing game (`(a|a)*`, `\w*\w*\w*` and friends), so
the core has its own small engine instead, following Russ Cox's description of RE2: the
pattern compiles to a Thompson NFA and a Pike VM runs it, keeping a set of states per
input position. Cost is O(input × program), with both bounded:

| Bound                    | Value                                         |
| ------------------------ | --------------------------------------------- |
| Pattern length           | 256 characters                                |
| Repeat counts in `{m,n}` | ≤ 100                                         |
| Compiled program         | ≤ 4,000 instructions                          |
| Input length             | 1,024 UTF-16 units; longer inputs never match |

Supported: literals, `.`, `^`, `$`, `|`, groups, classes and ranges, `\d \w \s` and their
negations, `* + ? {m,n}`. Backreferences, lookaround, word boundaries and flags are
rejected with a position, at validation time, so the UI shows the problem at the field.
Matching works on code points, like `RegExp` with the `u` flag. A property test runs 5,000
random patterns from the supported subset against `RegExp` and requires identical results;
the catastrophic patterns above run against a 1 KB input in well under a millisecond.

The cost shows in the benchmark: fifty regex clauses are most of the 45 µs "large" case.
That is fine for a worst case, and it can never turn into minutes.

## Prerequisites

Prerequisites form a graph across flags. Validation rejects cycles (reporting the cycle,
for example `a -> b -> c -> a`) and chains longer than ten flags. The evaluator also keeps
the chain it is on and refuses to recurse into a flag already on it or past ten levels,
returning `PREREQUISITE_CYCLE`, so a ruleset that somehow skipped validation still
cannot loop.

## Storage and the write path

PostgreSQL through Kysely, with typed tables and migrations in code. Thirty-five tables; the
interesting ones:

| Table                                                                               | Holds                                                                  |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `flags`                                                                             | per-project definition, variants (JSONB), metadata `version`           |
| `flag_configs`                                                                      | per-environment targeting (JSONB rules) with its own `version`         |
| `segments`                                                                          | per-environment, with `version`                                        |
| `environments`                                                                      | `ruleset_version`, bumped on every change; `required_approvals`        |
| `ruleset_changes`                                                                   | one row per version: kind, key, new value (or null), ruleset checksum  |
| `ruleset_snapshots`, `ruleset_deltas`                                               | built snapshots and deltas per version, gzip and brotli, never updated |
| `audit_log`                                                                         | actor, action, before and after JSON; doubles as the event log         |
| `audit_chain`, `audit_checkpoints`                                                  | the audit chain's head, and its signed daily checkpoints               |
| `event_consumers`                                                                   | each durable event consumer's position                                 |
| `login_attempts`                                                                    | recent sign-in attempts per email and per address, shared by instances |
| `oidc_logins`                                                                       | single sign-on in progress: state hash, PKCE verifier, nonce, 10 min   |
| `change_requests`, `change_request_reviews`                                         | proposed targeting or segment with its base, and each review           |
| `experiment_exposures`, `conversion_events`                                         | first exposure per context and flag; raw conversions, one per SDK id   |
| `scheduled_changes`, `exposure_counts`, `sessions`, `api_keys`, `users`, `projects` |                                                                        |

Every write follows the same shape inside one transaction:

1. Lock the affected `environments` rows, **in id order**, so two writers touching
   overlapping environments can't deadlock. This also serialises writes per
   environment, which keeps ruleset versions gapless.
2. Lock the flag or segment row and compare its version (see below). Targeting edits take
   the flag row in share mode, so edits to two environments of one flag run side by side,
   while a metadata edit waits for them and they wait for it.
3. Load the environment's current ruleset, apply the change, and run the full
   `validateRuleset`. This is what catches a removed variant that a prerequisite still
   names, a deleted segment a rule still uses, or a new cycle.
4. Write, bump `ruleset_version`, read the environment's ruleset back, insert the
   `ruleset_changes` row with the entry's value and the ruleset's checksum taken from that
   read, write the audit entry (which is also the change's event, see below), and
   `pg_notify`. The patch value comes from the read, not from the code that made the change,
   so a patch can never disagree with a snapshot.

Because NOTIFY is delivered at commit, listeners never hear about a change that rolled
back. `ruleset_changes` keeps the last 1,000 versions per environment
(`FLAGSHIP_CHANGE_RETENTION`).

## The internal event bus

Parts of the server that react to changes, such as webhooks and guarded rollouts, hear
about them from an event bus (`apps/server/src/events.ts`), and the event log is the audit
log. Every change already writes an audit entry inside its own transaction, so an event
exists exactly when the change committed: never for one that rolled back, and never missing
for one that didn't. An event carries the entry: action, target, project and environment,
actor, reason and link, and the before and after JSON.

Each audit entry records the id of the transaction that wrote it (an `xid8` column defaulting
to `pg_current_xact_id()`), and a statement trigger on `audit_log` runs `pg_notify` on
`flagship_events`, which Postgres delivers at commit. The instance's existing LISTEN
connection, the one the stream hub uses, also listens on that channel, so the bus costs no
extra connection. A poll every 5 seconds covers notifications lost while that connection was
down, and a reconnect wakes the bus at once. When a read finds committed events waiting behind
an older transaction that is still running (below), the bus reads again after 25 ms, backing
off to the poll interval, rather than waiting for the next notification.

Reading in entry id order would lose events: ids are handed out when a row is inserted, so a
transaction can take id 41, commit after the one that took id 42, and a reader that has
moved past 42 never sees 41. Readers instead take entries in (transaction id, entry id)
order, only from transactions older than `pg_snapshot_xmin(pg_current_snapshot())`, the
oldest transaction still running. Every transaction below that has finished, and every new
one gets a larger id, so nothing can appear behind a reader's position. A partial index on
`(tx, id)` serves the read. The price is that a long-running transaction holds back every
event committed after it started until it ends; nothing is lost. The horizon covers every
transaction on the Postgres server, in any database, so a long one elsewhere on a shared
server delays events too. Entries written before
migration 014 had no transaction id; migration 027 gives them the lowest one, so the audit chain
links them first, and every other consumer is already past them.

There are two kinds of handler:

- **Live** handlers (`events.on`) run on every instance, in order, for events from the head
  at the time they registered. One that throws is logged and the others still run.
- **Durable** consumers (`events.consume(name, handler)`) keep their position in
  `event_consumers`. Each batch is handled inside the transaction that advances the position,
  holding that row with `FOR UPDATE SKIP LOCKED`, so whatever the handler writes (a webhook
  outbox row, say) commits together with the new position. Any number of instances can run
  the same consumer and each event is handled exactly once (the test races three instances
  over 60 events with a primary key that would reject a duplicate). A handler that throws
  rolls back and gets the same batch again on the next round. A consumer seen for the first
  time starts at the current head rather than replaying history.

Migrations run at start under Kysely's Postgres migrator, which takes an advisory lock;
the test starts three migrators at once on an empty database.

## Webhooks

A webhook sends a project's change events to an HTTP endpoint (`services/webhooks.ts`). It
can be limited to one environment, in which case events without an environment (flag
creation, say) don't reach it, and to action patterns: `*`, an exact action such as
`flag.kill_switch`, or a prefix such as `flag.*`. Only admins manage webhooks, at most 50 per
project, since they send change details off the server.

**Secrets.** The server generates each signing secret (`whsec_` and 32 random bytes), returns
it once, and stores it sealed with AES-256-GCM under `FLAGSHIP_SECRET_KEY` (32 bytes, base64;
`secretbox.ts`). A sealed value is a version byte, a fresh 12-byte IV, the tag and the
ciphertext, and the webhook's id is the additional authenticated data, so a value copied
into another row doesn't open. A key id stored next to it (16 hex characters of a hash of the
key) says which key sealed it, so a changed or missing key is reported as that. Without the
setting, creating a webhook answers `409 failed_precondition`. Audit entries carry the URL
with its query string hidden and never the secret. Rotating replaces the secret and keeps the
old one signing for 24 hours, so a receiver can switch without dropping a delivery.

**Outbox.** The `webhooks` consumer on the event bus writes one row in `webhook_deliveries`
per event and matching enabled webhook, with the payload, inside the transaction that
advances the consumer: a committed change gets exactly one delivery per webhook and a
rolled-back one gets none. It then sends a NOTIFY on `flagship_webhooks`, which wakes the
worker on every instance. A payload over 256 KiB leaves out `before` and `after` and says
`"truncated": true`.

**Delivery.** A worker on each instance claims due rows with `FOR UPDATE SKIP LOCKED`,
counting the attempt and moving `next_attempt_at` past the attempt's deadline: that is the
lease, so a delivery whose instance died comes due again 30 seconds after its deadline and
nothing else is needed to recover it. Up to `FLAGSHIP_WEBHOOK_CONCURRENCY` (8) attempts run
at once on keep-alive connections. Each POST carries:

| Header               | Value                                                                        |
| -------------------- | ---------------------------------------------------------------------------- |
| `Flagship-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, one `v1` per secret |
| `Flagship-Delivery`  | the delivery id, the same on every retry                                     |
| `Flagship-Event`     | the action, such as `flag.kill_switch`                                       |
| `Flagship-Attempt`   | 1, 2, ...                                                                    |

The body is `{id, type, createdAt, project, environment, target, actor, reason, link, before,
after}`, where `id` (`evt_<n>`) is the same for every webhook that gets the event. Each
attempt is signed at the time it is sent, so receivers can refuse old timestamps.

An attempt succeeds on a 2xx. It has one deadline, `FLAGSHIP_WEBHOOK_TIMEOUT_MS` (10
seconds), for connecting, sending and reading the response. Redirects are not followed. At
most 64 KiB of the response is read before the connection is closed, and its first 1 KiB is
kept. Anything else (a refused connection, the deadline, a cut-off response, a 3xx, 4xx or
5xx) is retried after 10 s, 30 s, 1 min, 5 min, 15 min, 30 min and then hourly, each ±10%,
or after the `Retry-After` of a 429 or 503 if that is longer (capped at an hour), until 24
hours after the event: about 30 attempts. Then the delivery is marked failed. Every attempt
goes in `webhook_attempts` with its status, error, duration and response excerpt, and a
result arriving for an attempt whose lease another instance already took over changes
nothing. Disabling a webhook marks its pending deliveries failed; deleting it removes them.
Finished deliveries are removed after `FLAGSHIP_WEBHOOK_RETENTION_DAYS` (30). On shutdown the
worker cuts attempts in flight short and records them as failed, so they are retried.

**Delivery log and replay.** `GET .../webhooks/:id/deliveries` lists a webhook's
deliveries newest first, filtered by `status` and `event`, keyset-paged on `(created_at, id)`
along the same index the outbox writes, so a deep page costs what the first does.
`GET .../deliveries/:d` adds the payload exactly as sent and every attempt with its status,
error, duration and response excerpt. A replay never resets a delivery: it writes a new
one with the same payload, and so the same event id for receivers that deduplicate, a fresh
24-hour retry window and `replay_of` pointing at the original, whose own record is kept.
It gets a new delivery id, starts again at attempt 1 and is signed with the current secrets
when it is sent. `POST .../deliveries/:d/replay` replays one delivery that has succeeded or
failed; a pending one is refused, since it would go out twice, and so is any replay while the
webhook is disabled, where it would never be sent. After an outage, `POST
.../webhooks/:id/replay` with `{from, to?, status?}` replays, oldest first, the deliveries
created in that window with those statuses (`failed` by default) that have no replay yet:
at most 1000 a call, with `more: true` when there are others, and asking twice sends nothing
twice. Both hold the webhook's row lock, are audited as `webhook.replay` with what they
replayed, and wake the workers.

**Verifying on the receiver.** `@flagship/node` exports `parseWebhook(rawBody, header,
secrets)` and `verifyWebhookSignature`. They take the raw body, since re-serialised JSON
won't match, and one secret or several (during a rotation). A request passes when a `v1`
matches and `t` is within five minutes of now either way (`toleranceSeconds`). The
comparison is constant-time and checks every candidate. Unknown schemes and odd `v1` values
are skipped so the format can grow, and at most eight signatures and 4 KiB of header are
looked at. A failure throws `WebhookSignatureError` with a `code`: `missing_header`,
`malformed_header`, `timestamp_out_of_range`, `no_matching_signature` or `invalid_body`.

**Private receivers (SSRF).** A webhook URL is chosen by whoever manages webhooks, and the
server makes the request, so without a check it could be pointed at the server's own
loopback, the database, a cloud metadata endpoint or anything else on the private network
(`egress.ts`). Refused: loopback, private (RFC 1918 and IPv6 unique local), link-local,
carrier-grade NAT, `0.0.0.0/8` and `::`, multicast, broadcast and reserved space,
documentation and benchmarking ranges, the IETF protocol block `2001::/23` (which includes
Teredo), and IPv6 forms that carry one of those inside them (IPv4-mapped, NAT64 `64:ff9b::/96`,
6to4 `2002::/16`). The check runs on the address being connected to, after DNS: the
delivery's sockets resolve names through the policy's own lookup, which refuses the
connection if any address the name resolves to is not allowed. So a name that pointed
somewhere public when the webhook was saved and points at `127.0.0.1` now (DNS rebinding) is
still refused. Addresses written in the URL never reach a lookup, so they are checked before
the request starts, after the URL parser has normalised spellings such as `2130706433` and
`0x7f.1`. Saving a webhook whose URL is a refused literal address, or `localhost` or a
`*.localhost` name, answers `400` with the reason; a name is only checked at delivery, where
a refusal is recorded as the attempt's error (`refusing to connect to 10.0.0.5 (resolved from
hooks.internal): a private address; list it in FLAGSHIP_WEBHOOK_ALLOWED_TARGETS to allow it`)
and retried like any other failure. A self-hosted receiver on the private network is let
through by listing it in `FLAGSHIP_WEBHOOK_ALLOWED_TARGETS`, comma-separated: an address
(`10.0.0.7`), a CIDR range (`10.20.0.0/16`, `fd00::/8`) or an exact host name
(`receiver.internal`), which is trusted whatever it resolves to. A range also matches the
IPv4-mapped form of its addresses. Since redirects are never followed, a public receiver
can't bounce a delivery inward either.

`flagship_webhook_attempts_total{result}` counts attempts as `succeeded`, `retry`, `failed`
(gave up) or `stale`, and `flagship_webhook_attempt_duration_seconds` times them.

### Receiver demo against the Docker stack

`examples/demo.sh` creates a webhook for `flag.*` in production pointing at
`examples/node-app/receiver.mjs`, which runs on the Docker host. The compose stack maps
`host.docker.internal` to the host gateway and lists that name in
`FLAGSHIP_WEBHOOK_ALLOWED_TARGETS`: the host's bridge address is private, so without the
entry every delivery would be refused, which is the SSRF rule working. The stack also sets a
fixed `FLAGSHIP_SECRET_KEY` that is for the demo only.

The receiver is the shape a real one should have. It reads the raw bytes (at most 1 MiB),
calls `parseWebhook()` with the secret the create call showed once, answers `401` with the
error code and acts on nothing when that throws, and remembers event ids so a retry or a
replay of an event it already handled is acknowledged with `204` but not acted on again.
The demo checks that:

- the secret is in the create response and not in a later read;
- a change saved on one instance reaches the receiver verified, in about 0.2 s here;
- a request signed with a made-up `v1`, and one with no signature, both get `401`;
- the delivery log has the delivery as `succeeded`, with one attempt answered `204`;
- replaying it sends a new delivery id with the same event id, which the receiver reports
  as a duplicate.

## Two people editing one flag

Every segment has a `version`, and so does every flag, twice over: `flags.version` covers
the metadata (name, description, variants, client side, archived) and
`flag_configs.version` covers the targeting in one environment. An edit names the version it
was based on; if that row has moved on, the server answers `409 version_conflict` with the
current version, and the UI explains that someone else saved and offers to reload. The test
fires three edits from the same version at once: exactly one wins.

Because the versions are separate, editing development never conflicts with editing
production, and renaming a flag never conflicts with editing its targeting. The tests start
edits to two environments and the metadata from one load, at once, and all of them land.
Splitting them does not lose safety. Whole-ruleset validation still runs on every write, so a
targeting draft that uses a variant someone has just removed is refused with the reason.

The targeting version a save sends is `environments.<env>.version` from `GET` on the flag;
the flag list gives it as `targetingVersion` for the listed environment. Migration
`003_flag_config_versions` set every environment's targeting version to the flag's version
at the time, so an editor who loaded a flag before the upgrade can still save.

SDKs see one `version` per flag in the ruleset: metadata version plus targeting version,
minus one. Each change bumps exactly one of the two by one, so the number SDKs see goes up
by one with each change that reaches that environment, and a new flag starts at 1.

The kill switch is the exception. It takes no version, because someone reaching for it
during an incident should not be asked to reload first, and flipping one boolean on top of
whatever else changed is safe. It still bumps that environment's targeting version, so an
editor with an older draft there gets a 409 instead of silently turning the flag back on.

## Streaming changes to SDKs

`GET /sdk/v1/stream` (server keys) speaks Server-Sent Events:

```text
retry: 2000

id: 41
event: put
data: {"environment":"production","version":41,"flags":{...},"segments":{...},"checksum":"d82f..."}

id: 42
event: patch
data: {"kind":"flag","key":"new-checkout","value":{...},"checksum":"df31..."}

: ping
```

When tracing is on, a patch sent by a traced fan-out also carries that fan-out span's
`traceparent` (see [Tracing](#tracing)); SDKs ignore fields they don't know.

The `id` is the ruleset version. On reconnect, the SDK (or the browser's EventSource) sends
`Last-Event-ID`; the server replays exactly the patches after it from `ruleset_changes`, or
sends a fresh `put` when some of them have been pruned or the id is from the future (a
restored database, say).

### Checksums

Versions say that an SDK has seen every change, not that it applied them right. A patch lost
in a proxy, one the SDK couldn't parse, or a bug on either side would leave it evaluating a
ruleset the server never had, with nothing to show for it. So every snapshot and every patch
carries the checksum of the whole ruleset at that version, and the SDK checks it.

The checksum is defined in `packages/core/src/checksum.ts`, with vectors in
`packages/conformance/cases/checksums.json` for SDKs in other languages:

- Each flag and segment has an entry digest: SHA-256 of `kind`, a newline, the key, a
  newline and the value's canonical JSON. Canonical JSON follows RFC 8785: no whitespace,
  object keys sorted by UTF-16 code units, numbers and strings as ECMAScript writes them.
- The ruleset's checksum is the sum of its entry digests modulo 2^256, as 64 hex digits
  (an empty ruleset is all zeros). The version and environment are left out; versions are
  checked on their own.

A sum doesn't depend on order, and replacing one entry is one subtraction and one addition,
so an SDK checks a patch in the time it takes to hash that one entry, never the whole
ruleset. It keeps each entry's digest to make that work.

The server computes a snapshot's checksum from what it read each time it builds one, so
it can't drift from the contents. A patch's checksum is computed in the write transaction
from the ruleset read back after the write. Writers to one environment are serialised by
the environment row lock, so that read always sees every earlier change. Changes recorded
before checksums existed have none, and their patches go out without one.

When a checksum doesn't match, the Node SDK keeps its last verified ruleset and doesn't
apply the patch. It drops its `Last-Event-ID` and ETag and reconnects, so the next stream
starts with a full `put`. A patch that fails validation is handled the same way, because
skipping it would leave the SDK out of step for good. `client.resyncs` counts these
recoveries and an `error` event reports each one. Reconnects after a failed check keep
backing off rather than starting again at 1 s, so a server that keeps sending something
the SDK can't verify isn't hammered. A snapshot with no checksum, from an older server, is
accepted as before.

`POST /sdk/v1/evaluate` adds `checksum`, SHA-256 of the canonical JSON of `flags`. The
browser SDK checks it with WebCrypto, so it ships no hashing code and stays
dependency-free. On a mismatch it keeps the values it had and asks again, backing off
from 1 s to 30 s. Without WebCrypto (pages served over plain http) the check is skipped.

Cost, on a 4-vCPU 2.1 GHz Xeon under Node 22 with flags of five three-clause rules each:

| Flags | Snapshot JSON | `JSON.stringify` | Checksum (node:crypto) | Checksum (core's own SHA-256) | One patch |
| ----- | ------------- | ---------------- | ---------------------- | ----------------------------- | --------- |
| 200   | 300 KiB       | 1.0 ms           | 4.6 ms                 | 9.8 ms                        | 24 µs     |
| 1,000 | 1.5 MiB       | 4.7 ms           | 22 ms                  | 47 ms                         | 22–35 µs  |
| 5,000 | 7.3 MiB       | 27 ms            | 117–124 ms             | 228–265 ms                    | 22–24 µs  |

The server pays for a full checksum when it builds a snapshot and once per write, where it
already loads the whole ruleset to validate it. SDKs pay it once per snapshot, then only
the per-patch cost. Canonical JSON uses `JSON.stringify` with a replacer that hands back
key-sorted objects, about 1.5 times faster than serialising by hand. Objects with
array-index keys such as `"10"` take the hand-written path, because JavaScript always
enumerates those keys first in numeric order.

### Fan-out across instances

Each instance keeps one dedicated connection that LISTENs on `flagship_changes`. On a
notification it reads the `ruleset_changes` rows it hasn't sent yet for that environment and
writes them to its subscribers, serialised per environment so patches leave in version
order. The rows are the source of truth, not the payloads: notifications can be coalesced,
and the catch-up read covers that. If the listener connection drops, the instance
reconnects, drops its snapshot cache and re-runs catch-up for every environment it serves;
the test kills the LISTEN backend, makes twelve changes (more than the retention of ten) and
sees the subscriber receive a fresh `put`.

### Joining without a gap

A new subscriber is registered before its snapshot is read, and events that arrive meanwhile
are held in a backlog. After the snapshot (or the replay) is written, the subscriber catches
up from the database and drains the backlog, skipping versions it has already sent. Each
subscriber tracks the highest version it has been sent, which makes delivery idempotent.

### Slow clients, limits, revocation and shutdown

A stream with more than 1 MB queued in its socket is closed rather than buffered further; it
reconnects with its last id and loses nothing. `FLAGSHIP_MAX_STREAMS` caps streams per
instance and `FLAGSHIP_MAX_STREAMS_PER_KEY` per server key, with `429` and `Retry-After`
beyond. Revoking a key sends a NOTIFY on `flagship_keys`, and every instance closes that
key's streams at once. Shutdown ends every stream so clients reconnect to another instance.

### Polling

`GET /sdk/v1/ruleset` serves the same snapshot with a strong ETag
(`"<env prefix>-<version>"`) and its `checksum`, and answers `304` when unchanged; SDKs poll it when streaming
is off or down. With `?since=<version>` it answers with a delta instead (below).

### Snapshots

A snapshot is the environment's whole ruleset at one version, and a version never changes,
so each is built once and kept (`apps/server/src/storage`). The builder reads the ruleset in
a read-only `REPEATABLE READ` transaction so flags, segments and version agree, computes the
checksum from what it read, serialises it, and compresses it twice, gzip level 6 and brotli
quality 5, off the event loop. The JSON, both bodies and the parsed ruleset stay in memory
for the current version; the stream's `put` is that JSON written as is, rather than
serialised again for every stream.

Requests are single-flight at each step, so a crowd costs one build:

1. An environment whose head this instance doesn't know (no entry, a NOTIFY dropped it, or
   the 30 s TTL ran out) has one lookup of `environments.ruleset_version` in flight, and every
   request waits on it. After the TTL with nothing changed, that lookup finds the same version
   and nothing is rebuilt.
2. A version this instance doesn't hold has one load in flight: from the store if some
   instance built it, otherwise a build.
3. The Postgres store takes an advisory lock on (environment, version) around its check and
   the build, on one connection that does all of the work, so instances that miss together
   wait on one build and then read its row. Taking a second pooled connection while holding
   the lock could wait forever once every connection belonged to a builder doing the same.

`builder.test.ts` subscribes 10,000 streams at once with the cache cold and counts one build;
after a change, 10,000 more, half resuming with `Last-Event-ID`, cost one more build; a third
wave with nothing changed costs none. Two instances asked 2,000 times at once for a new
version build it once between them and answer with identical bytes and ETags.

**Stores.** Postgres (`ruleset_snapshots`, `ruleset_deltas`) by default, or files with
`FLAGSHIP_SNAPSHOT_DIR`: one directory per environment and one file per version (a header
with the checksum and lengths, then both bodies), written under a temporary name and
hard-linked into place. The link fails if the name exists, so the first writer wins and a
reader sees a whole file or none. Nothing locks across processes there, so instances sharing
a directory can both build a version; only the first result is kept and both serve it. Both
stores keep the first body stored for a version and hand it back to later writers, so every
instance serves the same bytes. Only the compressed bodies are stored; loading one is a
gunzip and a parse, and the builder refuses a stored body whose version or checksum is not
the one it is filed under. After a build, versions more than `FLAGSHIP_SNAPSHOT_KEEP` (8)
behind are pruned.

**Encodings.** The response is brotli when `Accept-Encoding` allows it, else gzip, else plain,
honouring q-values. Each encoding has its own strong tag (`"…-41.br"`, `"…-41.gz"`, `"…-41"`),
as RFC 9110 asks, with `Vary: accept-encoding`, and `If-None-Match` with any of a version's
tags is a `304`.

| Flags | JSON    | gzip    | brotli 5 | gzip time | brotli 5 time | brotli 9 time | brotli 11 time |
| ----- | ------- | ------- | -------- | --------- | ------------- | ------------- | -------------- |
| 200   | 316 KiB | 7 KiB   | 4 KiB    | 5 ms      | 4 ms          | 36 ms         | 107 ms         |
| 1,000 | 1.5 MiB | 35 KiB  | 19 KiB   | 7 ms      | 19 ms         | 129 ms        | 452 ms         |
| 5,000 | 7.8 MiB | 175 KiB | 94 KiB   | 42 ms     | 93 ms         | 288 ms        | 2.9 s          |

Flags of five three-clause rules and a percentage rollout each, on a 4-vCPU machine under
Node 22. Real rulesets repeat less and compress less, but the ranking holds: quality 5 costs
about what gzip does, and the higher qualities buy a few percent for several times the time.

### Deltas

`GET /sdk/v1/ruleset?since=40` answers with the changes from version 40 to the head when it
can, and with the whole ruleset when it can't; `x-flagship-ruleset: delta` or `full` says
which:

```json
{
  "environment": "production",
  "from": 40,
  "version": 43,
  "flags": { "new-checkout": { "key": "new-checkout", "...": "..." }, "old-banner": null },
  "segments": {},
  "checksum": "9c1e..."
}
```

Each listed flag or segment replaces the old one, `null` removes it, and `checksum` is the
whole ruleset's at `version`, which an SDK checks exactly as it checks a patch. A delta is
built from `ruleset_changes` (the last value of each key wins), not by diffing two snapshots,
so it doesn't need the old snapshot to still exist. When the last change's checksum and the
snapshot's disagree, the builder refuses rather than hand out a delta nobody could verify. A
property test plays random histories and checks that the collapsed history and a direct diff
of the two ends give the same ruleset. The whole ruleset comes back when `since` is ahead of
the head (a restored database) or the changes in between were pruned
(`FLAGSHIP_CHANGE_RETENTION`). Deltas are stored and compressed like snapshots, the last 256
are kept in memory, and a current `If-None-Match` still wins with a `304`.

**In the SDKs.** The Node, edge and Go SDKs poll with `?since=<the version in use>` once they
hold a verified ruleset (the edge SDK also on a cold isolate that started from a cached copy).
`applyRulesetDelta` in `@flagship/core` (and `batch.delta` in Go) checks the whole delta before
anything changes: the environment, that `from` is the version in use, every key and entry as a
patch's would be, and that the entries' digests, added to and taken from the ones in use with
`RulesetDigest.prepareAll`, give `checksum`. Only then is it applied, as one swap and one change
event naming the keys whose content changed. Anything else is a resync: the ETag is dropped and
the same poll asks again without `since`, so a bad delta costs one extra request and never
leaves the SDK on a ruleset it could not verify. A body marked `full`, or one with no
`x-flagship-ruleset` header (a server from before deltas), is taken as a whole ruleset. The
`deltas` counter (`Deltas()` in Go) says how many polls a delta answered.

**For browsers.** The browser SDK gets evaluated values, not the ruleset, so its deltas are
deltas of the answer. Once it holds a verified answer for the current context it posts to
`/sdk/v1/evaluate?since=<version>&base=<that answer's checksum>`, and the server answers with
`{ version, from, changed, removed, checksum }`: only the flags whose answer for this context
changed, the flags that went away, and the checksum of the whole new answer. The query string
holds no part of the context, and a server from before deltas ignores it and answers in full.

The server keeps nothing per browser, so it rebuilds what the browser holds. From the ruleset
delta between `since` and the head it takes the changed flags and segments, and
`affectedFlags` widens them to every flag that names a changed segment or depends on an
affected one through a prerequisite. No other flag can evaluate differently: its definition
and all of its inputs are the same at both versions. Only the affected flags are evaluated
again against the ruleset at `since`, read from the snapshot store, so it is the exact
ruleset the browser was answered from. Swapping those answers into the new answer gives the
old one. When its checksum is `base`, the browser holds exactly that answer and gets the
difference. When it isn't (another context, or a different answer), or the old snapshot or the
history between has been pruned, the server answers in full. `AnswerText` keeps each flag's
canonical JSON, so the old answer's checksum is one join and one hash, not a second pass over
every flag. The ruleset at `since` and its affected flags are loaded once per (version, head),
single-flight, and the last 16 pairs are kept (`flagship_evaluation_answers_total{kind}` counts
full and delta answers).

The browser applies a delta to a copy of the answer it holds and keeps the result only when
its SHA-256 (through WebCrypto) is the `checksum` sent. A delta that starts from another
version, is malformed, or does not check out counts as a resync, and the same refresh asks
again without `since`; the values in use stay until a verified answer replaces them. Without
WebCrypto nothing can be verified, so the SDK never asks for deltas. `client.deltas` counts the
refreshes a delta answered. A property test (300 runs of random rulesets, edits and contexts)
checks that the old answer rebuilt from the affected flags alone has the same checksum as a
full evaluation of the old ruleset, and that the delta lists exactly the flags that changed.

At 1,000 client-side flags (single rules with a percentage split, 4 vCPU, Node 22), one
changed flag and one prerequisite that depends on it:

| Answer | JSON   | gzip    | Server time per request (evaluate, checksum, delta) |
| ------ | ------ | ------- | --------------------------------------------------- |
| Full   | 67 KiB | 2.8 KiB | 2.1 ms                                              |
| Delta  | 274 B  | 203 B   | 2.6 ms                                              |

Most of the server's time is the evaluation and the canonical JSON of the new answer, which
both kinds need. The delta adds the per-flag text, two evaluations and one more hash.

## The relay

`apps/relay` is an SDK-facing server that sits near the apps and answers like a flagship server
for `/sdk/v1/stream`, `/sdk/v1/client-stream`, `/sdk/v1/ruleset`, `/sdk/v1/evaluate`,
`/sdk/v1/events` and `/sdk/v1/environment`, while it holds one upstream stream per environment.
SDKs point `baseUrl` at it and change nothing else.

**One hub, two sources.** The fan-out (subscribers per environment, catch-up serialised per
environment in version order, joining without a gap, resume from `Last-Event-ID`, per-key and
total limits, slow-client drops, revocation, heartbeats) lives in `packages/streaming` as `Hub`,
and reads from a `ChangeSource`: `snapshot(environment)` and `changesSince(environment, version)`,
which answers `undefined` when the changes are not all on record. The server's `Hub`
(`apps/server/src/streaming/hub.ts`) is that hub fed from Postgres: the snapshot builder and
`ruleset_changes`, woken by LISTEN. The relay's source is its upstream feed. Both write the same
bytes in the same order, so an SDK cannot tell them apart. The package also holds the shared HTTP
pieces: encoding negotiation, ETag matching, gzip and brotli bodies and the stream headers.

**Upstream feeds.** `EnvironmentFeed` opens `GET /sdk/v1/stream` with a server key the first time
an environment is needed, and checks everything the way an SDK does before passing it on: a `put`
must be a valid ruleset whose checksum matches, a `patch` must be the next version, a valid entry,
and give the checksum it carries. Anything else drops the connection and reconnects without
`Last-Event-ID`, so the server starts again with a `put`; the relay keeps serving the ruleset it
had until a verified one replaces it. A `put` is passed on byte for byte; after patches the relay
serialises the ruleset once per version, in the server's field order. The last
`FLAGSHIP_RELAY_HISTORY` (1,000) changes are kept, so SDK streams resume with patches and
`?since=` polls get deltas identical to the server's; anything older gets the whole ruleset. A
dropped or silent (60 s) upstream reconnects with `Last-Event-ID` and backs off from 1 s to 30 s.

**Keys.** The relay has no database, so it asks the server about each key with
`GET /sdk/v1/environment` and remembers the answer (`KeyCache`): single-flight per key, accepted
keys for `FLAGSHIP_RELAY_KEY_TTL_SECONDS` (30), refused ones for
`FLAGSHIP_RELAY_NEGATIVE_KEY_TTL_SECONDS` (5), and at most `FLAGSHIP_RELAY_MAX_KEYS` (100,000),
least recently used first, never one with open streams. Strings that are not shaped like a key are
refused without asking. An accepted key whose TTL ran out is still served while one check runs in
the background, and keeps being served while the server can't be reached; a key never seen before
gets `503` with `Retry-After` then. Every TTL a sweep checks each key with open streams, plus the
keys feeds subscribe with, so a revoked key's streams close within one TTL rather than at once as
on the server. A feed whose key is refused moves to another server key seen for the environment,
and with none left the environment's streams are closed so their SDKs reconnect.

**Which environments.** Every server key the relay accepts is one it can subscribe with. Client
keys are served for an environment once the relay holds a server key for it, either because a
server SDK connected through it or because the key is in `FLAGSHIP_RELAY_SERVER_KEYS`; until then
they get `503`. Configured environments are subscribed at start and kept; `/readyz` answers `200`
once each has its ruleset. Others are dropped after `FLAGSHIP_RELAY_IDLE_ENVIRONMENT_SECONDS`
(300) with no streams or requests.

**Answers.** Rulesets carry their own strong ETags (`"<hash of the environment>-<version>"`, with
the same `.br` and `.gz` suffixes) and compressed bodies built once per version. `/evaluate` is
evaluated on the relay and always answered in full, which the browser SDK takes in place of a
delta. `/events` is passed through to the server with its key, and its answer passed back.
`/metrics` reports streams by kind, environments followed, upstream streams connected and key
checks by outcome.

**Signed offline bundles.** A relay that has never reached the server knows no keys and holds
no rulesets, so it can't answer anything. `flagship-relay-bundle create <file>` (`pnpm --filter
@flagship/relay bundle`) asks the server about each key in `FLAGSHIP_RELAY_BUNDLE_KEYS`, fetches
each environment's ruleset with one of its server keys, checks every checksum and writes a bundle:
the rulesets, whether each environment is protected, the SHA-256 of every key (never a key
itself), a creation time and an expiry (`FLAGSHIP_RELAY_BUNDLE_TTL_HOURS`, 168). The contents are
signed with Ed25519 as the exact bytes stored (base64 in the file), so nothing is canonicalised
before verifying. `keygen` prints a key pair as two 32-byte base64url strings; the relay holds only
the public half. A relay given `FLAGSHIP_RELAY_BUNDLE` and `FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY`
refuses to start unless the signer is that key, the signature holds, the bundle has not expired
and was not made more than 5 minutes in the future, and every ruleset is valid and matches its
checksum. An old bundle can't be replayed forever to bring back revoked keys, and nobody with
write access to the relay's disk alone can change what it serves. Each bundled environment is
seeded into its feed and pinned, so `/readyz` is `200` at once and client keys are served even
before a server key reaches the relay. Bundled keys are used only when the server can't be asked:
once it answers, its word wins, so a key revoked since the bundle was made is refused. When a
server key arrives the feed connects with `Last-Event-ID` set to the bundle's version and gets
the missed patches, or a put if the server no longer has them.

**Events through an outage.** With `FLAGSHIP_RELAY_EVENT_BUFFER_DIR` set, an events request the
server can't take (unreachable, timing out or `5xx`) is written to disk and answered `202` with
the count the server would give. Requests that can't be events (not an object of `events`,
`exposures` and `conversions` lists, or not 1 to 1,000 items) get `400` rather than being stored.
Records are newline-delimited JSON in segment files of 1 MiB, each written and fsynced before the
answer, so an accepted request survives a crash. Like the bundle, a record holds the key's
SHA-256 and not the key: SDK secrets never reach the disk. Every
`FLAGSHIP_RELAY_EVENT_BUFFER_MAX_MB` (64) at most is kept, after which requests get `503` as
before. A drain every 5 s closes the segment being written and replays the closed ones in order
with the key the relay holds for each record. A record whose key the relay has not seen since a
restart goes to the back until an SDK brings the key again. A refused one (`4xx`, say a revoked
key) is dropped, and one older than `FLAGSHIP_RELAY_EVENT_BUFFER_MAX_AGE_HOURS` (24) expires. The
drain stops at the first record the server fails on (`5xx`, `429` or no answer) and starts there
next time. Progress through the oldest segment is saved after every record, so a crash mid-drain
sends at most the one record in flight twice. While anything is buffered, new requests queue
behind it rather than overtake it. A torn last line from a crash during a write is cut off at
start. `/metrics` counts requests forwarded, buffered, replayed, dropped and refused for a full
buffer (`flagship_relay_events_total`), records waiting (`flagship_relay_events_buffered`) and
keys accepted from the bundle (`flagship_relay_key_checks_total{result="bundle"}`).

`relay.test.ts` runs the relay in front of a real server: 501 SDK streams cost the server one
stream and one key check, every SDK stream gets the server's patch byte for byte, polls and deltas
equal the server's, and with a proxy between them cut the relay keeps answering known keys, then
resumes from its last version and delivers exactly the missed patches. With the server
unreachable from the start, a relay given a bundle made by the CLI answers rulesets, streams and
evaluations equal to the server's, and catches up from the bundle's version when the server is
back; an edited bundle or one signed by another key stops it from starting. Events sent during an
outage reach the server exactly once, across a restart of the relay in between.

### Relay demo against the Docker stack

`examples/relay.sh`, which `examples/demo.sh` runs after the other runtimes, puts the relay
image (the `relay` target of the Dockerfile, the compose profile `relay`) in front of instance
A. Its `/data` volume holds the bundle and the event buffer; the image creates `/data` owned by
the nonroot user so a fresh volume is writable without running anything as root. The script
creates a flag at 30% in production, a server key and a client key, runs `keygen` and `create`
with the image's bundle command (the signing key stays outside the relay's own environment,
which gets only the public half), verifies the bundle, and starts the relay. The Node app
(`examples/node-app/app.mjs` with `FLAGSHIP_FLAG`) follows the flag through it and must hold
A's checksum. Then A is SIGKILLed and each step is checked rather than printed:

1. The relay's `flagship_relay_upstream_connected` drops to 0, and the app, asked with
   `SIGUSR1` to evaluate its 1,000 users again, is still `ready` with the same count and
   checksum.
2. A second app started cold against the relay is ready in about 250 ms with that checksum.
3. A client key's `/sdk/v1/evaluate` is answered, and three events requests are answered
   `202` and wait on disk (with the apps' own exposure batches).
4. A kill switch saved on B does not reach the app: the relay follows A only.
5. `docker compose restart relay`: the relay is ready in about 270 ms from its bundle, the
   buffer still holds every request, and the app reconnects with its key accepted from the
   bundle (`flagship_relay_key_checks_total{result="bundle"}`).

When A starts again the relay's feed reconnects with `Last-Event-ID`. The app gets B's kill
switch 0.9 to 2.3 seconds after A starts in five local runs, and the app, A and the relay serve
one checksum. The buffer drains to 0, and the exposures the script sent are counted on the
server exactly once (21 of 21). The cleanup starts A again if the script fails part way.

## Edge runtimes

Workers-style runtimes start an isolate per burst of traffic, freeze it between requests and
allow I/O only while a request is in flight (or in what it hands to `waitUntil`). The Node
SDK's design assumes the opposite: one long-lived process, a stream opened at start-up and
timers that flush events. `@flagship/edge` keeps the evaluator and the verification and
changes everything around them.

**Size.** zod makes up about 25 KB of the 33 KB (gzipped) a bundle of the evaluator came to. That is too
much for runtimes that charge for script size and parse it on every cold start. So
`@flagship/core/evaluator` is a second entry point. It holds the zod-free modules
(`limits.ts`, the evaluator, checksums) and `shape.ts`, a hand-written twin of the ruleset
schemas. `parseRuleset`, `parseFlag` and `parseSegment` accept exactly what `validateRuleset`,
`validateFlag` and `validateSegment` accept: both run the same semantic checks from
`semantics.ts` once the shape is known to be right. `shape.test.ts` holds them to that on
generated rulesets, on thousands of randomly mutated ones (deleted, renamed, retyped and
repeated fields, and values on or just past every limit) and at each size limit. Records
skip a `__proto__` entry the way zod's do. `evaluator.test.ts` walks the import graph from
the entry and fails if any module it reaches imports zod at run time. The SDK bundles to
60.5 KB minified, 20,437 bytes gzipped.

**Where a cold isolate gets its ruleset.** Memory, then the `RulesetCache` it was given,
then the server. Adapters cover the web Cache API (`caches.default` in Workers, `caches.open`
in Deno), a KV namespace and memory. A cached copy holds the ruleset, when it was fetched and
its ETag. It goes through `parseRuleset` and the checksum like anything off the network, so a
corrupt or tampered entry is ignored and the server is asked instead. The cache key is
`flagship:ruleset:` plus the first 128 bits of SHA-256 (Web Crypto) over the base URL and the
SDK key. Isolates using the same key share a copy, and the key never appears in the store.
Concurrent cold requests share one load.

**Freshness without timers.** A ruleset older than `maxAgeMs` keeps being served. The
request that noticed starts one `If-None-Match` refresh and hands it to `waitUntil`, so no
request waits for it. A 304 rewrites the cache entry with a new fetch time, so other isolates
don't each refresh the same unchanged copy. Without a ruleset at all, the request waits for
the fetch, bounded by `requestTimeoutMs`, and falls back to the caller's defaults with
`PROVIDER_NOT_READY` if it fails.

**Request scopes.** A `FlagScope` pins the ruleset that was current when the request began,
so a patch arriving mid-request can't give one request two answers for the same flag. The
scope holds that request's exposure counts, first exposures and conversions, bounded by
`maxExposureKeys` and `maxEvents`. `end()` sends them in requests packed to the server's
limits (1,000 items, well under 256 KiB) and hands the send to `waitUntil`. What fails to
send moves into a bounded client-level buffer and goes out with the next request's events,
after an exponential backoff or `Retry-After`; a 4xx other than 429 is dropped, as in the
Node SDK. First exposures are deduplicated per isolate (`maxSeenContexts`, oldest forgotten
first). An isolate that starts again may report a context twice, and the server keeps the
first.

**Streaming where it fits.** `connect()` reads `/sdk/v1/stream` with `fetch` and a
`ReadableStream` reader. Its SSE parser follows the WHATWG rules, and at the end of a stream
it drops an unfinished event. Puts and patches get the same checks as in the Node SDK: shape,
then the incremental `RulesetDigest`. A mismatch counts a resync and reconnects without
`Last-Event-ID`. A stream silent past `streamIdleTimeoutMs` is reopened. While the stream is
down, `connect()` refreshes with ETags once the copy passes `maxAgeMs`. Each chunk that
changed the ruleset is written to the cache, one write at a time, so a Durable Object or a
Deno process holding the stream keeps every short-lived isolate's cold start current.

`portable.test.ts` rejects Node modules, `process`, `Buffer`, `setInterval` and `unref` in the
source. The package compiles with no Node types, against the DOM library only.

**Held to it in the runtimes themselves.** `packages/sdk-edge/runtimes` runs the conformance
cases through `EdgeClient` three ways. In Node they run in process. For Deno and workerd, a
rolldown build bundles the SDK, the in-memory `FakeServer` and the cases (inlined through
`JSON.parse`, so a `__proto__` key stays a key) into one ES module with nothing left to
import. Deno runs it with no permissions; workerd runs it as a worker's `test` handler. Each
run cold-starts a client from the case's ruleset served with the expected checksum,
evaluates every test in one request scope, then streams the checksum case's four patches and
checks each lands on its checksum with no resync. The test compares the counts of
evaluations and patches as well as the failures, so a runtime that skipped work would not
pass. Deno and workerd are pinned dev dependencies of the package, so CI runs the same
binaries as a laptop. `@flagship/conformance/compare` holds the case types and the
comparison without Node imports, so the bundle can use them.

**A size budget that fails the build.** `size.test.ts` bundles `src/index.ts` the way an
application would (minified, platform-neutral, every dependency inlined) and fails if the
result is over 20 KB (20,480 bytes) gzipped, still imports anything, or contains zod. Today
it is 60.5 KB minified and 20,437 bytes gzipped, 43 bytes under: the next feature the edge
SDK takes on has to pay for itself in bytes, or the budget has to be argued for again in the
roadmap.

## The Go server SDK

`sdk/go` is a Go module with no dependencies outside the standard library. Its first part is
a port of `packages/core`: the ruleset model, validation (`ParseRuleset`, `ParseFlag`,
`ParseSegment`) and the evaluator (`Evaluate`, `EvaluateAll`), with MurmurHash3 bucketing, the
semver rules and the regex engine. Its second part is the client: streaming, polling,
checksums and events (see [The Go client](#the-go-client)).

**Same answers, not similar ones.** A Go service and a Node service must put a user in the same
bucket and reject the same ruleset with the same message, so the port follows JavaScript where
Go would differ by default:

- **Lengths** are counted in UTF-16 units, as `String.length` counts them. Limits such as
  1,024 characters per clause value mean the same thing in both SDKs.
- **Key order.** A small JSON decoder keeps object keys in `Object.keys` order: array-index
  keys first, ascending, then the others in the order they appear. A repeated key keeps its
  first position and its last value, as in `JSON.parse`. Issues come out in the same order.
- **Numbers too large for a double** decode to ±Infinity, as in `JSON.parse`. Validation then
  rejects them with the same message. `encoding/json` would fail the whole document instead.
- **Numbers become strings** with JavaScript's `Number::toString` rules: shortest round-trip
  digits, and exponent form below 1e-6 and from 1e21. This matters when a split is bucketed
  by a numeric attribute.
- **The JSON size** of a variant is the length of what `JSON.stringify` would write.
- **The regex engine** is the TypeScript one, ported: the same parser with the same errors and
  positions, the same Thompson NFA and Pike VM. Go's `regexp` is linear time too, but it
  accepts a different syntax and its `\s` is a different set.

A lone surrogate is the one input the two can't share: a Go string can't hold one, so it
decodes as U+FFFD. MurmurHash3 already hashes it that way on both sides.

Invalid UTF-8, in a JSON string or a stream line, decodes as the WHATWG decoder behind
`TextDecoder` and `response.text()` decodes it: one U+FFFD per maximal ill-formed subpart, so
`FF FE` is two and a four-byte sequence cut after three bytes is one. Go's
`strings.ToValidUTF8` would turn the whole run into one, which changes lengths and buckets.

**Proof.** `packages/core/src/goSdk.test.ts` runs in the normal test suite. Seeded generators
produce about 60,000 checks from the TypeScript implementation. The Go tests must reproduce
every one exactly, and `gofmt` and `go vet` must pass. The vectors cover:

- MurmurHash3, including lone surrogates, and buckets;
- number formatting;
- semver parsing on both sides of the length limit, and ordering;
- RFC 3339 timestamps: generated valid ones in several offsets, the same with one character
  changed, and strings built from date and time pieces, each with its instant or rejection;
- 5,000 patterns, half random characters and half from the supported grammar, each with
  inputs including ones at the 1,024-unit edge;
- validation of generated rulesets and of randomly mutated rulesets, flags and segments.
  These use the mutations that hold `shape.ts` to zod. Hand-written JSON adds repeated keys,
  array-index keys, `__proto__` and 1e400. Issue lists must match path for path and message
  for message, in order;
- evaluations of 250 generated rulesets, some split by an attribute, for 12 generated contexts
  each, including invalid ones. The reason, variant, value, rule id and error message must
  all match.

When a part is broken on purpose, the test fails and names the mismatch. Examples: key order
ignored, or the semver length limit moved.

**Parsed once, evaluated often.** Parsing indexes segment members into sets and compiles every
`matches` pattern. Evaluation then doesn't touch the parser. The prerequisite stack lives in a
fixed array, MurmurHash3 hashes the salt and value in place rather than joining them, and the
Pike VM takes its thread lists from a pool. `TestEvaluationAllocations` holds this with
`testing.AllocsPerRun` in the normal test run: `Evaluate` allocates nothing on the small,
typical and large benchmark rulesets, whether the context falls through every rule, is a
segment member, matches a segment rule or matches a regex rule, and neither do the client's
`BoolVariation`, `StringVariation` (a split), `NumberVariation` and `BoolDetail`. Coverage
builds count their own allocations, so the test skips itself under `-cover`. The numbers are
in [Benchmarks](#benchmarks).

**Fuzzing.** `fuzz_test.go` has four targets, `FuzzParseJSON`, `FuzzParseRuleset`,
`FuzzParseFlag` and `FuzzParseSegment`. `go test` runs each on its seed corpus: every
conformance ruleset with its flags and segments, the benchmark rulesets and hand-picked odd
JSON. `go test -fuzz FuzzParseRuleset` and the others search further. None may panic, and:

- the JSON parser accepts exactly what `encoding/json` accepts (after invalid UTF-8 is
  replaced as JavaScript replaces it), except nesting deeper than 512, and decodes the same
  values. A number too large for a double is the one value with no JSON form;
- canonical JSON of an accepted value parses back to itself and is stable;
- parsing the same input twice gives the same result and the same issues in the same order,
  although Go randomises map iteration;
- every issue has a message, an accepted ruleset has a checksum, and every flag in it
  evaluates to one of its own variants or to an error a caller can fall back on, never to
  `MALFORMED_FLAG` or `PREREQUISITE_CYCLE`;
- an accepted segment contains every included key that is not excluded, and no excluded one.

The first seed run found that invalid UTF-8 decoded differently from `TextDecoder` (#96).
After that fix, about nine minutes of fuzzing across the four targets (5.6 million inputs)
found nothing more.

### The Go client

`NewClient` starts one goroutine that keeps the ruleset current and one that flushes events.
It follows the Node SDK's rules (see [Streaming changes to SDKs](#streaming-changes-to-sdks)
and [When things fail](#when-things-fail)), with these differences for Go:

**Reads never wait.** Evaluations load the current ruleset from an `atomic.Pointer`. The
ruleset is never changed once published. The sync goroutine applies changes to a private
copy and swaps the pointer, so a reader never takes a lock for the ruleset and never sees a
half-applied change. Exposure counting takes a mutex and uses map keys made of the flag and
variant strings, so a flag that was already counted allocates nothing.
`testing.AllocsPerRun` measures 0 allocations for a boolean, a split string and a number
variation.

**Bounded stream batches.** Each read from the stream is parsed (the WHATWG rules, as in
the TypeScript parser, plus a 64 MiB line limit) and all the events it completed are applied
together. Up to `MaxStreamBatch` (256) of them make one copy of the flag and segment maps, one
pointer swap and one `OnChange` call listing every key touched. A replay of thousands of
patches after a reconnect therefore costs a few copies, not one per patch, and readers see a
new version at least every 256 events. When an event fails its check, the events verified
before it in the batch are still published. Nothing after it is applied, and the connection
is closed for a resync.

**Checksums.** `checksum.go` ports `RulesetDigest`. Canonical JSON is written from the
decoder's JavaScript-ordered values: keys sorted by UTF-16 code units (a character above
U+FFFF sorts before U+E000 to U+FFFF, unlike byte order), numbers with `Number::toString`
rules and strings escaped as `JSON.stringify` escapes them. The sum is four `uint64` words
added with carry. `checksum_test.go` reproduces `packages/conformance/cases/checksums.json`:
the snapshot, each patch and every canonical JSON value with its SHA-256. Another test sends
the same vectors through the client over a stream. `conformance_test.go` runs every case
file in `packages/conformance/cases` twice: through `Evaluate`, and through a client that
received the ruleset, with the checksum Go computed, over a stream. `goSdk.test.ts` fails
unless both passed for every case file, so a case added later is held to Go as well. A put's
changed keys come from comparing entry digests, so no JSON is re-serialised to find them.

**Events.** Packing follows `packEvents` (1,000 items and 200,000 bytes per request) and
also splits a count above the server's 1,000,000 per item, which a hot flag can reach in
one 10 s window. A failed request goes back into the bounded buffers, keeping the earliest
first exposure per context. Sending then waits for `Retry-After` or a backoff of 2 s
doubling to 60 s. A 4xx other than 429 is dropped. Conversion ids are 128 random bits in
hex. `Close` stops syncing and sends what is pending, bounded by its context.

**Listeners** (`OnChange`, `OnStatus`, `OnError`) run on the sync goroutine, one after
another. A panic in one is logged and the next still runs. `Logger` takes a message and
key-value pairs, so a `*slog.Logger` works as one.

## Browsers get values, not rules

Browser and mobile apps can't be trusted with rules: a rule like
`email endsWith @acquisition-target.com` is itself a secret, and segment include lists are
lists of real users. So client keys never get the ruleset. `POST /sdk/v1/evaluate` takes the
context **in the body** (never in a URL, so it stays out of access logs and caches),
evaluates every flag marked `clientSide`, and returns value, variant and reason per flag:
no rule ids, no segment names, nothing about other users. The test seeds a hidden segment and
asserts none of its members, its name, the rule ids or the other flags appear in the answer.

The client stream (`/sdk/v1/client-stream?key=fsc_...`) carries only version numbers. The key
is in the query string because EventSource cannot send headers; that is acceptable because a
client key is public by design and can only do what the page could do anyway. On a newer
version the browser SDK re-posts its context. `identify()` bumps a sequence number, and
answers for an older sequence are dropped, so a slow response for the previous user can't
overwrite the current one.

## React and server-rendered pages

`@flagship/react` sits on `@flagship/browser` and adds no evaluation of its own. Three choices
matter:

- **One subscription per flag.** The provider holds a small store between the client and
  `useSyncExternalStore`. Its snapshots are cached per flag and per expected type, and
  invalidated only by the keys the client reports as changed. A recomputed snapshot that
  is deep-equal to the old one keeps the old object. React compares snapshots with
  `Object.is`, so a component re-renders only when a flag it reads changes value. `useFlag`
  snapshots the value alone, so a change of reason or variant with the same value
  (`DEFAULT` to `OVERRIDE`, say) re-renders only `useFlagDetail` readers.
- **Hydration reads the server's values.** `useSyncExternalStore` takes a server snapshot,
  which React uses both when rendering on the server and when hydrating. The store builds
  those snapshots from the bootstrap the page was rendered with, and builds live snapshots
  from the client. A live snapshot that equals the server one is the same object. So
  hydration always matches the markup, and React re-renders after hydration only for flags
  whose live value differs. The provider subscribes to the client in an effect. When it
  does, it marks every cached snapshot stale and asks each subscriber to look again,
  because a change can land between the first render and that effect. Equal values keep
  their snapshots, so the check costs no renders.
- **Bootstrap is the client answer, computed on the server.** `FlagshipClient.bootstrap()`
  runs the same `evaluateAll` over `clientSide` flags that `/sdk/v1/evaluate` runs for a
  client key, with the same shape and field order. The browser SDK detects changes by
  comparing answers as JSON. Leaving out Node overrides is deliberate. The browser could
  not keep serving them after its first fetch, so they would flash and vanish. Exposures
  are recorded by the browser when a value is shown, not by the server that computed it.
  The browser client validates the bootstrap like any other untrusted input and starts
  `ready` with it. It still fetches at once, both to learn whether overrides are allowed
  and to catch anything newer.

Reads in render go through `peek()`, which records nothing. An effect calls `expose()` after
commit, once per mount and once per value change. React may call `getSnapshot` several times
per render and may discard a render, so recording exposures during render would count
values nobody saw.

### One rollout through every runtime

`examples/runtimes.sh`, which `examples/demo.sh` runs last, puts the Go, edge and React
examples on the second instance and changes one flag on the first. The point is agreement
between implementations, not that each one changes at all, so every example reports the
same thing in the same form: the count of users on among `user-0` … `user-999`, and the
first 16 hex characters of SHA-256 over their keys joined with commas, in order. Equal
digests mean the same users, not just the same number.

- **Go** (`examples/go-app`) holds a stream and prints a line on every `OnChange` for the
  flag, with the ruleset version and checksum. The script waits for a line printed after
  each edit, then takes it as the expected answer.
- **Edge** (`examples/edge`) is the worker a Workers deploy would run. `serve.ts` bundles it
  with rolldown into one module with nothing left to import, writes a workerd config with
  the key and URL as text bindings, and runs `workerd serve`. workerd reaches only public
  addresses by default, so the config allows private and local ones for the demo's server.
  The worker sets `maxAgeMs` to 500 ms; it does not stream, so it follows the rollout the
  way a worker would: a request after the ruleset ages starts one conditional refresh, and
  a later request sees the result.
- **React** (`examples/react-ssr`) renders the page for each of the 1,000 users with
  `renderToString` and counts the ones whose markup shows the new checkout. That counts what
  the server actually rendered from `bootstrap()`, so a bootstrap that disagreed with local
  evaluation would show up as a different digest. The page itself is checked for one user who
  is on: the markup and the embedded bootstrap must both say so, for that user.

At 25%, 60% and after the kill switch the script polls the worker and the page until both
report the Go line, for at most 15 s. It asks the worker for each user one at a time at 25%
and 60% and checks that no one on at 25% is off at 60%. At the end the three checksums must
equal the one both instances serve. The flag is new for each run and client-side, since
`bootstrap()` holds only client-side flags, and the run's keys are revoked when it ends.

Hydration needs a browser, which the demo's job doesn't install, so it is tested in the
Playwright suite instead (`e2e/react-ssr.spec.ts`). It starts the example against the e2e
server, loads a page rendered with the flag on, and requires: no recoverable error from
`hydrateRoot` (where React reports a mismatch), one render each for a component that reads
the flag and one that doesn't, and no console errors or warnings. Then it turns the flag
off on the server. The page must switch over SSE, with the flag's component rendered twice
and the other one still once. Giving the browser a bootstrap that differs from the server's
makes it fail with React's error 418.

## Local overrides and offline mode

Developers want to see a flag's other value without editing a shared environment, and tests
want fixed values with no server. Both SDKs support this, with one rule: **a value set on
someone's machine is never served under a protected environment's key**.

- **Who decides.** The server, because only it knows. An environment is protected when it needs
  approvals (`required_approvals > 0`), the same test that makes direct targeting edits go
  through change requests. Keys don't carry their environment, so the key lookup joins
  `environments` and returns `environmentProtected`. Every SDK answer then states it: the
  `x-flagship-environment-protected` header on `/ruleset` (also on a 304), `/stream` and
  `/evaluate`, exposed through CORS, plus `protected` in the `/evaluate` and `/environment`
  bodies. The browser reads the body because the header depends on CORS.
- **Fail closed.** Only an explicit `false` enables overrides. A missing header (an older server),
  `true` or anything else means protected. Before the server has answered, nothing is
  overridden. The SDK learns again on every poll, stream connection and refetch, so making an
  environment protected disables overrides within one round trip: the next poll for polling
  clients, the next reconnect for a stream, the next version bump or `identify()` in a browser.
  When the state flips, listeners get a `change` for the overridden keys. A refusal is reported
  once per flip (`OverrideRefusedError` on Node, the `warn` option in the browser), never thrown.
- **What an override does.** It replaces the evaluation for every context, with reason `OVERRIDE`
  and the variant key whose value matches, when there is one. The type check still applies.
  No exposure or first exposure is recorded, so overrides can't leak into experiment results.
  Flags that don't exist yet can be overridden, which lets code land before its flag.
- **Sources.** On Node, `overrides` in code (replaced with `setOverrides()`), and `overridesFile`,
  a JSON or YAML map (the YAML subset from `@flagship/core`) that wins over code. In the
  browser, `overrides` and `setOverrides()`. Keys must be valid flag keys and values must be
  JSON. The client keeps its own copy.
- **Offline.** `offlineFile` (Node) is a saved ruleset: the JSON from `GET /sdk/v1/ruleset` or the
  admin API's ruleset route. It is validated like a streamed snapshot, and its `checksum` is
  verified when present. `offline` (browser) is a map of values, served with reason `OFFLINE`
  for any context. Offline mode refuses an SDK key or base URL at construction, so it can't be
  mistaken for a live environment. Overrides are always allowed offline. Offline clients open
  no connection, send no events, and `track()` returns `false`.
- **Watching files.** The SDK polls the file's stat (inode, size, mtime) every 500 ms
  (`watchIntervalMs`) on an unref'd timer, so it never keeps the process alive. It doesn't use
  `fs.watch`, because editors often save by writing a new file and renaming it, which `fs.watch`
  loses track of. It doesn't use `fs.watchFile` either: that takes its first stat
  asynchronously, so an edit made right after loading becomes its baseline and is never
  reported. The baseline here is a stat taken before the first read. A read or parse failure
  keeps the last good content and emits `LocalFileError`. `close()` stops the timers.

## API keys

Server keys are `fss_` and client keys `fsc_`, followed by 256 random bits in base64url. Only
the SHA-256 is stored, with a 12-character prefix for display. A salted slow hash would buy
nothing here: the secret already has full entropy, and looking up by hash means comparison
time doesn't depend on the secret. The full key is shown once, at creation. `last_used_at` is
written at most once a minute per key and instance.

## API tokens

Scripts and CI call the admin API with tokens rather than sessions. A token is `fst_` and 256
random bits, stored as its SHA-256 like an SDK key and shown once. It belongs to the user who
made it and acts as them: changes are audited under the user's id, with the actor named
`<user> (token <name>)` so the history tells automation from hands.

What a token may do is the intersection of three things, checked on every request in the
`/api` guard:

- **Scopes.** Every `/api` route declares the one scope it needs (`flags:write`,
  `webhooks:read`, ...) or that it is `sessionOnly`. An `onRoute` hook refuses to start the
  server if a route declares neither or both, so a new route can't be opened to tokens, or
  closed to them, by omission. Sessions, users and token management are session-only, so a
  leaked token can't mint another or extend itself.
- **The owner's role, now.** Each scope has a least role (`flags:write` needs editor,
  `webhooks:*` admin); a user can only create tokens with scopes their role allows (for a project
  token, their role in that project, grant included), and the route's role is checked against
  the owner's current role, and grant, on each request. Demoting the owner or taking the grant
  away narrows their tokens at once; disabling them ends them.
- **Project and environments.** A token is for one project or all of them. A project token
  only reaches routes whose `:project` is that project, so cross-project routes such as
  `GET /api/projects` are refused. It may further be limited to some environments: routes
  naming an `:environment` must name one of them, and routes without one (creating a flag,
  applying a change request) are refused for writes, since they reach every environment.
  Reads of project-level data are allowed. The environments are stored as ids, not a join
  table, so deleting an environment can never widen a token.

Every token expires, after 1 to 365 days chosen at creation, and can be revoked by its owner or
an admin, effective on the next request. Expired and revoked tokens stay listed for 30 days,
then the scheduler deletes them. A token request carries no ambient browser credential, so it
needs no CSRF token; the `Origin` check still applies, and if both a token and a cookie are
sent, the cookie is ignored. `last_used_at` is written at most once a minute per token and
instance.

## Sessions and CSRF

Admin users sign in with email and password, hashed with scrypt (N=2^15, r=8, p=1, 16-byte
salt). That is half the OWASP minimum work factor for scrypt at p=1. We chose it to keep
sign-in under about 100 ms on small instances, and it is the first knob to turn if the
threat model changes. The hash string carries its own parameters, so raising them later
needs no migration. An unknown email still runs a dummy verification, so timing doesn't
reveal which emails exist. The error is the same in both cases.

A session is a random 256-bit token in an `httpOnly`, `SameSite=Lax` cookie (`Secure` behind
HTTPS, or always when `FLAGSHIP_COOKIE_SECURE=true`); the database stores its SHA-256. Sessions
end after 12 hours idle (sliding, written at most once a minute) or 7 days regardless. Changing
a password, a role change and disabling a user end the user's other sessions.

CSRF has two layers. Every state-changing request needs the session's synchronizer token in
`X-CSRF-Token`, compared in constant time, which a cross-site form cannot set. And any request
whose `Origin` is not ours (or an allowed origin) is refused before anything else, which also
covers sign-in, the one route without a session. Sign-in only accepts JSON, so a cross-site
form post fails with 415.

Failed sign-ins are limited per email (10 per 15 minutes, sliding) and per client address (50).
The budget lives in Postgres, in `login_attempts`, so every instance draws on the same one. Each
attempt is reserved before the password is checked, with one `INSERT ... ON CONFLICT DO UPDATE
... RETURNING` for both keys: the decision is made on the row Postgres has locked, so thirty
guesses fired at once across two instances get exactly ten password checks (the test does
that). A refused attempt is not recorded, so hammering a locked email does not extend its
lockout, and the answer is `429` with `Retry-After` set to when the oldest counted attempt leaves
the window. After the check, a failure keeps the reservation; a success clears the email's
budget and hands the address its attempt back, so an office behind one address is only limited
on wrong passwords. A row holds at most its limit of timestamps, and the scheduler loop deletes
expired rows once a minute, 1,000 at a time, oldest first.

If the limiter's query fails, sign-in fails closed with `503` and `Retry-After: 5`: no session is
issued without a counted attempt. Signed-in users are unaffected, since only sign-in uses it.

Roles are `viewer` < `editor` < `admin`. Admins can't demote or disable themselves, so a project
can't lose its last admin by accident.

## Roles and the policy

A user has a role everywhere and may be granted a higher one in single projects
(`project_roles`, one row per user and project). On a route that names a `:project`, the higher
of the two applies; on any other route (creating or importing projects, users, tokens), only the
role everywhere does. A grant only adds: it can't take away what the role everywhere allows, so
there is no way to lock an admin out of one project and no ordering of grants to reason about.
Project admins, by grant or everywhere, manage the project's grants through
`GET /api/projects/:p/members` and `PUT`/`DELETE /api/projects/:p/members/:user`. Those routes
are session-only like users and tokens, nobody can change their own grant, and each change is
audited in the project as `project.role.grant` or `project.role.revoke` with the role before and
after. Grants go with the user or the project (`ON DELETE CASCADE`). `GET /api/session` returns
them as `projectRoles`, by project key, for the admin UI.

Every route declares its least role and whether tokens may use it (`scope` or `sessionOnly`) in
its config, and one function decides: `decide` in `apps/server/src/auth/policy.ts`. It is pure:
it takes the route's declaration, the request's `:project` and `:environment`, the user's role,
their grant in the project and the token's limits, and returns the role that applies or the
reason for refusing. The `/api` guard calls it for every request, sessions and tokens alike, and
a handler that allows more to some roles (an admin closing someone else's change request) asks
it again with the narrower role through `allows`. Nothing else compares roles. The grant is read
only when the route names a project and the role everywhere falls short, so editors and admins
pay no lookup, and anyone else one indexed query; it is read on each request, so a change
applies to the very next one without ending sessions.

A registry test (`apps/server/src/routes/projectRoles.test.ts`) walks every operation the server
registered under `/api`, in a project where the caller has a grant and one where they don't, as
users with and without grants and as project and all-project tokens, and requires each answer to
match what `decide` says: allowed requests must not be refused by the policy, and refused ones
must give the policy's reason. A route that skipped the policy, declared the wrong role, or
ignored its project would disagree. Property tests on `decide` check that raising a grant never
refuses something, that a token never allows what its owner's session wouldn't, and that a
grant is never consulted outside a project.

### Environment write roles

An environment can say who may change it directly: `write_role`, `editor` (the default, which
restricts nothing, since every write needs editor) or `admin`, set by admins with
`PUT .../environments/:env/write-role` and audited as `environment.write_role`. Routes that change
one environment's live state declare `environmentWrite` (targeting, the kill switch, scheduled
changes, rollout plans and segment writes), and `decide` raises their least role to the
environment's write role. A user who has the route's role but not the write role gets `403` with
"changes in production need the admin role; propose a change request instead". The write role is
read only for those routes and only for someone who isn't an admin everywhere, one indexed query,
and on each request like grants, so a change applies to the next request.

It combines with change requests instead of replacing them. Editors still propose there, comment
and request changes, but an approval stands in for a direct write, so approving and applying ask
the policy for the write role in the request's environment (`authorizeWrite`), and so do restores:
below the write role a restore opens a change request, as in a protected environment. With
`required_approvals` above zero as well, nobody writes directly and the approvals that count come
from holders of the write role. An approval counts if the approver could give it when they did;
raising the write role later does not withdraw it, but applying still needs a holder. The kill
switch is a direct write too: an environment restricted to admins is one where only admins act in
an incident. Changes the scheduler makes (scheduled changes, rollout steps) ran the check when they
were created.

`GET /api/projects` and `GET /api/projects/:p` list each environment's `writeRole` and `canWrite`:
whether this caller, through its token when it used one, may edit targeting there directly, as
`decide` answers for a targeting edit. `flagship apply` proposes a change request wherever
`canWrite` is false, as it does in protected environments. The setting is in exports when it is
`admin`.

The admin UI goes by `canWrite` too, so it agrees with the server, project grants included. Admins
set the write role in Settings, under an environment's change rules ("Admins only" or "Editors and
admins"), and the environment list shows "Admins change directly". Below the write role, saving
targeting or a segment and restoring a targeting or segment entry open a change request, and the
banner says who approves it. The on and off switch is disabled, and schedules and rollouts are
read-only with a note, since none of them has a change request. On a change request, Approve and
Apply change are offered only to holders. Others can still comment and request changes, and the
page says who approves and applies instead.

## Single sign-on (OIDC)

With `FLAGSHIP_OIDC_ISSUER`, `FLAGSHIP_OIDC_CLIENT_ID` and `FLAGSHIP_OIDC_REDIRECT_URL` set, people
can sign in through an OpenID provider instead of with a password. It is the authorization code
flow with PKCE (S256), a state and a nonce, written against `node:crypto` with no OIDC library
(`apps/server/src/auth/oidc.ts` and `jwt.ts`):

1. `GET /auth/oidc/login?next=/path` makes a random state, nonce and code verifier, stores the
   state's SHA-256 with the verifier, nonce and `next` in `oidc_logins` for 10 minutes, puts the
   state in an `httpOnly`, `SameSite=Lax` cookie scoped to `/auth/oidc`, and redirects to the
   provider's authorization endpoint with the verifier's S256 challenge.
2. `GET /auth/oidc/callback` takes the state from the query, requires the same value in the
   cookie (so a callback URL from someone else's sign-in can't sign this browser in as them), and
   deletes the row in the same statement that reads it, so a state works once, on any instance.
   It trades the code at the token endpoint with the verifier, using `client_secret_basic` when
   `FLAGSHIP_OIDC_CLIENT_SECRET` is set and a public client's `client_id` otherwise.
3. The ID token is verified, the user found or created, a session issued as for a password
   sign-in, and the browser sent to `next`, which must be a same-site path.

Every refusal redirects to `/sign-in?sso_error=<reason>` (`state`, `denied`, `failed`, `email`,
`no_role`, `disabled`, `conflict` or `unavailable`), logs the detail and counts it in
`flagship_oidc_sign_ins_total{result}`. The routes sit outside `/api` because they answer with
redirects, not JSON, and they are not registered at all without the settings.

**The sign-in page.** `GET /api/session/options` is public and answers
`{"sso": {"name": "<FLAGSHIP_OIDC_NAME>", "loginPath": "/auth/oidc/login"}}`, or `{"sso": null}`
without the settings, with `Cache-Control: no-store`. The admin UI's sign-in page reads it and,
under the password form, links **Sign in with &lt;name&gt;** to the login path with its own
`?next=` (already checked to be a same-site path), as a full page load because the answer is a
redirect. Each `sso_error` reason has a sentence for the person signing in, with an unknown one
read as `failed`. If the options can't be read, the page offers passwords alone, which always
work.

**Discovery and keys.** The provider's `/.well-known/openid-configuration` is fetched on first
use, so startup never waits on it, and kept for an hour. Its `issuer` must equal the configured
one exactly, it must offer S256 if it lists PKCE methods, and its endpoints must be HTTPS unless
they are on loopback or `FLAGSHIP_OIDC_ALLOW_HTTP=true` (for test stacks). The JWKS is kept for
its `Cache-Control: max-age`, clamped to between a minute and a day, ten minutes without one.
A token naming a key we don't have fetches the JWKS again, which is how a rotation is picked up
without waiting for the cache, but at most once every 30 seconds, so tokens with made-up key
ids can't turn us into a load generator against the provider. Concurrent callers share one
fetch, and a failed refresh keeps the keys and discovery document we already have. Fetches
time out after 10 seconds, refuse redirects and read at most 1 MiB.

**ID token checks** (OIDC Core 3.1.3.7). `alg` must be RS256 or ES256; `none`, HMAC and
everything else are refused before a key is looked at, so a public key can never be used as an
HMAC secret. Keys are imported from their public JWK members only; a key is skipped if it is for
encryption, its `alg` disagrees with its type, it is EC on a curve other than P-256, or it is
RSA under 2048 bits. ES256 signatures must be the 64-byte `r||s` form JWS uses, not DER. A
`crit` header is refused. Then: `iss` equal to the issuer, `aud` containing the client id, `azp`
equal to it when there are other audiences or `azp` is present, `exp`, `iat` and `nbf` with a
minute of leeway, a non-empty `sub`, and the `nonce` stored for this sign-in.

**Tested against a real provider.** Besides a scriptable provider on loopback, the tests run
[Dex](https://dexidp.io) in Testcontainers (`apps/server/test/dex.ts`) and sign in through it
end to end: a confidential and a public client, Dex refusing a wrong PKCE verifier, a wrong
secret and a reused code, and Dex's own ID tokens tried against the verifier with its keys.
Those cover a token for another client, a token another client asked Dex to issue with us in
its audience (Dex's cross-client trust: refused on `azp`), expiry at the edge of the leeway,
claims changed under Dex's signature, a re-signed token under Dex's `kid`, an HMAC token keyed
with Dex's public key, and `none`. Restarting Dex rotates its keys: the new `kid` is fetched,
and tokens under the dropped key stop verifying.

The Playwright run starts Dex beside the built server (`e2e/global-setup.ts`; `Dex.start` takes
the server's callback as an extra redirect URI) and `e2e/sso.spec.ts` signs in from the page in
Chromium: a deep link sends the browser to sign in, the button goes through Dex with S256, a
state and a nonce, and the browser lands back on the deep link as Dex's user with the role its
`authors` group maps to. Signing out and in again finds the same user. The same email can't sign
in with a password, and a callback this browser didn't start lands on the page with its
explanation and no session. axe checks the page with the button.

**Users and roles.** A user is found by provider and subject (`users.oidc_issuer`,
`users.oidc_subject`, unique together). Failing that, an existing password account with the
same email is linked, but only when the token says `email_verified: true`, so an unverified
address at the provider can't take over an account; linking is audited as `user.link`. If
neither exists, the user is created without a password (`password_hash` holds a marker that never
verifies; password sign-in for them is as slow as for anyone and fails the same way, and changing
a password answers `409`). An `email_verified: false` or missing email is refused.

The role comes from the groups claim (`FLAGSHIP_OIDC_GROUPS_CLAIM`, `groups` by default; a dotted
name such as `realm_access.roles` reaches into an object) through `FLAGSHIP_OIDC_ROLE_MAP`, a JSON
object of group to role. A user gets the highest role among their groups, else
`FLAGSHIP_OIDC_DEFAULT_ROLE`, else sign-in is refused. The provider is the source of truth: the
role, and the email, are brought up to date on every sign-in, audited as `user.update` under the
provider's name (`FLAGSHIP_OIDC_NAME`), and a role change ends the user's other sessions, as an
admin's change does. An admin's change to such a user lasts until their next sign-in; disabling
them in flagship still refuses them.

## The OpenAPI document and the admin client

Every `/api` route declares its operation in its route config: an id, a summary, and the same
Zod schemas its handler parses for the path, the query and the body, plus its success
statuses. `apps/server/src/openapi.ts` collects them in an `onRoute` hook and refuses, at
registration, a route with no declaration, a reused or non-camelCase id, more than one method,
or path parameters that differ from the `:names` in its URL. So the server does not start with
an undocumented route, and the document can't name a parameter the URL doesn't have.

`GET /api/openapi.json` (public) is built once, on first request, by converting all the
schemas in one pass with Zod's JSON Schema converter (draft 2020-12, which OpenAPI 3.1 uses,
in input mode so defaulted fields are optional). Bodies become named components; the core
model schemas many bodies share (`Key`, `Rule`, `Serve`, `Variant`, `RolloutPlan`, the
recursive `JsonValue`, the `ProjectExport` document) are registered first, so they appear once
and are referenced. Path and query objects are split into parameters with their constraints and
defaults. Each operation states how it authenticates (session cookie, plus the CSRF header on
writes, or a bearer token with the route's scope) and carries `x-flagship-scope` and
`x-flagship-role`; every operation's `default` response is the shared error body. Response
bodies are described as JSON objects only: the services return plain TypeScript values without
schemas, and inventing them in a second place would drift.

`packages/admin-client` is generated from a committed copy of the document.
`codegen/generate.ts` turns each component into a TypeScript type and each operation into a
method taking `{ path, query, body }`, where each part is present only when the operation has
one, and returning `Promise<void>` for 204 responses. It handles exactly the JSON Schema
subset the converter emits and throws on anything else, so a new construct can't quietly
become `unknown`. `AdminClient` supplies the transport over `fetch`: a bearer token, or a
session from `AdminClient.login` with the CSRF token added to writes, a 30 second timeout, and
`AdminApiError` carrying the status, code, request id and details. Two tests hold it together:
the server's live document must equal `openapi.json`, and the generator's formatted output must
equal `src/operations.ts`; `pnpm openapi` rewrites both. Another test drives the generated client
against the real server over HTTP.

## The command line

`packages/cli` is the `flagship` command, built on `node:util` `parseArgs`, the generated
admin client and `@flagship/core`, plus Zod for the flags-file schema (already the core's only
dependency). Each command is a small declaration (its words, its
options with help text, how many arguments it takes, and a `run` function returning both a JSON
value and text), so help, strict option parsing and `--json` work the same everywhere. The
runner finds the command by its leading words, skipping the values of global options, then
parses the whole line strictly: an unknown option or a stray argument is exit status 2, a
failure from the server or the command is 1. With `--json`, stdout holds only the result and
errors go to stderr as `{"error":{"code","message","status","requestId","details"}}`, the
server's own body passed through.

Credentials live in profiles in one JSON file (`FLAGSHIP_CONFIG`, else
`$XDG_CONFIG_HOME/flagship/config.json`, else `~/.config/flagship/config.json`). It holds session
cookies and tokens, so it is written like a private key: a temporary file is created with mode
0600 in a 0700 directory, set to 0600 again in case of an odd umask, synced and renamed over the
old one, so no reader ever sees it world-readable or half-written. Reading refuses a file other
users can access, as ssh does, and refuses fields and profile names it doesn't know rather than
guessing. A password comes from `--password-stdin`, `FLAGSHIP_PASSWORD` or a prompt with echo off,
never from an argument that would end up in shell history; a token likewise comes from
`--token-stdin` or `FLAGSHIP_TOKEN`. `login` checks a token with `GET /api/projects`: `401` means
it is no good, while `403` means it is valid but scoped to one project, which is fine. Output
never prints a token or cookie. `logout` ends the session on the server (`DELETE /api/session`)
before forgetting it, so a copied config file stops working too. A `401` later on becomes advice
to run `flagship login` again.

Precedence is the command line, then the environment (`FLAGSHIP_SERVER`, `FLAGSHIP_TOKEN`,
`FLAGSHIP_PROJECT`, `FLAGSHIP_ENVIRONMENT`, `FLAGSHIP_PROFILE`), then the profile, so CI needs no
file at all. `--reason` and `--link` become the `Flagship-Reason` (percent-encoded) and
`Flagship-Link` headers on every request of the command.

Edits keep optimistic locking. A command that changes something reads the current version and
sends it, so a change made by someone else in between gets `409 version_conflict`; `--if-version`
pins the version you looked at instead. Targeting and segment files may carry extra fields, so
the JSON `flag get` prints for one environment can be edited and passed back to `flag target` or
`cr propose`. Segment edits start from the live segment and apply `--include`, `--exclude` and
`--unlist`, and a key added to one list leaves the other, so it is never on both.

`flagship eval` fetches the environment's ruleset (`GET .../ruleset`, the `flags:read` scope),
validates it as an SDK would and evaluates it locally with `explain()` from `packages/core`.
`explain()` takes the same steps as `evaluate()` and records them: the kill switch, each
prerequisite with the variant it served, every rule tried with each clause's result (including
clauses after the first that failed, and which segments matched), and the bucket a percentage
split put the context in. Rules after the first match are not tried, as in `evaluate()`. It
lives beside `evaluate()` and reuses its helpers, so the two can't drift; tests check that its
evaluation equals `evaluate()` on 500 random rulesets and on every conformance case. It is not
used on the SDK hot path. `--ruleset` evaluates a saved snapshot
with no server at all.

## Flags as code

A flags file is YAML read by `parseYaml` in `packages/core/src/yaml.ts`, a strict subset written
for this rather than a general YAML library: block mappings and sequences, one-line flow
collections, plain, quoted and block scalars, and comments. Scalars resolve as in the YAML 1.2
JSON schema, so `on`, `off` and `yes` are strings, which matters when variants are called `on`
and `off`. Anchors, aliases, tags, merge keys, complex keys, multi-line plain scalars,
multi-line flow collections, tabs in indentation and second documents are refused with their
line and column instead of being half supported; duplicate keys are errors, and a `__proto__`
key is ordinary data. The parser records the line every path starts on, and `stringifyYaml`
writes any JSON value back so that it parses to the same value (a property test checks 500
random values).

`packages/cli/src/flagsfile.ts` checks the document against a Zod schema built from the core's
own rule, serve, variant and prerequisite schemas, and fills in what the server would: a name
equal to the key, `on`/`off` variants for boolean flags, the off variant whose value is `false`.
A variant key may stand for `{variant: key}` wherever a serve goes. Every issue carries the file,
the line and the path; unknown fields point at their own line, and for a union no branch
matched (a serve) the branch that got furthest explains the problem. Only the environments a
flag lists are managed; others keep whatever they have.

`flagship plan` reads the project (`GET /api/projects/:p`, which a project-scoped CI token may
call), each flag the file names, the flags that file managed before, and every environment's
ruleset. It compares metadata and each listed environment's targeting with `diff()` from
`packages/core`, then builds each environment's ruleset as it would be afterwards and runs
`validateRuleset` on it, so unknown variants and segments, prerequisites on missing flags and
cycles are reported at the file's lines before anything is written. A problem in live targeting
the file leaves alone (a variant removed that another environment still serves) is reported on
the flag's `variants`.

A flag an apply touched records `managedBy` (`PUT .../flags/:f/managed-by`): the file's
`source`, the metadata version and each managed environment's targeting version after the
apply. It is a column beside the flag, not part of what SDKs evaluate, so it doesn't bump the
flag's version. Drift is a difference whose live side has a newer version than the record: it
was changed outside the file, by the console's kill switch or the API. A difference at the
recorded version is just an edit to the file. A flag the record names under this source but the
file no longer lists is reported, and archived with `--prune`. A flag another source manages is
refused unless `--take-over`.

`flagship apply` plans and then writes, or applies a plan saved with `plan --out` exactly as
reviewed. Every write sends the version the plan read (or the version the previous write
returned), so anything changed in between stops apply with `409 version_conflict` and the advice
to plan again; nothing is overwritten. Writes run in phases that are each valid on their own:
creates and restores; metadata, keeping any variants the file drops while targeting still
serves them; targeting; then removing those variants; archives; and the record. Protected
environments get a change request instead of a write, and a plan first looks for an open request
for that flag and environment that already proposes the same targeting, so applying twice
proposes once. Changes are recorded with the reason `flagship apply from <source>` unless
`--reason` gives one. A second apply with nothing to change writes nothing at all, not even an
audit entry. `plan --check` exits with status 3 when applying would change something, for a
scheduled drift check.

The console locks a flag that has a record: targeting, rules and settings are read-only, with a
banner naming the file. The kill switch stays available for incidents (the next plan shows that
as drift), and an editor can hand the flag back to the console (`DELETE .../managed-by`). The
lock is in the console, not the API: the API's own version checks already protect edits, and
the record lets plan report anything that went around the file.

### The sample repository

`examples/flags-as-code` is what a service repository looks like once its flags are code, and
the end of `examples/demo.sh` runs it against the Docker stack. Everything its CI does is in
`ci.sh`, which the workflow calls and the demo calls the same way, so the demo tests the
sample's CI rather than a copy of it. Pull requests and the daily drift check use a token that
can read flags and upload code references but not write flags; only the `main` job, in its own
GitHub environment, holds the token that applies. The accessor check runs first and needs no
token, so a pull request that changes `flags.yaml` without regenerating `src/flags.ts` fails
before anything is read from the server. `main` plans with `--out` and applies that file, so
the applied plan is the one in the log, and two pushes in a row apply one after the other
(a concurrency group) instead of racing; if they did race, the second would stop on the version
check. Both plan with `--prune`, so deleting a flag from the file is reviewed as an archive.

The accessors and code references meet in one place: the app never names a key, it calls
`flags.searchV2(...)`. `flagship scan` takes the names codegen derives from each key and counts
`.searchV2(` in TypeScript and Go files as a reference to `search-v2`, so the Code tab lists the
call sites and not the generated module, which the scan skips. Removing a flag is still safe,
because regenerating drops the accessor and the compiler reports every call to it.

## Code references

`flagship scan` walks the repository on the main thread and hands batches of 128 paths to worker
threads, which read each file, skip binary ones (a NUL in the first 8,000 bytes, as git decides)
and ones over 1 MiB, and find candidates with one pattern: a key-shaped token between matching
quotes or backticks. A set lookup decides whether it is a flag, so the cost does not grow with
the number of flags, and a key inside a longer string (`"new-checkout-2"`) is not a reference.
In `.ts`, `.tsx`, `.mts`, `.cts` and `.go` files a second pattern, `.name(`, is looked up the same
way in a map from codegen's camel-case and Pascal-case names to keys. The match is by name only,
without types, so a key called `filter` also matches `array.filter(`; `--no-accessors` turns the
pattern off. A name that two keys share is dropped from the map. Files whose first line is the
codegen header are skipped whole.
One worker starts at first; another starts whenever every running worker has four batches
queued, up to the CPU count (at most 8), so a small repository costs one thread. Results are
merged in walk order and the walk is sorted, so the same tree always gives the same upload.

The walk honours `.gitignore` files the way git does, without running git:
`packages/cli/src/gitignore.ts` compiles each pattern (anchoring, `**`, bracket expressions
with ranges and POSIX classes, `!`, directory-only patterns and escapes) to a regular
expression, deeper files override shallower ones, the last match wins, and an ignored directory
is never entered, so nothing under it can be re-included. `.git/info/exclude` and `--exclude`
patterns apply too; `.git` and symbolic links are never followed. A test compares the walk with
`git ls-files --others --exclude-standard` on a tree built to exercise each rule.

References near each other merge into hunks: the matching lines with up to five lines of context
on each side (two by default), at most 50 lines a hunk, each line cut to 500 characters. An upload
keeps at most 100 hunks per flag and 20,000 in total, every count in full; the scanner trims to
fit and the server's schema (`packages/core/src/codeRefs.ts`, shared by both) refuses anything
past it, including absolute or `..` paths and match lines outside their hunk. `--no-source`
sends only paths and line numbers, for code that should not leave the repository.

The server keeps one row per branch of a repository (`code_reference_branches`) and one per flag
in it (`code_references`, by key, since flags are archived rather than deleted). `PUT
/api/projects/:p/code-references` replaces a branch in one transaction, so the flag page shows
the old scan or the new one, never a mix. Uploads to a project take turns on the project row, so
the limit of 500 branches holds; past it an upload for a new branch is refused rather than
evicting one, and `flagship refs delete` (or `DELETE` with the repository and branch) removes
merged ones. Keys that name no flag are refused. Uploading needs the `code-references:write`
scope (editor), and reading needs only `flags:read`, so a scanning token can't change flags.
Uploads are not audited: they describe the code, not the flag, and CI makes one per push.

The repository, branch and commit come from the options, then the GitHub Actions environment
(`GITHUB_HEAD_REF` on pull requests, `GITHUB_REF_NAME` on pushes), then git; the repository
name drops any credentials from the origin URL. For GitHub, GitLab and Bitbucket a link template
(`{commit}`, `{branch}`, `{path}`, `{line}`) is filled in by default; the server accepts only
http and https templates, and the console opens links with `noopener`.

## Typed accessors

`flagship codegen` (`packages/cli/src/codegen.ts`) turns the flag list into source: from the
server (the flag list, then each flag eight at a time, archived ones left out) or from a flags
file read by the same parser as `plan`. Flags are sorted by key and nothing else goes into the
output (no time, version or command line), so the same flags always give the same bytes and
`--check` can compare the file on disk byte for byte, reporting the first line that differs and
exiting with status 3, like `plan --check`.

A key becomes an identifier by splitting on anything but letters and digits: `new-checkout` is
`newCheckout` in TypeScript and `NewCheckout` in Go, and a leading digit gets `flag`/`Flag` in
front. Keys that differ only in separators or case would collide, so every generated name (for
Go also `Key…`, `…Value` and one constant per string variant) is checked and a clash is an error
naming both flags, never a silent overwrite.

TypeScript gets `FlagValues` (key to value type), `FlagKey`, `FLAG_KEYS`, and accessor factories
over two small interfaces, `ServerEvaluator<C>` and `BrowserEvaluator`, that `FlagshipClient` and
`BrowserClient` satisfy structurally, so the module imports nothing. A string flag's type is the
union of its variant values; since the evaluator only ever serves a variant or the fallback, the
accessor checks the value against that list and returns the fallback for anything else, so a
variant added after generation cannot reach an exhaustive `switch`. JSON flags are typed as the
union of their variants' shapes (literals widened), numbers as `number`. Descriptions become JSDoc
with `*/` broken up. A test compiles the output against the real SDK clients under the repo's
strict settings with `noUnused*` on, including `@ts-expect-error` lines for a wrong value, a
missing context and a server-only flag in the browser.

Go gets a `Code generated ... DO NOT EDIT.` header, key constants, a `Keys` slice, a named string
type with a constant per variant for string flags, and `Flags[C]` with one method per flag over
`Evaluator[C]` (`BoolVariation`, `StringVariation`, `NumberVariation` with `float64`,
`JSONVariation` with `any`), the method set the Go SDK implements. String accessors `switch` on
the distinct values and fall back otherwise. The text is written as gofmt prints it: const blocks
padded to gofmt's columns, strings quoted for Go (lone surrogates, which UTF-8 cannot hold,
become U+FFFD), and doc comments kept to one unindented paragraph so gofmt finds no heading, list
or code block in a description. Tests run `gofmt -l`, `go vet` and `go test` on the output for a
fixed project and five seeded random ones with awkward keys, values and descriptions, so CI
installs Go.

## Change requests

An environment can require approvals (`PUT .../environments/:env/approvals`, admins, zero to
five). Above zero it is **protected**: targeting edits, segment edits (create, update, delete)
and new scheduled changes there are refused with `403`, and targeting and segments change only
through change requests. The kill switch still
works directly, because nobody should wait for a review in an incident, and it is audited
like any other change.

A change request proposes the whole targeting of one flag in one environment
(`POST .../flags/:flag/environments/:env/change-requests`), or a whole segment there
(`POST .../environments/:env/segments/:segment/change-requests`). It records what it started
from (`base`) and that version (`baseVersion`, which must be live when it is proposed), so
reviewers see exactly what would change. A segment request can also create a segment
(`baseVersion` 0, `base` null) or delete one (`segment: null`); a delete a flag still depends on
is refused when proposed. It is validated against the whole
ruleset when proposed, rebased and applied.

- **Reviews** are comments, approvals or requests for changes, each for the revision the
  reviewer saw. A reviewer's standing decision is their latest approval or request on the
  current revision. Authors can comment but cannot approve or reject their own request.
- **Apply** needs `max(1, required_approvals)` distinct approvers and no standing request for
  changes. It goes through the normal write path with `baseVersion` as the precondition, so a
  request whose target moved on is refused, and of two requests from one base only the first
  lands. The request row is locked first, so two applies of one request give one winner.
- **Stale detection** compares `baseVersion` with the live version. A segment deleted and
  created again starts over at version 1, so for segments the live content is compared with
  the base too. A stale request shows
  what changed live since its base and runs a three-way merge (base, proposal, live).
  Objects merge field by field; rules merge by `id` and prerequisites by `flag`, so edits to
  different rules don't conflict, and an order change on one side is kept. Segment members
  merge as sets, so each side's additions and removals all apply; a segment rule merges by
  `id`. Deleting a segment the other side edited, or two sides creating one differently, is
  a conflict on the whole `segment`. A part both sides changed differently is a conflict,
  reported with all three values.
- **Rebase** writes the merge as a new revision on the live base when there are no conflicts.
  Approvals of the old revision no longer count, so the merged result is reviewed again.
- **Close**: the author or an admin can close an open request without applying it.
- **Write roles**: in an environment with a write role, only its holders approve and apply (see
  [Environment write roles](#environment-write-roles)); anyone with editor proposes.

Every step is in the target's audit history (`flag.change_request.open` or
`segment.change_request.open`, then `.approve`, `.request_changes`, `.apply`, `.rebase`,
`.close`), and the apply entry holds the targeting or segment before and after like any edit.

## Reasons and audit search

Every write can say why. Two request headers carry it, so no request body changes shape and a
`DELETE` can carry them too: `Flagship-Reason` (percent-encoded UTF-8, 1 to 1,000 characters
after trimming) and `Flagship-Link` (an `http` or `https` URL of at most 2,000 characters, such
as a ticket or incident). Malformed values are refused with `400` and a field path such as
`header.flagship-reason`, before anything changes. Both go on the change's audit entry.

An admin can make them mandatory per environment (`PUT .../environments/:env/change-notes`,
`{"requireReason": true, "requireLink": false}`); the setting is in the project listing and
in exports. Then targeting edits, the kill switch, segment writes and new scheduled changes
there without them are refused with `400`, naming what is missing. A change request's title
stands in for its reason, so only a required link has to come with the proposal. The request
keeps the reason and link it was proposed with, and its apply is recorded with them (the
title when no reason was given), not with whatever the person pressing Apply sent.
Project-level changes (flag names, archiving) have no environment and never require one.

`GET /api/projects/:p/audit` searches the log, newest first:

| Parameter         | Matches                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `flag`, `segment` | one target (not both)                                                   |
| `actor`           | the exact actor name                                                    |
| `q`               | words in the action, target, actor, reason and link (web-search syntax) |
| `from`, `to`      | entry time, `from` inclusive and `to` exclusive (ISO 8601 with offset)  |
| `cursor`, `limit` | the `next` value of the previous page; 1–200 entries (50)               |

Text search uses a generated `tsvector` column with a GIN index and the `simple`
configuration, so keys and names match as typed and nothing is stemmed. Separators inside
words (`.-_/:@#?&=+~%`) become spaces before indexing, and the query is rewritten the same
way with each such word made a phrase: `INC-42` finds "inc 42" in that order, and
`kill_switch` finds `flag.kill_switch`. `"quoted phrases"`, `-word` and `or` work as in
`websearch_to_tsquery`.

Pages are keyset pages on `(created_at, id)`: the cursor is the last entry's
microsecond-precision time and id, so a deep page costs what the first does and entries with
the same timestamp are neither skipped nor repeated. The project, target and actor filters
each have a B-tree index in that order, so a date range is an index range and the first 50
matches end the scan. The response asks for one entry more than the page to tell whether
`next` is null.

## The audit chain

The audit log is tamper-evident. Every entry is linked into one chain across all projects:
it gets a sequence number, gapless from 1, and a hash, SHA-256 over a version line, the previous
entry's hash and the entry's fields as canonical JSON (RFC 8785, the same canonical form as the
ruleset checksum): sequence number, id, the exact microsecond time, project, environment, actor
id and name, action, target, reason, link, snapshot kind, and the before and after JSON. The
format lives in `packages/core/src/auditChain.ts`, so the server that links and the command line
that verifies share it. Changing one byte of an entry changes its hash; removing or reordering
entries leaves a gap or a link that doesn't match.

Entries are linked after they commit, not while they are written. The `audit.chain` consumer on
the event bus takes committed entries in the bus's order (transaction id, then entry id, below
the oldest running transaction; see [the event bus](#the-internal-event-bus)) and, in the
transaction that advances its position, sets `chain_seq`, `chain_prev` and `chain_hash` on each
entry and moves the head in `audit_chain`. The consumer's row lock makes the chain linear
however many instances run it, and no writer waits on a chain-wide lock, so a change costs what
it did before. An entry is linked within one bus round of its commit, normally milliseconds;
until then it is simply not in the chain yet. The consumer started at the very beginning of the
log, so entries from before the chain existed are linked too, oldest first. Tests commit 40
changes at once through two instances whose buses drain throughout, so their linkers race, and
check the chain stays gapless, each entry linked to the one before, in exactly the bus's (transaction
id, entry id) order; and they hold one transaction open with three entries while five later
changes commit, and check none of those is linked before it commits, after which its three entries
come first and together.

**Checkpoints.** With `FLAGSHIP_AUDIT_SIGNING_KEY` set (a base64 32-byte Ed25519 seed from
`flagship audit keygen`, or a PKCS #8 PEM private key), an hourly housekeeping turn signs the
chain's head once per UTC day: `flagship-audit-checkpoint-v1`, the day, the sequence number and
the hash, each on its own line, signed with Ed25519 from `node:crypto`. The day is the primary
key of `audit_checkpoints`, so of several instances the first one wins and the others insert
nothing. A checkpoint names its key by the first 16 hex digits of SHA-256 over the raw public
key. Someone who can write to the database can still change entries after the last checkpoint
and relink everything after them, but not entries a checkpoint covers: that needs the private
key, which is in the server's environment and never in the database. Without a key the chain
is still kept and verified, only nothing is signed.

**Export.** `GET /api/audit/chain?after=SEQ&limit=N` (1–5,000, default 1,000) pages the linked
entries in chain order, each with `prev` and `hash`, and `GET /api/audit/checkpoints` gives the
head, the checkpoints and the current public key. Both are for admins everywhere (API tokens
need `audit:read` and an admin owner, and no project limit), since the chain holds every
project. `flagship audit export [--out FILE]` reads the checkpoints first and then pages the
chain, so every checkpoint it writes names an entry it also writes, and writes JSON lines: a
header (format `flagship-audit`, version 1, the head when the export began, the server's key for
information), one line per entry, then one per checkpoint.

**Verify.** `flagship audit verify FILE [--public-key KEY]...` recomputes the chain and stops at
the first broken link, naming its line and audit entry id, with exit status 1:

| Problem                                          | What verify says                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------- |
| an entry's fields were changed                   | `entry 5 does not match its hash: it was changed`                    |
| an entry was changed and its hash recomputed     | `entry 6 does not link to entry 5: the chain was changed at or…`     |
| the newest entry was changed and rehashed        | `entry 9 does not match the head the export started at: it was…`     |
| entries were removed                             | `entry 7 follows entry 4: 2 removed`                                 |
| entries were moved                               | `entry 2 follows entry 3: out of order`                              |
| everything after an entry was rewritten          | `the checkpoint of 2026-12-20 (entry 4) does not match the…`         |
| entries were cut from the end                    | `the checkpoint of … is past the last entry`, or the header's head   |
| a checkpoint was forged or signed by another key | `… has a bad signature`, `… is signed by key …, which was not given` |

The head is read from `audit_chain` before the chain is paged, so it names an entry the export
holds; that entry must have the head's hash, which catches the newest entry being changed and
rehashed when nothing after it links to it. Someone who also moves the head can relink every entry
after the last checkpoint and verify won't notice until the next checkpoint signs a different hash:
the checkpoint is what fixes the past. Removing the oldest entries looks the same as retention:
verify passes and counts the checkpoints before the first entry as expired.

Tests change, delete and reorder rows in Postgres (fields, the microsecond time, chain positions,
the end of the log with and without the head moved back, a relinked chain with the checkpoint's
hash rewritten to match) and check verify names the first broken entry; property tests over random
chains check that any changed field, removal or move is reported at the first line it affects and
never before, and that a relinked chain passes exactly when no checkpoint covers the changed entry.

Against the Docker stack, `examples/audit.sh` (the end of `examples/demo.sh`) does the same from
outside. `docker-compose.yml` gives both instances a demo-only signing key, and the script holds
its public half. It waits for today's checkpoint, restarting the first instance if a fresh stack
was empty at its first housekeeping turn. Then it exports with an `audit:read` token and verifies
with the pinned key. It also checks that three tampered copies exit 1 with the expected break:
an edited reason (the entry's own hash), a removed entry (the gap), and an edited first entry with
every later hash and the header's head recomputed (only the signed checkpoint disagrees).

Keys are PEM files or the raw 32-byte key in base64; pass several after a rotation. Without a
key the chain and the checkpoints' hashes are still checked, and the result says the signatures
weren't. Pin the public key `keygen` printed rather than trusting the one an export carries.

Retention drops whole months of the audit log, which removes the oldest part of the chain, so
an export may start after entry 1. Each entry keeps the previous hash on its row, so the oldest
entry left is still checked, and checkpoints older than it are counted as expired rather than
failed. Linking follows commit order and partitions follow entry time, which agree except for a
transaction that started before a month boundary and committed after another that started after
it; if retention drops exactly that month, verify reports a gap there. Moving rows out of the
default partition copies every column, so links survive it.

## Rollback

An audit entry that changed something live is a snapshot: its `before` and `after` hold the
whole state of what it changed, and its `snapshot` column says which kind that is. `flag` is a
flag's settings (name, description, variants, client-side), `targeting` is its targeting in one
environment, and `segment` is a segment, where a missing side means the segment did not exist.
Every live write sets it: targeting edits, the kill switch, scheduled changes, change request
applies, segment writes, flag creation and settings edits, and restores themselves. Change
request openings and reviews carry a proposal rather than live state, so they are not
snapshots, nor are archiving, keys or environment settings. Migration `008_audit_snapshots`
marks earlier entries of the snapshot actions, which already stored whole states. Nothing is
stored twice: the snapshot is the entry's own `before` and `after`, so restoring costs no extra
space on the audit log.

`GET /api/projects/:p/audit/:id/restore?to=before|after` (any role) is the review: the state
it would write, the live state and version it was computed against, the diff from live to
restored, and how many approvals the environment needs. `unchanged` says the live state already
matches. `POST` with `{"to", "baseVersion", "title"?, "description"?}` (editors) restores it:

- `baseVersion` must still be live, so a restore reviewed before someone else's edit is
  refused with `409` and re-reviewed rather than silently overwriting that edit.
- In an unprotected environment it writes through the same path as an edit, under the
  environment lock, recorded as `flag.config.restore` or `segment.restore` with the reason and
  link headers the environment may require. Flag settings use `flag.settings.restore`.
- In a protected environment it opens a change request instead (`201`, `outcome: "proposed"`),
  titled after the entry unless a title is given, and described with who made the original
  change, when and why. The decision is taken under the environment lock, so turning protection
  on can't race a restore. The request is then reviewed and applied like any other, and the
  author cannot approve it.
- The restored state is validated against today's ruleset like an edit: targeting that uses a
  segment, prerequisite or variant deleted since is refused with `400` and the reason, and so is
  deleting a segment (restoring the state before it was created) that a flag still uses.
- Restoring the state before a flag was created is refused; archive the flag instead.
  Restoring what is already live is refused too, so a double click records nothing.

### Incident drill

`examples/demo.sh` runs the whole loop against the Docker stack, with the app on
the second instance watching the flag. Production is protected with one approval and a
required reason and ticket link, and a second user (an editor) is created.

1. **Break**: the editor proposes targeting that serves `on` to everyone. Their own approval
   gets `403` and applying it unapproved gets `409`; the admin approves, the editor applies,
   and the app serves 1000/1000.
2. **Find**: one History query, `?flag=new-checkout&q=launch&actor=<editor>&from=<start>`,
   returns the request's `open` and `apply` entries with the reason and ticket; the
   `apply` entry is the restorable one. On the demo's small log it answers in about 5 ms; the
   audit benchmark covers the same filters on a million entries.
3. **Restore**: the restore review shows the diff back to the targeting before that entry and
   that one approval is needed. The admin's restore opens a change request (`201`) that the
   admin then can't approve (`403`); the editor approves, the admin applies, and the app
   serves 0/1000 about 100 ms later on the same checksum as both instances.

The drill's History, oldest first, reads as the incident did: open, approve and apply of the
launch under its reason, then open, approve and apply of the rollback under its own. Finally
the demo lifts production's protection, and since the earlier steps edit production
directly, a run that stopped during the drill is cleaned up when the next one starts.

## Scheduled changes

A scheduled change sets `enabled`, the default rule or the rule list of one flag in one
environment at a future time (within a year). It is validated when created, to catch typos,
and again when it runs, because the flag may have changed in between.

Each instance runs a worker loop. It claims one due row at a time with
`FOR UPDATE SKIP LOCKED` in its own transaction, so any number of instances can run it and a
change is applied exactly once (the test races two workers on one row). The apply goes
through the same path as a manual edit, with its validation, version bump, stream patch and
audit entry (actor "Scheduled by alice"), inside a savepoint. If the change no longer validates
(say its segment was deleted), the savepoint is rolled back and the row is marked `failed`
with the reason. A failure isn't retried forever, and the UI shows it. Archiving a flag
cancels its pending changes.

## Progressive rollouts

A rollout plan steps one serve of a flag in one environment (the default rule or one rule, by
id) from a small share to everyone: a variant to roll out, the baseline everyone else keeps,
an optional `bucketBy`, and up to 20 steps whose weights strictly grow and end at 100%. Each
step but the last has a hold of 1 minute to 30 days. A step writes
`[variant: w, baseline: 100% - w]`, variant first, so with the sticky bucketing above a
context gets the variant exactly when its bucket is below `w`, and raising `w` only adds
contexts. The last step serves the variant outright, so a finished rollout leaves the flag
plainly on. A property test checks over random step lists, salts and keys that nobody who had
the variant at one step loses it at a later one, and a server test checks the same over
3,000 contexts bucketed by `org`, with every company kept together.

Starting a plan applies its first step in the same transaction, so the response shows it
live; starting needs the flag on, and like scheduled changes it is refused in a protected
environment. `rollout_plans` keeps the step applied last and, while active, `next_at`.
The scheduler loop claims a due plan with `FOR UPDATE SKIP LOCKED`, takes the environment
lock, re-reads the flag and applies the next step through the normal write path (validation,
version bump, stream patch, audit entry by "Rollout by alice") in a savepoint, then moves
`step` and `next_at` in the same transaction. Another instance skips the claimed row, and
once it commits the row is no longer due, so each step happens once (the test races two
instances through a whole plan and counts one audit entry per step). A property test goes
further: random step lists and holds, random clock moves with each tick run on a random
subset of three instances at once, and the kill switch thrown and the plan resumed at random
points. A model of the plan predicts the live step, the status and `next_at` after every
move, and the test checks them against the stored plan, the live serve, the audit trail
(each step's serve exactly once, in order) and 300 evaluated contexts (nobody leaves the
variant, companies stay together under `bucketBy: org`). Through the Node SDK over the real
stream, a scheduler-driven plan keeps the same guarantees, and the first exposure the SDK
reports for each context is the variant it got at the step it first showed up at; contexts
first seen at 100% report none, since no split bucketed them.

Before stepping, the loop checks what it is about to build on. If the flag is off the plan
pauses (`kill_switch`); turning the flag off also pauses it at once, inside the write that
turned it off, and turning it back on does not resume it, because whoever turned it off had
a reason. If the targeted serve no longer matches the step the plan applied, someone edited
it by hand: the plan pauses (`edited`) rather than overwrite the edit, and won't resume over
it. A targeted rule that was deleted, or a step that no longer validates, fails the plan with
the reason. Resuming restarts the current step's hold. Cancelling leaves the targeting where
the plan reached, and archiving the flag cancels its plans. One plan per flag and environment
can be live (active or paused), held by a partial unique index as well as the check under
the environment lock.

Lock order keeps this free of deadlocks: the scheduler and pause, resume and cancel take the
plan row, then the environment; a write that holds the environment and pauses or cancels
plans (the kill switch, archiving) skips plan rows that are locked rather than waiting, since
the holder re-reads the flag after it gets the environment. Environments are locked
`FOR NO KEY UPDATE`, which serialises writers but doesn't block the foreign key checks of
audit entries written by other transactions.

## Guarded rollouts

A plan can carry up to five guard metrics, stored in its plan document. Each names an event
the SDKs track and what it measures per exposed context, as experiment metrics do: the share
of contexts that sent it (`conversion`), how many times (`count`) or the sum of its values
(`value`), over the 7-day attribution window. `worse` says which way is a regression (an error
rate goes `higher`, a checkout rate `lower`), `threshold` is the relative change the rollout
tolerates (0.1 is 10%), `minContexts` (100 by default) is how many exposed contexts each
variant needs before the guard judges, and `action` pauses the plan or rolls it back.

**When guards run.** `services/guards.ts` runs at the end of every rollup turn. It checks the
active guarded plans whose flag that turn rolled up, plus any not checked for 15 minutes,
since another instance may have rolled the flag up and stopped before checking. It reads the
rollup for contexts first exposed from `guard_from` on, which is when the plan started.

**When a guard breaches.** It compares the variant with the baseline using the delta-method
interval for the relative lift. It breaches only when that whole interval lies past the
threshold in the bad direction. If the baseline mean is 0, the relative change is undefined.
In that case a `higher` guard breaches once Welch's interval for the difference is above 0,
and a `lower` guard cannot breach.

Guards are read again after every rollup, so they use 99% intervals rather than the 95% the
experiment console uses. That keeps repeated looks at a healthy rollout from pausing it. They
are still repeated looks, not a sequential test: the minimum sample and a non-zero threshold
are what keep the false alarm rate low. Sequential testing is planned for week 25.

**Known bias.** Exposures are first exposures, so a context that saw the baseline before a
step moved it to the variant still counts as baseline. That dilutes the difference, which
makes a guard slower to fire but never makes a healthy variant look worse.

**Acting on a breach.** The check claims the plan row with `FOR UPDATE SKIP LOCKED` and then
takes the environment lock, the same order the scheduler uses. A plan someone else holds is
skipped until a later turn. What happens next depends on the action:

- **Pause.** The plan pauses with reason `guard`.
- **Rollback** (when any breached guard asks for it). The check writes the baseline to the
  targeted serve through the normal write path: validation, version bump, stream patch, and a
  `flag.rollout.rollback` audit entry by "Rollout guard on a plan by alice". The plan ends as
  `rolled_back`, and the flag is free for a new plan.
  - If the serve was edited by hand since the step, the check leaves it alone and pauses the
    plan instead, with a note saying why. It does the same when the write is refused.

In both cases the breached readings are stored on the plan (`guardBreach`) and in a
`flag.rollout.guard` audit entry, so webhooks receive them too. Each reading carries both
means, the exposure counts, the lift, both intervals and the p-value.

`GET .../rollout-plans/:id/guards` shows what every guard reads now, including `waiting`.

**Resuming.** You can resume a plan a guard paused. Resuming moves `guard_from` to the next
whole hour, so the evidence that paused the plan doesn't pause it again: the guards judge only
contexts first exposed after that.

**Tests.** `guards.test.ts` runs against Postgres and covers:

- a pause with its audited values;
- a resume that ignores old evidence but pauses on a fresh regression;
- a rollback that SDK evaluation sees, followed by a new plan on the same flag;
- a rollback refused over a hand edit;
- healthy and waiting readings;
- plans held by another transaction;
- the touched-or-stale selection;
- a failing check that does not stop the next plan.

The breach rule is also tested on its own across kinds, directions, thresholds and zero
baselines. `flagship_rollout_guard_checks_total{result}` counts the outcomes.

### Rollback demo against the Docker stack

The demo then starts a plan on a new flag in production: 20%, then 50%, then 100%, an hour
per step, with one guard: `checkout-error` as a conversion, `worse: higher`, threshold 0.25,
`minContexts` 100, `action: rollback`. `examples/node-app/checkout.mjs` sends 3,000 shoppers
through the Node SDK on the second instance; as in the experiment demo the outcomes are
fixed, not drawn, so exactly 10% of those served `on` and 1% of those served `off` track
`checkout-error`. The next rollup turn (every 5 seconds in the compose stack) feeds the guard,
which finds the error rate's lift interval far past +25% and writes `off` back to the default
rule. A typical run reads 10.0% of about 600 against 1.0% of about 2,400, a lift of about
+900% with a 99% interval near [+290%, +1580%], and rolls back within 5 seconds of the
checkouts being sent. The demo checks that:

- the plan reads `rolled_back` with `rolledBack: true` and every reading's lower bound past
  the threshold;
- the checkout app, which keeps following the flag, serves `on` to 0 of its 3,000 shoppers;
- both instances serve the same ruleset;
- History has `flag.rollout.rollback` and `flag.rollout.guard` by "Rollout guard on a plan
  by Admin";
- the receiver verifies both events, the guard one with its readings;
- a new plan can start on the flag (the demo cancels it again).

The margin is wide: with about 600 contexts on the new path the 99% lower bound sits near
+290%, more than ten times the threshold, and bucketing variation of a few dozen contexts
either way doesn't move it near the line.

## Exposure events

Exposures (which variant was served) let the UI show a per-variant count. SDKs aggregate in
memory, counting per flag and variant, and send counts, not events: a busy service evaluating
a flag a million times a minute sends one row per variant per flush.

The server folds batches into a bounded in-memory map keyed by environment, flag, variant and
hour, and writes it every two seconds as multi-row upserts
(`count = exposure_counts.count + excluded.count`). The bound is on distinct rows, which is
what costs memory. A batch that would cross it is refused **whole** with `429` and
`Retry-After`: the SDK keeps it and retries, so nothing it was told was accepted is lost, and
nothing is half-applied. A failed flush puts its rows back. Timestamps older than a week or
more than five minutes in the future are dropped and counted.

The SDKs bound their side too: at most `maxExposureKeys` distinct pairs between flushes, then
new pairs are dropped and counted (`droppedExposures`). They back off exponentially on errors
and honour `Retry-After`. The browser SDK also flushes with `sendBeacon` when the page is
hidden, posting `text/plain` (no CORS preflight) with the client key in the query string.

Counts are per instance until flushed, so a crash loses at most one flush interval. For a
feature count that is the right trade against a write per request.

## Conversion events and first exposures

Experiments need two more things than counts: which variant each context saw **first**, and
what it did afterwards. Both travel on `POST /sdk/v1/events`, next to the counts, as two more
optional lists. One request carries up to 1,000 items in all.

```json
{
  "events": [{ "flag": "checkout", "variant": "b", "count": 40, "at": 1794537600000 }],
  "exposures": [{ "flag": "checkout", "variant": "b", "key": "user-17", "at": 1794537601234 }],
  "conversions": [
    {
      "id": "1b4e28ba-2fa1-11d2-883f-0016d3cca427",
      "event": "purchase",
      "key": "user-17",
      "value": 25.5,
      "at": 1794537659000
    }
  ]
}
```

**First exposures.** An SDK reports a context's exposure to a flag once, and only when a
percentage split bucketed it (reason `SPLIT`). Contexts served a fixed variant by a rule or
the kill switch aren't part of any experiment, and leaving them out is what keeps this cheap:
one row per bucketed context and flag, not one per evaluation. The SDK remembers the pairs
it has reported in a set of `maxSeenContexts` (10,000 on servers, 1,000 in browsers), oldest
forgotten first. Forgetting one only means it may be reported again, which costs one row
update.

The server keeps the **earliest** report per (environment, flag, context): pending reports
are merged in memory, and the upsert into `experiment_exposures` replaces a row only when
`(first_at, variant)` sorts before the stored one. So the result doesn't depend on which
instance or which retry reports first, and two reports at the same millisecond agree on the
smaller variant key. A context first bucketed into `off` at 10% that a later step moves to
`on` still counts for `off`, which is what an experiment needs: its conversions belong to the
variant it was assigned when it entered.

**Conversions.** `track(event, context, value?)` in the Node SDK and `track(event, value?)` in
the browser SDK (for the current user) queue a conversion with a random id, the event key, the
context key, an optional value (a price, a duration; finite, at most 10^15) and the time.
Rows go into `conversion_events` with `ON CONFLICT (environment_id, id, occurred_at) DO
NOTHING` (the time is in the key because the table is partitioned on it; see
[Retention](#retention)), and pending conversions are keyed by id too, so a batch whose
answer was lost and is sent again, with the same ids and times, is stored once. They are stored raw because attribution depends on when each context was
first exposed, which may be reported later than the conversion.

**Attribution.** `attributedConversions` joins the two tables: a conversion counts for the
variant a context was first served, if it happened at or after that exposure and inside the
window (`occurred_at >= first_at` and `< first_at + window`). Conversions before the first
exposure, outside the window, or from contexts never exposed count for no one. The result per
variant is exposed contexts, converted contexts, conversions and the sum of values. The
`conversion_events (environment_id, context_key, occurred_at)` index serves the join.

**Backpressure** works as for counts. First exposures and conversions share one bounded
queue of `FLAGSHIP_EVENTS_QUEUE_LIMIT` pending records (a report already pending takes no
more room), flushed on the same interval. A request is checked against both queues before
anything is added, and is refused whole with `429` and `Retry-After` if either is full, so
the counts in it aren't taken without its conversions. A failed flush puts records back, and
since both writes are idempotent, a flush that failed half way is safe to repeat.
Timestamps more than a week old or five minutes ahead are dropped, as for counts.
`flagship_experiment_events_total{kind,result}` and `flagship_experiment_queue_entries`
expose both sides.

The SDKs bound their buffers at `maxEvents` first exposures plus conversions (10,000 on
servers, 1,000 in browsers) and count what they drop (`droppedEvents`); `track()` returns
false then, and for an invalid event key or value. A batch waiting to be retried keeps its
place, so newer events are the ones dropped. Requests are packed to at most 1,000 items and
about 200 KB, under the server's 256 KiB body limit even with 1,024-character context keys.
In browsers, `sendBeacon` batches are packed to 60 KB (browsers cap a beacon at about 64 KB).
`sendExposures: false` turns off counts and first exposures but not `track()`.

A client key can report exposures and conversions for any context key, as any client-side
analytics can; results should be read with that in mind for client-side flags.

## Hourly experiment rollups

Reading results straight from the raw tables means joining every exposed context to its
conversions on each request, which grows with the experiment. Instead each instance rolls
results up as events arrive, and results read the rollup.

**What a row holds.** Rows are keyed by **cohort hour**, the UTC hour of a context's first
exposure, and variant: `experiment_rollup_exposures` counts the contexts first exposed in
that hour, and `experiment_rollup_conversions` has, per event key, the contexts that
converted, their conversions, the sum of their values, and the sums over contexts of the
square of each context's value total and of its conversion count. Keying by the exposure
hour rather than the conversion's puts every context in exactly one row, so those sums of
squares add up across hours, which per-context variances (Welch's t-test, the delta method)
need. A conversion counts if it happened at or after the first exposure and within 7 days
(`ATTRIBUTION_WINDOW_MS`, half-open). The window is fixed, so rows written by any instance
or release mean the same thing; summed over all hours, the rollup equals
`attributedConversions` with that window.

**What gets recomputed.** An hour is recomputed whole from the raw tables, never
incremented, so redoing one is harmless. Writes say what they touch from statement-level
triggers, in the same transaction as the data, one insert per statement:

- inserting a first exposure marks its hour in `experiment_rollup_dirty`, and an earlier
  report that moves one marks both the hour it leaves and the hour it enters;
- inserting conversions queues each context, with the range of times, in
  `experiment_rollup_pending`. A retried conversion inserts nothing and queues nothing.

The worker turns pending contexts into marks in one statement: it deletes a batch of
pending rows and marks every hour holding a first exposure of that context that a
conversion in the range could count for. That statement has one snapshot. If the exposure
it needs commits later, the exposure marked its own hour when it was written, and the
conversion was committed before (its pending row was visible), so the hour's recompute
sees both either way. Conversions that arrive before their exposure are picked up the same
way.

**Across instances.** The worker takes the oldest mark with `FOR UPDATE SKIP LOCKED` in a
`REPEATABLE READ` transaction, takes a transaction-scoped advisory lock on that flag and
hour (if another instance holds it, this one yields until its next turn), deletes the
hour's marks, deletes its rollup rows and inserts them again from the raw tables. The marks
it deletes are exactly those its snapshot sees, and the recompute sees everything they
stood for; a mark committed after the snapshot stays for the next pass. Marks have no
unique key, so a writer never waits on a worker that holds one. If a worker's snapshot
predates another instance finishing the same hour, deleting the marks that instance
already deleted fails with a serialization error; the worker rolls back, its marks stay,
and `flagship_experiment_rollups_total{result="conflict"}` counts it. A test races two
writers and two workers over 30 batches across 48 cohort hours and checks every row
against the same numbers computed directly from the records.

The worker runs from the scheduler loop every `FLAGSHIP_ROLLUP_INTERVAL_MS` (a minute by
default), up to 200 hours per turn, so results lag events by about a minute plus the event
flush. Exposures gain two indexes for this, by context and by flag and time.

## Experiment statistics

`packages/stats` holds the arithmetic behind experiment results, with no dependencies:

- **Distributions.** Normal, chi-square and Student's t, each with density, lower and upper
  tail, and quantile. The tails come from the regularized incomplete gamma and beta
  functions (series and Lentz continued fractions), so a tail as small as 1e-300 keeps its
  relative accuracy instead of rounding to 0 or 1. The normal quantile is Wichura's AS 241,
  and the chi-square and t quantiles are a Newton solve kept inside a bisection bracket,
  matched on whichever tail is smaller. The t distribution is accurate at fractional
  degrees of freedom (Welch's) and at millions of them: ln B(a, b) for a large argument is
  taken from Stirling's series rather than as a difference of three huge log gammas, which
  would lose eight digits.
- **Welch's t-test** compares two means without assuming equal variances, with
  Welch–Satterthwaite degrees of freedom, a two-sided p-value and an interval for the
  difference. `summarize(n, sum, sumOfSquares)` builds its input from exactly what the
  hourly rollup stores per variant, so a conversion rate (sum = sum of squares = converted
  contexts), conversions per context and value per context all go through the same test.
- **Relative lift** (treatment over control minus 1) gets a delta-method standard error,
  Var(T̄)/μc² + μt²·Var(C̄)/μc⁴, and a normal interval; `ratioOfMeans` is the same method for
  a ratio inside one group, with the covariance term.
- **Rates** get a Wilson score interval, which stays inside [0, 1] and is sensible at 0%
  and 100%.
- **Sample ratio mismatch** is a Pearson chi-square goodness-of-fit test of each variant's
  exposed contexts against its configured weight. The default threshold is p < 0.001: the
  check runs on every experiment, and a false alarm hides results, so it has to be strict.
  With that threshold a fair split of 100,000 contexts passes, and a 50.6/49.4 one fails.

Every function is checked against tabulated values: the normal, chi-square and t critical
values printed in Abramowitz & Stegun and the NIST/SEMATECH handbook, to full double
precision as SciPy computes them, and SciPy's own Welch test and chi-square results.
Property tests check that each quantile inverts its distribution, and seeded simulations
check that the Welch, lift and ratio intervals cover the true value about 95% of the time
on skewed and 0/1 data.

## Experiments

An experiment (`apps/server/src/services/experiments.ts`, table `experiments`) names a flag,
an environment, the serve it reads (the default rule or one rule), a control variant and up
to ten metrics, the first being the primary one. Each metric is an event and a kind:
`conversion` (whether a context converted at least once), `count` (its conversions) or
`value` (the sum of their values), all per exposed context.

- **Starting.** The targeted serve must be a percentage rollout that gives the control and at
  least one other variant traffic. Its split is copied into the experiment as the
  `allocation`, under the environment lock, so it is the split that was live at the start.
  Starting changes no targeting, so it works in protected environments; the reason and link
  rules apply and the start and stop are audited on the flag. A partial unique index allows
  one running experiment per flag and environment, so two experiments never read the same
  exposures with different allocations. Archiving the flag stops it.
- **Window.** Results count contexts first exposed from the UTC hour the experiment started
  in through the hour it stopped in, whole hours, because that is the rollup's grain. A
  context first exposed in the start hour but before the start is included; contexts exposed
  earlier, under whatever split was live then, are not. Conversions count within the 7-day
  attribution window of each exposure, including after the stop.
- **Sample ratio check first.** Exposed contexts per variant are tested against the allocation
  with a chi-square goodness-of-fit test. A variant that was exposed without being in the
  split gets weight 0, which makes the mismatch certain. Below p = 0.001 the results route
  returns the counts and the check but `metrics: null` and a `sample_ratio_mismatch`
  warning: a broken split (a redirect dropping one arm, a client that reports only one
  variant, bots in one arm) biases every comparison, and a number on screen gets read.
  `?showMismatched=true` returns them anyway, for debugging the cause.
- **Per variant.** The mean per exposed context with a 95% interval: Wilson for a rate,
  Student's t for counts and values. Variants are ordered control first, then the
  allocation's order.
- **Against the control.** The difference with Welch's interval and two-sided p-value, and
  the relative lift with its delta-method interval (none when the control mean is 0).
  `significant` is p < 0.05. Fewer than two contexts on either side gives no comparison.
- **Drift.** `allocationChanged` says whether the live serve at the target still matches the
  allocation. Changing the split mid-experiment changes who arrives in each arm from then
  on, and the sample ratio check will usually catch it; the flag says why.

Everything is read from the hourly rollup (one indexed range scan per metric event over at
most one row per variant and hour), so a results request stays cheap however many events
were sent. The arithmetic is a pure function, `analyze()`, tested without a database.

Two tests run the whole pipeline, `POST /sdk/v1/events` on two instances through two rollup
workers to the results route. A model-based property sends random first exposures (up to
three reports per context, from SDKs that disagree on the variant), conversions placed
before the exposure, at it, inside the window, at its last millisecond, exactly 7 days after
and later, unexposed contexts' conversions and retried copies, all shuffled into random
batches at random times the server still accepts, with rollups run in between; the results
must equal a direct computation per variant. The sample ratio check runs on fixtures built
from real evaluations of 20,000 contexts: fair 50/50 and 10/90 splits pass; losing one in
twelve treatment exposures, or a treatment that falls back to the control for 5% of its
contexts, is caught; and so is a rollout plan that steps from 10% to 50% while the
experiment runs, with `allocationChanged` set and the early cohort's first exposures kept.
A 3% loss on 20,000 contexts gives chi-square ≈ 4.6, which the check can't tell from chance:
it detects broken splits, not small leaks, and needs more traffic for those.

### Demo against the Docker stack

After the incident drill `examples/demo.sh` runs two experiments on new 50/50 boolean flags in production
(`examples/node-app/experiment.mjs`). The Node SDK runs against the second instance and the
results are read from the first, so first exposures, conversions and the rollup cross
instances. The outcomes are fixed rather than drawn: within each arm, an evenly spaced fixed
share of arrivals converts, so the realized rates are the stated ones and the checks can be exact.

- **Known effect.** 4,000 shoppers; 10% of those served `off` and 15% of those served `on`
  buy, each for 40, with metrics `purchase` as a conversion and as a value. The results must
  match the SDK's own tally of exposed and converted contexts and value per variant exactly,
  pass the sample ratio check, and show a lift within 0.02 of +50% whose interval excludes
  zero, with p < 0.001. A typical run prints off 10.0% [8.7%, 11.4%], on 15.0% [13.5%, 16.6%],
  lift +50% [+25%, +76%], p ≈ 1e-6.
- **Known mismatch.** 4,000 different visitors, since a purchase counts for every
  experiment its buyer was exposed to. A second client with `sendExposures: false` decides
  the variant, as a server rendering the page would, and the reporting client evaluates
  only once the page is up; one in five visitors served `on` leaves first, so about 400
  exposures are lost and both arms convert at 12%. The check must fail (chi-square is about 44 on
  average, p around 1e-11; two local runs gave 20 and 60), the results must come back with `metrics: null` and the
  `sample_ratio_mismatch` warning, and `?showMismatched=true` must return them.

The demo waits until the results count every exposure and purchase it sent (the compose
stack sets `FLAGSHIP_ROLLUP_INTERVAL_MS` to 5 seconds) and then stops both experiments,
leaving their results readable. The fair split fails its check about once in a thousand
runs by chance; the lost exposures miss it only if more than about 2,110 of the 4,000
visitors are bucketed `on`, which is 3.5 standard deviations out.

## Flag lifecycle and stale flags

Every flag has a stage in each environment, computed by `lifecycleOf` in
`packages/core/src/lifecycle.ts` from its targeting, when that targeting last changed, when the
flag was created and when it was last evaluated there:

| Stage      | When                                                                                 |
| ---------- | ------------------------------------------------------------------------------------ |
| `new`      | created less than 30 days ago and not evaluated there yet                            |
| `active`   | evaluated in the last 30 days, and serving more than one variant or changed recently |
| `launched` | every context gets the same variant, and the targeting hasn't changed for 30 days    |
| `inactive` | not evaluated for 30 days (or never, for a flag older than that)                     |
| `archived` | archived in the project                                                              |

`launched` and `inactive` are stale, and carry their reasons: "serves `on` to everyone,
unchanged since 2026-10-01", "switched off since …", "not evaluated since …". One variant
for everyone means the kill switch is off, or every rule and the default rule serve the same
variant (a rollout counts only variants with a non-zero weight, so one finished at 100% is
launched) and no prerequisite can send anyone to the off variant.

**Last evaluated** comes from exposures. Each flush also upserts `flag_evaluations`
(environment, flag key, latest hour seen) with `greatest`, so a late report of an older window
never moves it back, and in key order so two instances flushing at once lock rows in the same
order. It has hour precision like the counts, so an evaluation in the hour a flag was created
counts as after its creation, and evaluations older than the flag (a key deleted and created
again) are ignored. Migration `009_flag_lifecycle` backfills it from the stored counts.

The flag list computes the stage on every read, so it is always current, and the
`GET /api/projects/:p/environments/:e/stale-flags` cleanup list classifies every unarchived flag
of the environment (at most 5,000) in memory, longest stale first. In the console each row
shows a chip for new and stale flags, with the reasons in its tooltip and for screen readers,
and **Cleanup** lists the stale ones with their reasons and last evaluation.

The **nightly lifecycle check** runs from the scheduler's housekeeping loop every hour. Each
turn claims, in transactions of 500 with `FOR UPDATE SKIP LOCKED`, the targeting rows not
checked in the last 24 hours, so every row is checked about once a day by exactly one instance.
It stores the stage and, when a flag becomes stale or stops being stale (other than by being
archived), records a `flag.lifecycle` audit entry by "Lifecycle check" with the old and new
stage and the reasons, so History answers when a flag went stale. It then publishes
`flagship_flags_lifecycle{stage}` and counts transitions in
`flagship_lifecycle_transitions_total{stage}`.

## Export and import

`GET /api/projects/:p/export` writes a whole project as one JSON document, and
`POST /api/projects/import` creates a project from one. Both are for admins. Together they back
up a project's configuration, move it between installations, and copy a project
(`?key=shop-copy&name=...`).

```text
{
  "format": "flagship.project",
  "formatVersion": 1,
  "exportedAt": "2026-11-02T09:30:00.000Z",
  "project": { "key": "shop", "name": "Shop" },
  "environments": [ { "key": "production", "name": "Production" }, ... ],
  "flags": [
    {"key":"checkout","name":...,"type":"boolean","variants":[...],"salt":"checkout",
     "clientSide":true,"archived":false,"version":2,"environments":{"production":{...,"version":5}}},
    ...
  ],
  "segments": [
    {"environment":"production","key":"beta","name":...,"included":[...],"version":3},
    ...
  ],
  "checksums": { "production": "6b55...", "staging": "8744..." }
}
```

The document holds what decides an evaluation: environments, every flag (archived ones too)
with its targeting in each environment, and segments. API keys are left out, because only
their hashes are stored and a copied key would be a second door into the same environment.
Scheduled changes, the audit log and exposure counts are history, so they are left out too.
Each flag and segment is one compact line, so a diff of two exports shows which ones changed,
and the file is a third the size of a fully indented one.

**Writing.** The export runs in one read-only `REPEATABLE READ` transaction, so the document
is one consistent snapshot even while people keep editing; the test makes a change between
the first chunk and the rest and checks it isn't in the file. Flags are read 200 at a time
with their targeting, segments 20 at a time, and each page is written before the next is
read, so a large project costs a page of memory, not a document. The project is looked up
before the first byte, so an unknown key is still a clean `404`. A client that disconnects
ends the stream, which rolls the transaction back and returns the connection.

**Checksums.** The last field is each environment's ruleset checksum, the one SDKs verify
(see [Checksums](#checksums)), built up entry by entry as the flags and segments go out. It
does two jobs. A download cut short isn't valid JSON, so it can't be imported by mistake. And
a file changed after export no longer matches. An edit made on purpose imports once
`checksums` is removed.

**Reading.** The importer checks the whole document before writing anything, and reports up
to 100 problems with paths into the document:

1. the header: `format`, and `formatVersion`, which names the versions this server reads;
2. shape and limits with the same schemas as the API, strict, so a misspelt field is an error;
3. unique environment, flag and segment keys; every flag has targeting for exactly the listed
   environments; segments belong to a listed environment;
4. each environment as a ruleset through `validateRuleset`, the check every edit passes, so
   dangling segment references, unknown variants and prerequisite cycles are refused;
   archived flags are checked on their own, so restoring one later can't fail;
5. the checksums, when present.

Then one transaction inserts the project, environments, flags, targeting and segments in
batches, with a single `project.import` audit entry. A failure part way rolls all of it back;
the test makes the last insert fail. Salts and versions are kept, so every context gets the
same variant as before, the copy's rulesets have the same checksums as the original, and an
editor holding a version from the exported file can save in the copy. Hand-written files can
leave out salts, versions, descriptions, `clientSide` and `archived`.

The import body limit is `FLAGSHIP_IMPORT_MAX_MB` (32 by default), separate from the 1 MB
limit on other admin routes. The importer holds the parsed document in memory, so that limit
is also its memory bound. A full-size project (5,000 flags of five three-clause rules in two
environments, and 100 segments of 1,000 members in each) is a 19 MB file. On a 4-vCPU
2.8 GHz Xeon under Node 22:

| Step                                        | Time      | Memory                            |
| ------------------------------------------- | --------- | --------------------------------- |
| Export (streamed, 18.8 MiB out)             | 2.0–2.2 s | 6 MiB live heap at peak, after GC |
| Validate the document (`planImport`)        | 2.4–3.4 s | the parsed document               |
| Import, validation and the inserts included | 5.3–5.7 s | the parsed document               |

## Admin UI

React and Vite, served by the same server with a strict CSP (`default-src 'self'`, no inline
script or style) and `frame-ancestors 'none'`. Choices worth knowing:

- Targeting is a draft per environment. A review dialog shows the diff (the same `diff` the
  audit log uses) and blocks saving while the draft fails `validateRuleset`, the exact check
  the server runs, so field errors appear before a round trip. Leaving with unsaved changes asks
  first.
- The preview evaluates the draft in the browser with the core evaluator over 10,000 sample
  users and any users typed in, and says how many sample users would change variant.
- In a protected environment the same review dialog opens a change request instead of saving,
  and the segment editor proposes creates, edits and deletes. The review page
  (`/change-requests/:id`) shows the diff, the same preview run over base and proposal with
  the rest of the live ruleset, the discussion by revision, and approve, request-changes,
  apply, rebase and close as the server allows them. A segment request previews each flag
  whose variants depend on it, directly or through prerequisites. The author's own request
  offers no approval, matching the server rule, and a disabled Apply says why.
- Every form that writes in an environment (the targeting review, the kill switch dialog,
  the segment editor and its delete, scheduling) has Reason and Ticket link fields, sent as
  the `Flagship-Reason` and `Flagship-Link` headers. They are marked required, and checked
  before the request, when the environment asks for them; a change request form asks only for
  the link, since its title is the reason. The Undo on the kill switch's toast resends the same
  note. Settings shows each environment's approvals and note rules, and an admin changes the
  note rules there. History searches by text, exact actor name and a range of local days (the
  last day included), with the filters in the URL so a search can be shared; older pages keep
  the same filters.
- For editors, every History entry that changed a flag or segment has a Restore action. Its
  dialog picks the state before the change (undo it) or right after it (undo what came later),
  shows the diff against what is live now, and asks for the environment's reason and link. In
  a protected environment it says how many approvals are needed, offers a title, and goes to
  the change request it opens. A conflict reloads the diff against the new live state.
- Status is a badge, filters are chips that live in the URL, on/off is a switch,
  2–4 choices are a segmented control, results are toasts (the kill switch's has Undo), errors
  sit at the field.
- Under 900 px the sidebar becomes a bottom bar; no page scrolls sideways at 390 px (checked
  by Playwright), and every page passes axe with no serious or critical WCAG 2.1 AA findings,
  in light and dark mode.

## Tracing

`packages/telemetry` is a tracer without an SDK, about 1,100 lines: spans, the W3C
`traceparent` and `tracestate` headers, parent-based ratio sampling, and an exporter that
batches spans to an OpenTelemetry collector over OTLP/HTTP with JSON bodies. Tracing is off
until `FLAGSHIP_OTLP_ENDPOINT` names a collector (its base URL; `/v1/traces` is added).
`FLAGSHIP_OTLP_HEADERS` adds headers such as the collector's authorization,
`FLAGSHIP_TRACE_SAMPLE_RATIO` records that share of new traces (1 by default), and
`FLAGSHIP_SERVICE_NAME` sets `service.name`. Off, every instrumentation point is a branch on a
boolean: no IDs, no spans, no timers.

What is recorded:

- **Requests.** Every request except `/healthz`, `/readyz` and `/metrics` gets a server span
  named after its route (`GET /api/projects/:project`), joined to the caller's trace when it
  sends a valid `traceparent`. The span holds the method, the path without its query string
  (client keys can ride there), the route, the status and the request id; a 5xx marks it
  failed and records the error. The rest of the request runs with the span active in an
  `AsyncLocalStorage`, so everything below becomes its child. A stream's span lasts as long as
  the stream and ends when it closes, whoever closes it.
- **Queries.** Each pooled connection's `executeQuery` is wrapped once, when Kysely's
  Postgres dialect creates the connection (`onCreateConnection`). A statement run while a
  recorded span is active becomes a client span under it (`SELECT flags`) with the
  parameterised SQL; values are bound separately and never recorded. Otherwise the wrapper
  checks the active span and calls straight through, without reading the statement. Each
  distinct statement is named once, and its attributes are built once and shared (a cache of
  up to 512, started afresh when full). Queries outside a traced request, such as the
  scheduler's and the webhook worker's polls, are not recorded: they would be thousands of
  one-span traces an hour. This replaced a Kysely `log` hook, which costs several awaits on
  every query whether or not it is recorded.
- **Changes.** `recordChange` appends the active span's `traceparent` to the
  `flagship_changes` NOTIFY payload (`<environment>:<version>:<traceparent>`). Every instance's
  hub then records its fan-out as a consumer span in that trace, with the streams it wrote to,
  the versions sent and whether it had to resend a snapshot, and the read of
  `ruleset_changes` as its child. One trace shows the API call, its writes, and the fan-out on
  each instance. A catch-up after a reconnect has no change to belong to and starts its own.
- **Receipt.** The patches a fan-out writes to server-key streams carry its span's
  `traceparent` as a field of the event's data, so the trace reaches the app. The Node SDK
  passes it on as `traceparent` in its `change` event, after checking its format, for the app
  to log or to start its own span under. Those frames are encoded once per fan-out instead of
  being kept with the change, which costs one `JSON.stringify` per change per fan-out, not
  per stream; untraced fan-outs and client keys' `version` events are unchanged. A patch
  replayed on resume, or one that went through a relay, has no fan-out of its own and carries
  none.

Sampling follows the caller: a request whose `traceparent` is unsampled records nothing and
passes the trace on, so a trace is never recorded in part. New traces are sampled by the low
56 bits of the trace ID against the ratio, the same answer on every instance.

The exporter never makes a request wait. A span joins a queue of at most 2,048 when it ends;
the queue is handed on as soon as it holds a batch of 512, or 5 seconds after its oldest span
arrived. Encoding and sending happen on a worker thread of their own
(`ThreadedOtlpExporter`), so the JSON (about 400 KB for a full batch) and the HTTP requests
take no time from the event loop serving requests and fanning changes out. The serving thread
only copies each batch across in one message, about 0.4 ms for 512 spans. The thread sends
one request at a time with a 10-second deadline. A 429, 502, 503, 504, timeout or
connection error is retried twice, after `Retry-After` when the collector sends one (up to
30 seconds) and otherwise after 0.5 and 1 seconds. The queue bound counts every span not yet
sent, on either thread. When the collector is slow or down the queue fills and later spans
are dropped, not held, so tracing cannot cost the server its memory. If the thread dies, the
spans it held are counted as failed and the next batch starts a new one. In tests the package
runs from source, and the thread starts there too: Node strips the types, and a resolve hook
maps each module's `.js` imports to the `.ts` files beside them. `flagship_trace_spans_total{result}` counts spans `exported`, `rejected` (the
collector's `partialSuccess`), `dropped` and `failed`, and a failing collector is logged at
most once a minute. Shutdown sends what is queued, cutting retry waits short, then stops the
thread. Each span holds
at most 64 attributes and 32 events, with string values cut at 2,048 characters.

The server runs on AsyncContextFrame. On Node 22, `AsyncLocalStorage` is built on async_hooks
by default: once a store is in use, every promise and async resource in the process runs a
hook, including each socket write of a fan-out to thousands of streams, sampled or not.
Started with `--experimental-async-context-frame` (the default from Node 24), the context
travels with each continuation instead and nothing runs per resource. The image's `CMD`,
`pnpm --filter @flagship/server start`, the benchmarks (`bench/fanout.mjs`,
`bench/scale/local.sh`), the end-to-end tests and the server, streaming and telemetry test
projects all start Node with it, and `apps/server/src/launch.test.ts` fails if one of them
stops. Nothing else changes: the same `AsyncLocalStorage` API, only a different
implementation behind it. A server started some other way still traces correctly, but when
tracing is on it logs a warning at startup naming the flag. `asyncContextFrame()` in
`@flagship/telemetry` decides from the process's flags (`NODE_OPTIONS`, then its own, the last
one winning), and a test checks that answer against the implementation Node actually picks.

**Seeing it end to end.** `examples/observability.sh`, run by `examples/demo.sh`, checks one
trace on the Docker stack. Both instances export to `examples/otlp-collector.mjs` on the
host, which writes each span as a line of JSON. A Node app on instance B follows a new flag,
and the flag is turned on through instance A with a `traceparent` from the script. The app
prints the `traceparent` its patch arrived with. The script then waits for the collector to
hold that trace with A's request span under the script's span id, the request's queries
under it, and B's `stream fan-out` span under the request, with at least one stream and the
span id the app printed. It prints the trace as a tree (about 28 spans: the request, its
two dozen queries, B's fan-out and its read of `ruleset_changes`). Instance A has no streams
for that environment, so it records no fan-out of its own.

## Latency histograms

`/metrics` has one latency histogram per path an operator would put an objective on, each
with its own buckets, because one set of bounds can't resolve both an evaluation in tens of
microseconds and a fan-out to tens of thousands of streams in hundreds of milliseconds. The
bounds and objectives live in `LATENCY_BUCKETS` and `LATENCY_OBJECTIVES` in
`apps/server/src/metrics.ts`:

| Histogram                                                 | Labels            | Buckets (seconds)  | Objective     |
| --------------------------------------------------------- | ----------------- | ------------------ | ------------- |
| `flagship_admin_request_duration_seconds`                 | `method`, `route` | 0.0025 to 5, 11    | 99% in 250 ms |
| `flagship_evaluate_duration_seconds` (`/sdk/v1/evaluate`) | `answer`          | 0.0001 to 0.25, 11 | 99% in 25 ms  |
| `flagship_ingest_duration_seconds` (`/sdk/v1/events`)     | `result`          | 0.0001 to 0.25, 11 | 99% in 25 ms  |
| `flagship_ingest_flush_duration_seconds`                  | `queue`, `result` | 0.005 to 25, 12    | 99% in 5 s    |
| `flagship_sse_fanout_duration_seconds`                    | `result`          | 0.0005 to 2.5, 12  | 99% in 500 ms |

- **Admin API**: every `/api` route except streams, from the request arriving to the response
  being sent (Fastify's `elapsedTime`), labelled by the route pattern, never the path, so
  series stay bounded by the routes that exist.
- **Evaluate**: `answer` is `full`, `delta` (the handler marks the request when it answers with
  changed flags only) or `error` for any 4xx or 5xx.
- **Ingestion**: `result` is `accepted`, `refused` (429, a queue was full) or `error`. Each
  flush of the exposure or experiment queue to Postgres is timed separately, by `queue`
  (`exposures`, `experiments`) and `result` (`ok`, `error`); an empty queue is not a flush.
- **Fan-out**: the hub in `@flagship/streaming` reports each catch-up that wrote to streams or
  failed, timed from `notify()` to its last write. That includes time queued behind the
  previous catch-up for the same environment, the read of `ruleset_changes` and every write,
  so it is what a change costs this instance after Postgres delivers the NOTIFY. `result` is
  `changes`, `snapshot` (history was pruned and everyone got a `put`) or `error`. A catch-up
  that found nothing new is not counted. The cost is two `performance.now()` calls per
  catch-up, not per stream.

`flagship_http_request_duration_seconds{route}` still covers every non-stream route with
general-purpose bounds. A unit test checks every list: positive, strictly increasing, 8 to 12
bounds (each label set costs one series per bound plus three), no step wider than 2.5 times
the one before, a bound exactly at the objective with at least four below it, and a range of
at least 20 times below and 4 times above the objective. It also checks that `/metrics`
prints every bound in order and that the measurements in [Benchmarks](#benchmarks) fall
inside the ranges. A test against Postgres drives each path and reads the series back from
`/metrics`.

## Connected SDKs

Operators need to know which apps are talking to an environment, which have gone quiet, and
which are still evaluating an old ruleset or run an old SDK. Each SDK client reports itself
with `POST /sdk/v1/heartbeat` (server or client key; a client key may come in `?key=` like
events):

```json
{
  "instances": [
    {
      "id": "3f0c9a52-6f1e-4c2b-9d1e-1b0f6a1c2d3e",
      "sdk": "node",
      "version": "0.1.0",
      "runtime": "node 22.12.0",
      "connection": "stream",
      "rulesetVersion": 42,
      "startedAt": 1766400000000
    }
  ]
}
```

- **Instance**: `id` is random per client and start, so a restarted app is a new instance and
  the old one goes stale rather than being overwritten. It carries no context, user or host
  name. A request holds 1 to 500 instances with unique ids, so a relay can later report every
  SDK behind it with one call per key.
- **Answer**: `202 {"accepted": n, "intervalSeconds": 60}`. The SDK keeps the interval the
  server answers with (held to 10 s to 1 h), so operators change it in one place,
  `FLAGSHIP_SDK_HEARTBEAT_SECONDS` (60, 10 to 3600).
- **Node SDK**: sends its first beat with the first ruleset, then one per interval, with
  `connection` saying whether the stream is up or it is polling. `sendHeartbeats: false` turns
  it off and offline mode never sends. A failed beat is not retried early, since the next one
  says the same, and it warns once per outage. `client.instanceId` is the id it reports.
- **Browser SDK**: the same schedule with the client key, first beat with the first answer.
  `connection` is `stream` while the client stream is open. `runtime` is only the browser's
  name and major version (`chrome 131`, `safari 18`), never the user agent, so a beat adds
  nothing to fingerprint a user; an unknown browser sends none. Each page load is a new
  instance that goes stale once the tab closes. `sendHeartbeats: false` turns it off, and
  offline clients never send.
- **Edge SDK**: an isolate may be frozen between requests, so it keeps no timer. A beat rides
  on a request instead: the first `scope()` once the interval has passed sends one through
  `waitUntil`, never two at once. An isolate that serves nothing sends nothing and shows as
  stale, which is what it is. `runtime` is the runtime's `navigator.userAgent`
  (`Cloudflare-Workers`, `Deno/2.1.4`) held to 64 printable characters, and `connection` is
  `stream` while `connect()` holds one.
- **Go SDK**: a goroutine sends the first beat with the first ruleset (or after
  `HeartbeatInterval` without one), then one per interval the server asks for, with
  `runtime` `go 1.24.1`. `DisableHeartbeats` turns it off, `Close` stops it, and
  `InstanceID()` and `Heartbeats()` report what it sent.
- **Relay**: answers beats itself and sends them on in batches; see below.

**Through a relay.** A relay in front of 1,000 apps would otherwise pass on 1,000 requests a
minute. `HeartbeatCollector` in `apps/relay/src/heartbeats.ts` answers each beat with `202` and
the interval at once, after checking it against the same schema the server uses (shared from
`@flagship/core`, so a bad beat gets its `400` from the relay rather than spoiling a batch a
round later). It keeps the latest beat of each instance per key and sends each key's batch
upstream under that key once per interval, so the server records the same key kind it would
have seen directly and a revoked key's batch is refused like its other requests. More than 500
instances behind one key go out as several requests in the same round. A key the relay has not
sent for lately goes out after 1 s, so a new app shows up at once rather than a minute later.
The interval is the server's: the relay starts at 60 s, takes whatever the upstream answers
(another relay passes on its own) and answers SDKs with it.

- **Outages**: a batch the upstream can't take (unreachable, `5xx`, `429`) is kept for the next
  round unless a newer beat from the same instance came meanwhile, but only while it is at most
  two intervals old. The server stamps an instance as seen when the batch lands, so delivering
  an older beat would make a stopped app look alive. A refused batch (`4xx`) is dropped, as is
  everything held for a key the upstream revokes.
- **Bound**: at most `FLAGSHIP_RELAY_HEARTBEAT_INSTANCES` (100,000) instances are held. Past it,
  beats from instances the relay holds are still taken and new ones get `429` with `Retry-After`
  set to the interval, as from the server. A held beat is about 300 bytes, so the bound is about
  30 MB. Keys quiet for three intervals are forgotten.
- **Metrics**: `flagship_relay_heartbeats_total{result}` counts instances accepted, refused,
  forwarded and dropped, `flagship_relay_heartbeat_requests_total{result}` batches delivered,
  retried and refused, and `flagship_relay_heartbeat_instances` what waits for the next round.
- **Not on close**: a relay that stops drops what it holds. The SDKs beat again within an
  interval and an instance turns stale only after three, so nothing is marked wrongly.

**In memory, then Postgres.** `SdkInstanceQueue` holds the latest heartbeat per (environment,
instance), so a newer beat replaces the one held and memory is bounded by distinct instances,
not beats. It shares `FLAGSHIP_EVENTS_QUEUE_LIMIT` and `FLAGSHIP_EVENTS_FLUSH_MS` with the
event queues. When it is full, beats from instances it already holds are still taken, and new
instances get `429` with `Retry-After` set to the interval. Each flush is one multi-row upsert
per 1,000 instances into `sdk_instances`, in key order. A row only moves forward: the update
applies only when the incoming `last_seen_at` is not older, so a slow server's late flush
can't roll an instance back. 10,000 SDKs beating every minute arrive at
about 167 a second, which with the default 2 s flush is one statement of about 330 rows per
flush rather than 167 writes a second. A failed flush puts rows back unless a newer
beat for the same instance arrived meanwhile. Rows not seen for 7 days are deleted hourly by
the scheduler, 5,000 at a time.

**Reading it.** `GET /api/projects/:p/environments/:e/sdk-instances` (`projects:read`, so
viewers can see it) lists instances most recently seen first, up to `limit` (1,000, at most
5,000), with `truncated` when more exist. Beats this server holds but has not written are
merged in, so an instance shows up as soon as its first beat lands. Each instance is marked:

| Field            | Meaning                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state`          | `connected` if heard from within three intervals (`staleAfterSeconds`), else `stale`                                                                                                                                                                        |
| `rulesetBehind`  | versions between the instance's ruleset and the environment's                                                                                                                                                                                               |
| `rulesetLagging` | still on an older ruleset at its last beat, more than 60 s after the first newer version was made (from `ruleset_changes`), or with no ruleset 60 s after starting; with the history pruned past its version, it is lagging, because the change is old news |
| `sdkOutdated`    | an older version of the same SDK (semver order) than the newest any connected instance here runs; versions that aren't semver are never outdated                                                                                                            |

The 60 s grace covers a polling SDK (30 s by default) and a beat already on its way when a
change landed. A summary counts each, and `latestVersions` names the newest version of each
SDK among connected instances.

**In the admin.** The SDKs page (`/p/:project/:env/sdks`) shows this list for the environment:
counts of connected, stale, lagging and outdated instances and the current ruleset version,
then a row per instance with its SDK and version, runtime, stream or poll, key kind, ruleset
version and how far behind it is, when it was last seen, and badges for stale, lagging and
outdated (naming the newest version). A switch narrows it to instances that need attention
(stale, lagging or outdated) or only stale ones. It reloads every 30 s while open, and viewers
can see it.

The same script checks the other half on the stack, with heartbeats every 10 s. The app
appears in A's list as connected on the ruleset version it was just sent (it beats to B,
whose queue flushes to Postgres), and once stopped it turns stale after 30 s without a beat.

Metrics: `flagship_sdk_heartbeats_total{result}` (`accepted`, `refused`),
`flagship_sdk_instance_queue_entries`, and flushes in
`flagship_ingest_flush_duration_seconds{queue="sdk_instances"}`.

## Dashboards and alert rules

`deploy/observability` ships what an operator would otherwise build from `/metrics` by hand:
an example Prometheus configuration, 27 alert rules in three groups, two Grafana dashboards
(server and relay) and Grafana provisioning files. Its README says how to load them.

- **Latency alerts** read the objectives in `LATENCY_OBJECTIVES`. Each one is the share of
  observations above the bucket at the objective, over 10 minutes, compared with
  `1 - share` (1%), for 10 minutes. Reading a bucket rather than a `histogram_quantile`
  estimate is why every histogram has a bound exactly at its objective. Each alert also
  needs a minimum count in the window (20 requests, 5 flushes or fan-outs), so one slow
  request at night does not page anyone.
- **Other server alerts** watch for symptoms that cost data or correctness: 5xx above 1%,
  streams closed because clients fell behind, failed fan-outs, `429`s from full event or
  heartbeat queues, dropped exposure counts, failed flushes by queue, change consumer
  errors, webhooks that gave up, failed scheduled changes, guard check errors, spans
  that never reached the collector, failing retention turns, and fewer than 30 days of
  partitions made ahead. A guarded rollout that paused or rolled back raises an
  `info` alert.
- **Relay alerts**: a relay that is down, environments without an upstream stream, failing
  key checks, events held on disk for 15 minutes or dropped, and heartbeats refused or not
  delivered (SDKs behind that relay would show as stale).
- **Dashboards** have data source, job and instance pickers. The server dashboard has an
  overview row, the five latency objectives (share under the objective over the time range,
  then p50 and p99 with the objective as a line), streaming and rulesets, ingestion and
  connected SDKs, automation, and retention. The relay dashboard has streams, upstream health, key
  checks, events and heartbeats.

Every metric each exporter has is on its dashboard. A test
(`apps/relay/src/observability.test.ts`) keeps the files and the code in step. It scans
every PromQL expression in the rules and dashboards, and the template variable queries,
for selectors, matchers, functions and grouping labels, refusing anything it can't place.
It checks each against the families the server registers in `createMetrics()` and the relay
prints from `renderRelayMetrics()`:

- the metric exists, and a histogram is only read through `_bucket`, `_sum` or `_count`
- every label matched or grouped on belongs to the metric, `job` and `instance` aside
- every `le` is a bucket bound
- relay label values are among those the relay prints (it prints every value, even at zero)
- alert templates only name labels the result keeps
- each rule selects the job its group is about
- each latency alert uses its objective's bound and share
- each dashboard query follows the job and instance pickers
- panels don't overlap
- no exporter has a metric missing from its dashboard

`promtool check config` accepts the configuration and the rules.

## Retention

Three tables grow with traffic: hourly exposure counts, raw conversion events, and the audit
log. Each has a retention policy in days, and each is range partitioned by UTC month on its
time column (`hour`, `occurred_at` and `created_at`), so a month past its policy goes as one
`DROP TABLE` of its partition: a catalog change whose cost doesn't depend on how many rows
it held, with no dead tuples left for vacuum and no long `DELETE` holding locks.

| Data              | Table               | Setting                            | Default | Partitioned on |
| ----------------- | ------------------- | ---------------------------------- | ------- | -------------- |
| Exposure counts   | `exposure_counts`   | `FLAGSHIP_RETENTION_EXPOSURE_DAYS` | 400     | `hour`         |
| Conversion events | `conversion_events` | `FLAGSHIP_RETENTION_EVENT_DAYS`    | 400     | `occurred_at`  |
| Audit log         | `audit_log`         | `FLAGSHIP_RETENTION_AUDIT_DAYS`    | 730     | `created_at`   |

`0` keeps a table forever. Otherwise a policy is at least 31 days: conversions are accepted
up to 7 days late and attributed up to 7 days after an exposure, and a rollup may reread
them, so a month keeps every row that can still change a result. Experiment results live
in the hourly rollups, which are not dropped, so an experiment's numbers stay after its raw
events are gone. Each table's partitions are `<table>_pYYYYMM`, plus `<table>_default`.

An hourly housekeeping turn on the scheduler loop does the work. Every instance tries; a
session advisory lock lets one through and the others count a `busy` turn. For each table it:

1. makes the partitions for last month, this month and the next three, so new rows always
   have a month to go to (the migration made them up to three months ahead too);
2. moves rows that landed in the default partition into their month, at most three months a
   turn. Rows land there only when a clock is far off or no instance ran a turn for months.
   The move detaches the default partition, makes the month, copies the rows (ids and
   transaction ids included), deletes them and attaches the default again, in one transaction;
3. drops each monthly partition that ends at or before now minus the policy, and deletes up
   to 10,000 expired rows a turn from the default partition.

Rows are therefore kept at least the policy and at most a month longer. Each partition
change waits at most 5 s for its lock (`lock_timeout`) and otherwise gives up until the next
turn, so a long audit search never queues writers behind a waiting `DROP`. Making, moving or
dropping a partition also changes the foreign keys it shares with its parent, which locks the
tables they reference (projects, environments, users). Writers lock those first: a flag change
updates its environment, then writes its audit entry. So each partition transaction locks the
referenced tables before the partition, and waits for such a writer instead of deadlocking
with it ([#102](https://github.com/laiwf94/flagship/issues/102)). A table that fails
doesn't stop the others; the turn counts as an `error` and the log says which table and why.
`flagship_retention_partitions{table}`, `flagship_retention_covered_until_timestamp_seconds`,
`flagship_retention_partitions_dropped_total` and `flagship_retention_runs_total{result}`
are on the server dashboard, with alerts for failing turns and for fewer than 30 days of
partitions made ahead.

A partition key has to be part of every unique key, which changed two keys:

- **Conversions** are unique per environment, SDK-given id and `occurred_at`. An SDK
  retrying a batch sends the same id and time, so a retry is still counted once; the same id
  with a different time would now count twice, which no SDK does.
- **Audit entries** have the key `(id, created_at)`. Ids still come from one identity
  sequence, so they stay unique and ordered, and the event bus still reads `(tx, id)`.

Migration `023_retention_partitions` copies the existing rows of the three tables into
their new partitioned tables (one rewrite, run without the statement timeout), keeping
audit ids and continuing the sequence after them. Months before the oldest row are not
made; rows outside every month made go to the default partition, where the first turn moves
or expires them. Retention runs from the scheduler loop, so `FLAGSHIP_SCHEDULER_INTERVAL_MS`
also bounds how soon after start the first turn runs.

## When things fail

### On the server

| Failure                          | Effect                                                                                                     | Recovery                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Postgres down                    | admin API and new snapshots fail with 500/503; `/readyz` 503; open streams stay open; SDKs keep evaluating | automatic when Postgres returns; pool connections that died are replaced            |
| Pooled connection terminated     | the request using it fails with 500                                                                        | the pool drops it and opens a new one; the process never exits over it              |
| Listener connection lost         | changes stop reaching this instance's streams                                                              | reconnect after 1 s, drop caches, catch up from `ruleset_changes`                   |
| Notification missed              | same, for one change                                                                                       | the next change's catch-up includes it; cache TTL bounds snapshot staleness to 30 s |
| Slow SSE client                  | its socket buffer grows                                                                                    | closed at 1 MB; it resumes from its last id                                         |
| Event queue full                 | `429` + `Retry-After`                                                                                      | SDK keeps and retries the batch                                                     |
| Sign-in limiter unreachable      | sign-in answers `503` with `Retry-After: 5` (fails closed)                                                 | automatic when the query succeeds again                                             |
| Scheduled change no longer valid | not applied                                                                                                | marked `failed` with the reason                                                     |
| Two edits at once                | one wins                                                                                                   | the other gets `409` and reloads                                                    |
| Instance killed                  | in-flight transactions roll back; exposure counts since the last flush are lost                            | SDKs reconnect elsewhere and resume                                                 |

### In the SDKs, when the service is down

| Situation                          | Node SDK                                                                                                                                             | Browser SDK                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Before the first ruleset           | every call returns the caller's default, reason `ERROR`, code `PROVIDER_NOT_READY`; `ready()` resolves `false` after its timeout                     | same                          |
| Service unreachable after start    | keeps evaluating the last ruleset; status `stale`; polls with ETags every 30 s while it reconnects the stream with jittered backoff (1 s up to 30 s) | keeps the last values         |
| Stream silent past 60 s (no ping)  | reconnects, resuming from its last id                                                                                                                | EventSource reconnects itself |
| Server sends an invalid ruleset    | ignored; the last good ruleset stays; `error` event                                                                                                  | n/a                           |
| Patch invalid or checksum mismatch | not applied; the last verified ruleset stays; `error` event; reconnects without `Last-Event-ID` for a full snapshot, with backoff                    | keeps its values, asks again  |
| Key revoked or wrong               | stops retrying, emits `error`                                                                                                                        | values stay at defaults       |

The OpenFeature provider maps these to `PROVIDER_NOT_READY`, `Stale` and `Ready` events.

## Limits

| Thing                               | Limit                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| Flags / segments per environment    | 5,000 / 1,000                                                                  |
| Variants per flag                   | 20                                                                             |
| Rules per flag, clauses per rule    | 100, 20                                                                        |
| Values per clause                   | 1,000 (each ≤ 1,024 chars)                                                     |
| Segment include / exclude lists     | 10,000 each                                                                    |
| Prerequisites per flag, chain depth | 10, 10                                                                         |
| String / JSON variant value         | 4,096 chars / 32 KB                                                            |
| Regex pattern, regex input          | 256 chars, 1,024 chars                                                         |
| Context attributes                  | 100 (strings ≤ 1,024, lists ≤ 100)                                             |
| Request body                        | 1 MB admin, 32 MB project import (configurable), 64 KB evaluate, 256 KB events |
| Events per batch                    | 1,000                                                                          |
| Heartbeats per request              | 500 instances, 256 KB                                                          |
| SDK instances held by a relay       | 100,000 (`FLAGSHIP_RELAY_HEARTBEAT_INSTANCES`)                                 |
| Context catalog report              | 20 kinds, 250 attributes, 5 samples each (≤ 64 chars), 128 KB                  |
| Context catalog kept                | 1,000 attributes per environment, 10 samples each, 30 days since last report   |
| Streams                             | 20,000 per instance, 1,000 per server key (configurable)                       |
| Exposure counts / conversions kept  | 400 days each, dropped a month at a time (configurable, 0 keeps forever)       |
| Audit log kept                      | 730 days, dropped a month at a time (configurable, 0 keeps forever)            |

## Security

- Inputs are validated at every boundary with Zod: strict objects (unknown fields refused),
  bounded strings, lists and numbers. Flag and segment keys can't start with `_`, and all
  record lookups use own-property checks, so `__proto__` and `constructor` can't reach the
  prototype.
- Errors leave as `{"error":{"code","message","request_id"}}`. Unexpected errors become a
  generic 500 and their details go to the log only.
- Logs are JSON with request ids. Headers aren't logged, `authorization`, `cookie` and
  `x-csrf-token` are redacted as a second guard, and `key=` in URLs is masked. Tests check that
  session tokens, API tokens, passwords and contexts don't appear in log output.
- `/metrics` answers loopback only unless `FLAGSHIP_METRICS_TOKEN` is set.
- Webhook signing secrets are encrypted at rest with AES-256-GCM under `FLAGSHIP_SECRET_KEY`
  and shown once. Webhook attempts follow no redirects, read at most 64 KiB of a response,
  and refuse private, loopback and link-local addresses after DNS resolution unless they are
  listed in `FLAGSHIP_WEBHOOK_ALLOWED_TARGETS`.
- The audit log is a hash chain with Ed25519-signed daily checkpoints when
  `FLAGSHIP_AUDIT_SIGNING_KEY` is set; `flagship audit verify` finds the first broken link in an
  export ([the audit chain](#the-audit-chain)).
- The Docker image runs as nonroot on distroless Node; compose runs it read-only with no
  capabilities.

## Benchmarks

Apple M4 Max, Node 22.

`pnpm bench` evaluates in one process with the context matching no rule (the worst path:
every clause is checked):

| Case                                                       | Time per evaluation |
| ---------------------------------------------------------- | ------------------- |
| One flag, no rules                                         | 24 ns               |
| 5 rules × 3 clauses, 1k-member segment, 10% rollout        | 0.54 µs             |
| 50 rules with regex, 2 prerequisites                       | 45 µs               |
| `evaluateAll`, 200 typical flags (one client-side request) | 114–147 µs          |

`pnpm bench:go` runs the Go SDK's benchmarks (`sdk/go/bench_test.go`) on the same rulesets
and contexts, three times each. On a 4-vCPU Xeon at 2.3 GHz with Go 1.24, median of three:

| Case                                                       | Time    | Allocations per op |
| ---------------------------------------------------------- | ------- | ------------------ |
| One flag, no rules                                         | 38 ns   | 0                  |
| 5 rules × 3 clauses, 1k-member segment, 10% rollout        | 276 ns  | 0                  |
| 50 rules with regex, 2 prerequisites                       | 9.5 µs  | 0                  |
| Typical, 4 goroutines in parallel                          | 95 ns   | 0                  |
| `EvaluateAll`, 200 typical flags (one client-side request) | 77 µs   | 18–20 (the map)    |
| Client `BoolVariation`, exposure counted                   | 92 ns   | 0                  |
| Client `StringVariation`, split, context already seen      | 156 ns  | 0                  |
| Client `BoolVariation`, 4 goroutines in parallel           | 283 ns  | 0                  |
| `ParseRuleset`, typical (15 KB)                            | 0.27 ms | 4,672              |
| `ParseRuleset`, 200 typical flags (320 KB)                 | 10.7 ms | 149,683            |
| `Checksum`, typical                                        | 0.26 ms | 4,648              |

Variation calls in parallel are slower than one at a time because exposure counting takes
one mutex per client; evaluation itself scales. Parsing runs once per snapshot, off the read
path, so its allocations are not on the typical path.

`pnpm bench:fanout` starts Postgres and the built server, connects N streams from four worker
threads, makes 20 kill-switch changes and measures from sending the API call (so the write
transaction is included) to each stream receiving the patch:

| Streams | p50     | p99     | max     |
| ------- | ------- | ------- | ------- |
| 1,000   | 15.3 ms | 23.2 ms | 24.5 ms |
| 10,000  | 53.8 ms | 78.0 ms | 81.3 ms |

Client and server share one machine, so these numbers include the client threads' own parsing.

`pnpm bench:fanout --trace` measures what exporting traces adds to that. It runs two servers
on one database for the whole run: one with tracing off, and one sampling every request and
exporting every span over OTLP/HTTP to a collector on a thread of the benchmark
(`bench/otlp-sink.mjs`). Each server holds N streams, opened from a pool process of its own
(`bench/stream-pool.mjs`, since one process's open-file limit can't hold two pools of 10,000).
Changes alternate between the servers (off, on, on, off, ...), 5 unmeasured and then 100
measured per side. Each change is timed on the streams of the server that made it, while the
other server fans it out too, so both sides see the same load. Every stream's latency for a
change moves together, so the budget is checked on the typical change: the median over
changes of each change's p50 and p99. The run exits 1 when exporting adds 5% or more to either
at any size. It also exits 1 when a traced change's trace at the collector doesn't hold both the
API call and a fan-out span that counted every stream. The report
([`bench/results/fanout-tracing.json`](bench/results/fanout-tracing.json)) also has the
pooled percentiles, the server's own API call and fan-out times from `/metrics`, its CPU per
change and the spans exported. Both servers run on AsyncContextFrame, as the image does. On a
4-vCPU host:

| Streams | Tracing | p50      | p99      | API call (server) | Fan-out (server) | Server CPU per change |
| ------- | ------- | -------- | -------- | ----------------- | ---------------- | --------------------- |
| 1,000   | off     | 39.2 ms  | 49.9 ms  | 46.1 ms           | 3.4 ms           | 26.1 ms               |
| 1,000   | on      | 40.1 ms  | 49.2 ms  | 46.7 ms           | 3.4 ms           | 28.7 ms               |
| 10,000  | off     | 133.3 ms | 231.5 ms | 221.0 ms          | 17.0 ms          | 175.1 ms              |
| 10,000  | on      | 127.8 ms | 224.7 ms | 208.3 ms          | 17.8 ms          | 171.3 ms              |

Exporting is within the budget at both sizes: +2.4% on p50 and −1.5% on p99 at 1,000 streams,
−4.1% and −2.9% at 10,000. Three more runs at 1,000 streams added 2.2% to 3.5% to p50 and
−0.7% to 3.8% to p99, so all four of that build's runs passed. This host was slower than the
one the earlier measurements below were taken on (tracing off, 1,000 streams: 32 to 39 ms p50
against about 21 ms), so compare within a run, not across hosts. The CPU column counts every
thread of the server, the exporter thread included.

How it got there, from CPU time on the serving thread, with two servers taking kill-switch
calls in turn and no streams:

- **First:** tracing added about 1.1 ms per call, and the benchmark about 10% to p50 and 9% to
  p99 at 1,000 streams. About 0.45 ms was encoding and sending (`fetch` with a 400 KB body
  costs more than the JSON). About 0.3 ms was Kysely's `log` hook itself, even one that does
  nothing, and about 0.2 ms recording the query spans. Request spans and their async context
  took about 0.15 ms.
- **Then:** encoding and sending moved to the exporter thread, query spans moved from the log
  hook into a wrapper made once per connection, each statement's attributes are shared, and
  span IDs are hex-encoded through a table. With these, tracing added about 0.6 ms per call on
  the serving thread. Over eight runs at 1,000 streams p50 added 3.1% to 9.5% (median about
  7%) and p99 −0.3% to 7.2% (median about 5%): still over the budget.
- **Last:** most of what was left was the price of `AsyncLocalStorage` on async_hooks. Once
  any store is in use, async_hooks runs a callback for every promise and async resource in the
  process, including every socket write of every fan-out. The server now runs on
  AsyncContextFrame (see Tracing), which keeps context without async_hooks. Before the export
  and query changes the same flag made no visible difference, because they cost more.

All 100 traced changes at each size reached the collector with the API call and the fan-out
in one trace.

`pnpm bench:scale` (`bench/scale/run.sh`) measures the same thing through relays, at a scale
one process can't hold. `bench/scale/docker-compose.yml` runs Postgres, the server, `RELAYS`
relays (2) built from the Dockerfile's `relay` target, and `GENERATORS` load generators (2),
each a `bench/scale/client.mjs generator`. A driver then signs in, switches off the bench flags,
makes a server key and has the generators open `STREAMS` SDK streams (10,000), spread evenly
over every relay. It makes `CHANGES` kill-switch changes (20) one at a time and, for each, waits
until every stream has the next version. The time runs from sending the API call to each
stream's patch arriving. Generators hold their streams the way an SDK does, from worker
threads: they reconnect with `Last-Event-ID`, count gaps in the versions and read only each
event's `id:` and `event:` lines. `dns:relay:8090` in a list stands for every replica's
address. The JSON report (in `bench/results`, `OUT`) holds the commit and machine, the time
to connect, what the server and each relay hold while measuring (from their `/metrics`),
latency percentiles overall and per change, each generator's failures, reconnects and gaps,
and the busiest generator thread's event-loop utilisation during a change. Above 0.9, the
generators rather than the relays set the pace, and the driver warns. It exits 1 if a change
doesn't reach every stream within `--change-timeout` (60 s) or any stream saw a gap.
`TARGETS=http://server:8080` points the streams at the server instead, for comparison.
`NOFILE` sets the open files per container, which can't exceed the Docker host's hard limit.
`apps/relay/src/scale-bench.test.ts` runs the generator and driver against a real server and
two relays. Every stream has to time every change, the server has to hold one stream per
relay, and runs that can't connect or get bad arguments have to fail.

`bench/scale/local.sh` runs the same stack without building images: Postgres in Docker and the
built server, relays and generators as local processes, relay N on `127.0.1.N:8090` so each
generator has a full ephemeral port range per relay. `PROF=1` writes CPU profiles of the server
and relays. Every process holds its streams within the shell's open-file limit, so 50,000
streams need at least four relays and four generators where that limit is 20,000.

Results on one 4-vCPU Xeon at 2.3 GHz (Node 22, Linux), with the server, relays, generators and
driver sharing its cores, three runs each, medians of each column (every run in
`bench/results/scale-runs.json`, the median run by p50 in `scale-10k.json` and
`scale-50k.json`, and the runs before the change below in `scale-*-before.json`):

| Streams | Relays | Connect | p50                 | p90                 | p99                 | max                 |
| ------- | ------ | ------- | ------------------- | ------------------- | ------------------- | ------------------- |
| 10,000  | 2      | 1.1 s   | 43 ms (was 48 ms)   | 68 ms (was 72 ms)   | 113 ms (was 125 ms) | 137 ms (was 140 ms) |
| 50,000  | 4      | 3.7 s   | 175 ms (was 208 ms) | 297 ms (was 331 ms) | 429 ms (was 472 ms) | 480 ms (was 540 ms) |

The server held one stream per relay throughout, no stream saw a gap or reconnected, and the
busiest generator thread stayed under 0.6 utilisation, so the relays set the pace. With four
streams through one relay a change arrives in 10 ms at p50: the write transaction, `NOTIFY`
and two hops.

Profiling the relays at 50,000 streams showed where a change's time goes. Before the change,
the hub serialised every patch with `JSON.stringify` and wrote it as a string once per stream,
so each change cost 12,500 serialisations and UTF-8 encodings per relay, and a `put` (the
whole ruleset) was concatenated and encoded once per connecting stream. Now the hub encodes
each event once: a change's `patch` and `version` events and each snapshot's `put` are one
`Buffer` each, kept in a `WeakMap` keyed by the change or snapshot object and written to every
stream, and the heartbeat is one constant buffer. For that the relay's feed hands out one
snapshot object per version (it made a new one per call, which missed the cache on every
connect and made connecting 10% slower in the first measurement). `counts()`, which `/metrics`
calls on every scrape, keeps running totals instead of walking every stream, and broadcasts
iterate the subscriber set instead of copying it per change. Formatting no longer shows in the
profile. What is left is the write itself: `writev` is 62% of each relay's busy time and the
garbage collector 12%, and on loopback that syscall includes the receiving socket's TCP
processing. A microbenchmark of 10,000 loopback sockets measured 13–16 µs per write whether
through `res.write` with chunked framing, a pre-framed buffer on the socket, or an unframed
body, so a relay delivers to roughly 70,000 streams per second per core and a change's spread
grows with streams per relay. More relays (or more cores per relay host) is the lever, which
is what the relay tier is for.

`pnpm bench:audit [--entries N] [--runs N] [--budget MS] [--out FILE]` seeds one project
with 1,000,000 audit entries over 400 days in a stock `postgres:17-alpine` (2,000 flags, 200
segments, 50 actors with a skewed share of changes, a reason on one entry in three and a link
on one in ten), then times 200 runs of `searchAudit`, the function behind the route, per query
with a 50-entry page and its diffs. It writes `bench/results/audit.json` and exits 1 if any
p95 reaches the budget (50 ms). On a 4-vCPU Xeon with Node 22 (table 728 MB, search index
38 MB), in ms:

| Query                                | p50         | p95         | p99         |
| ------------------------------------ | ----------- | ----------- | ----------- |
| newest page                          | 1.45        | 2.38        | 7.02        |
| deep page (keyset cursor at 500,000) | 1.13        | 2.51        | 4.85        |
| one flag                             | 1.11        | 2.31        | 6.11        |
| one actor (frequent / rare)          | 0.93 / 1.05 | 1.93 / 2.10 | 8.15 / 5.49 |
| text: unique ticket number           | 0.89        | 1.48        | 3.08        |
| text: common word / phrase           | 1.22 / 1.39 | 2.16 / 2.53 | 5.25 / 3.92 |
| text: no match                       | 0.65        | 0.90        | 1.00        |
| one day / 30 days a year ago         | 0.90 / 0.85 | 1.25 / 1.32 | 5.75 / 2.56 |
| flag in the last 90 days             | 0.90        | 1.42        | 3.97        |
| actor and word / word in one week    | 1.35 / 1.22 | 2.81 / 1.85 | 6.21 / 2.00 |

`pnpm bench:faults [--rounds N] [--out FILE]` runs `apps/server/test/faults` with N rounds
per fault (10) and writes a JSON report (`bench/results/faults.json` by default) when every
test passed. Schema 1 holds the commit, the machine, the configuration, every round, and per
fault the min, median, nearest-rank p95 and max of the time to the first accepted write, to
every SDK serving the change and to every SDK being ready, with totals of refused writes and
default evaluations. The report is refused unless every fault ran all its rounds. The
`nightly` workflow runs it at 03:17 UTC (or on demand with a round count), adds the summary
table to the job summary and keeps the JSON as an artifact for 90 days.

The published report, 10 rounds per fault on a 4-vCPU Xeon with Node 22 and PostgreSQL 17,
in ms from the fault (median / p95 / max):

| Fault                                   | First accepted write | Every SDK serves the change | Every SDK ready again | Refused writes |
| --------------------------------------- | -------------------- | --------------------------- | --------------------- | -------------- |
| none                                    | 42 / 154 / 154       | 42 / 157 / 157              | never stale           | 0              |
| `postgres-connections` (3–20 sessions)  | 52 / 151 / 151       | 103 / 165 / 165             | never stale           | 1              |
| `listen-sessions` (2 sessions)          | 28 / 45 / 45         | 1,015 / 1,043 / 1,043       | never stale           | 0              |
| `instance` (41–67 connections, SIGKILL) | 84 / 204 / 204       | 1,038 / 1,067 / 1,067       | 1,003 / 1,038 / 1,038 | 4              |

What the numbers come from:

- **Pooled connections.** A write that lands on a terminated connection fails with 500
  (once over ten rounds); the pool drops the connection and the retry 50 ms later gets a
  fresh one. Open streams don't hold a pooled connection, so no SDK goes stale.
- **LISTEN sessions.** Writes are unaffected, but the notification for the change is lost.
  The listener reconnects after its fixed 1 s delay and catches up from `ruleset_changes`,
  which accounts for nearly all of the 1,015 ms.
- **Instance.** A write in flight to the killed instance is lost with its connection, and
  the retry goes to the other one, since the balancer skips a backend that refuses the
  connection (four lost writes over ten rounds). Its SDKs go stale, wait the first jittered
  reconnect delay (0.5–1 s), reconnect through the balancer to the other instance and resume
  from `Last-Event-ID`, so they get exactly the missed patches rather than a snapshot.
- Across all 40 rounds no evaluation fell back to the caller's default, and every SDK ended
  on the server's checksum without a resync.

`examples/demo.sh` repeats the instance case by hand against Docker: it SIGKILLs the
container serving the app, saves the kill switch on the other and starts the container again.
The app has the change about 2–3 s after the start, most of which is the container booting
and running its migration check; it then serves the same checksum as the other instance.

## Dependencies

Each is mainstream, maintained, and pinned exactly. pnpm refuses any version (direct or
transitive) published less than 14 days ago (`minimumReleaseAge`). The exceptions are
security fixes taken on purpose and named in `pnpm-workspace.yaml`:

| Package                                                                                                                    | Why                                                                       |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| zod                                                                                                                        | one schema language for server validation, SDK checks and UI field errors |
| fastify, @fastify/cookie, @fastify/static                                                                                  | HTTP server; static serving handles path traversal so we don't            |
| pino                                                                                                                       | JSON logging with redaction (Fastify's logger)                            |
| kysely, pg                                                                                                                 | typed SQL without an ORM; the queries stay visible                        |
| react, react-dom, react-router                                                                                             | admin UI                                                                  |
| @openfeature/server-sdk (optional peer)                                                                                    | the vendor-neutral flag API the provider implements                       |
| dev: vitest, fast-check, Testcontainers, Playwright, axe, Testing Library, jsdom, Vite, ESLint, Prettier, TypeScript, yaml | the gate; yaml reads the alert rules in a test                            |

Security exceptions to the 14-day rule: zod 4.6.6 (memory exhaustion validating oversized
collections), fastify 5.12.7 (header validation bypass), fast-uri 3.1.9 / 4.2.3 (URI parsing,
under fastify's ajv, which we don't use for validation), undici 8.12.2 (dev only, via jsdom),
glob 15.0.14 (cancelled searches kept walking the filesystem, `ignore` patterns skipped the
brace expansion limit, absolute and directory-name `ignore` patterns were dropped or misread, and
`childrenIgnored()` could be bypassed; used by @fastify/static and Testcontainers; it needs
minimatch 11.0.26 or later, so 11.0.31 is in the tree too), minimatch 11.0.25 (denial of
service on crafted patterns, a `__proto__` key that bypassed the matcher cache's weighting, and
superlinear compile time in `mergeRows` from repeated key recomputation; used by ESLint and
Testcontainers), with what they need: path-scurry, @isaacs/nonrecursive-glob-match (same
author as minimatch) and brace-expansion 5.1.6, a day short of the window, and
cross-spawn 7.1.1 (command injection through batch files and through commands that are not a
plain program name or path, on Windows; dev only, via ESLint). react-router is pinned at 7.18.5, past the
route-matching denial of service and the prototype pollution in its vendored turbo-stream. Outside
the window and taken the usual way: Vite 8.3.8 (its dev server, exposed on the network,
served files outside the project; we only build with it), and semver 6.3.2 / 7.8.6 (regular
expression denial of service on crafted version ranges; dev only, via Babel and
typescript-eslint).

Not dependencies, on purpose: the MurmurHash, semver parser, regex engine, SSE parser and
Prometheus exposition are each under 300 lines here, tested against references, and keep the
SDKs free of transitive code. The statistics in `packages/stats` (about 750 lines) are the
same trade: a few special functions and tests, checked against published tables, instead of
a numerics library many times the size. So is `packages/telemetry`: tracing and its OTLP exporter in
about 1,100 lines, where the OpenTelemetry SDK would bring dozens of packages to every install.

## Larger deployments

More instances already work: streams, the scheduler, migrations and the sign-in limiter
coordinate through Postgres, so the only requirement is a load balancer that allows long-lived
responses. `docker compose --profile multi` runs a second instance on port 8081 against the
same database, which is what the demo uses to show both sharing one sign-in budget and serving
identical checksums.

One LISTEN connection per instance is fine for hundreds of instances. For millions of streams,
put a tier of relays (`apps/relay`, see [The relay](#the-relay)) in front: each holds SDK streams
and subscribes once per environment, which is how hosted flag services fan out to edge locations.

For large rulesets, patches are already per flag, and the snapshot is the expensive part.
Snapshots can be served from object storage, keyed by version, and carried by a CDN. Exposure
volume grows by one row per flag, variant, hour and environment from the hourly upserts. For
per-user analytics, send events to a log such as Kafka or Kinesis and aggregate them there.

## Further reading

- OpenFeature, "Specification" — https://openfeature.dev/specification/
- OpenFeature, "Providers" — https://openfeature.dev/docs/reference/concepts/provider
- Unleash, "Stickiness" — https://docs.getunleash.io/reference/stickiness
- LaunchDarkly, "Percentage rollouts" — https://launchdarkly.com/docs/home/releases/percentage-rollouts
- LaunchDarkly, "Client-side, server-side, and edge SDKs" — https://launchdarkly.com/docs/sdk/concepts/client-side-server-side
- Pete Hodgson, "Feature Toggles (aka Feature Flags)" — https://martinfowler.com/articles/feature-toggles.html
- Russ Cox, "Regular Expression Matching Can Be Simple And Fast" — https://swtch.com/~rsc/regexp/regexp1.html
- Russ Cox, "Regular Expression Matching: the Virtual Machine Approach" — https://swtch.com/~rsc/regexp/regexp2.html
- Austin Appleby, "SMHasher / MurmurHash3" — https://github.com/aappleby/smhasher
- WHATWG, "HTML Standard: Server-sent events" — https://html.spec.whatwg.org/multipage/server-sent-events.html
- Tom Preston-Werner, "Semantic Versioning 2.0.0" — https://semver.org
- PostgreSQL, "NOTIFY" and "SELECT ... FOR UPDATE SKIP LOCKED" — https://www.postgresql.org/docs/current/sql-notify.html, https://www.postgresql.org/docs/current/sql-select.html
- OWASP, "Password Storage Cheat Sheet" and "Cross-Site Request Forgery Prevention Cheat Sheet" — https://cheatsheetseries.owasp.org/
