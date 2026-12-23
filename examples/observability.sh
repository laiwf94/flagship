#!/usr/bin/env bash
# Operability against the Docker stack, in two parts.
#
# One trace from an API call to the app that receives it: a Node app on
# instance B follows a new flag, and a targeting change goes to instance A with
# a traceparent. The app prints the traceparent its patch arrived with; the
# collector must then hold that trace with A's request span under the caller,
# its queries under the request, and B's fan-out span, the very span the app
# names, under the request and writing to the app's stream. Then /metrics on A
# shows the request in its latency histogram and the spans as exported.
#
# A stopped app marked stale: the app's heartbeats make it a connected
# instance on the ruleset version just sent, read on A although it beats to
# B; once it is stopped it turns stale after three missed heartbeats.
#
# demo.sh starts the stack with FLAGSHIP_OTLP_ENDPOINT pointing at
# examples/otlp-collector.mjs on this machine and FLAGSHIP_SDK_HEARTBEAT_SECONDS
# at 10, and passes the collector's file in FLAGSHIP_SPANS. On its own, start
# the stack that way first and this starts the collector itself:
#   FLAGSHIP_OTLP_ENDPOINT=http://host.docker.internal:4318 FLAGSHIP_SDK_HEARTBEAT_SECONDS=10 \
#     docker compose --profile multi up -d --build --wait
#   bash examples/observability.sh
# Needs Docker, Node 22 and pnpm, with @flagship/node built.
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROFILES=${COMPOSE_PROFILES:-multi}

A=${FLAGSHIP_URL:-http://localhost:8080}
B=${FLAGSHIP_URL_B:-http://localhost:8081}
EMAIL=admin@example.com
PASSWORD=${FLAGSHIP_ADMIN_PASSWORD:-demo-password-change-me}
P=/api/projects/default
WORK=$(mktemp -d)
JAR=$WORK/cookies
LOG=$WORK/app.log
SPANS=${FLAGSHIP_SPANS:-}
TRACE=
PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() {
  echo "FAILED: $*"
  [[ -s $LOG ]] && { echo "--- app.log"; tail -40 "$LOG"; }
  [[ -n $TRACE && -s $SPANS ]] && { echo "--- spans of $TRACE"; grep -F "\"traceId\":\"$TRACE\"" "$SPANS" || true; }
  [[ -s $WORK/collector.log ]] && { echo "--- collector.log"; cat "$WORK/collector.log"; }
  exit 1
}
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s)$1))"; }
hex() { node -e "console.log(require('node:crypto').randomBytes($1).toString('hex'))"; }
# wait_in FILE PATTERN [SECONDS]: wait for a line matching PATTERN in FILE, then print it.
wait_in() {
  local file=$1 pattern=$2 limit=${3:-30} start
  start=$(date +%s)
  until grep -qE -- "$pattern" "$file" 2>/dev/null; do
    (($(date +%s) - start > limit)) && fail "timed out after ${limit}s waiting for: $pattern"
    sleep 0.1
  done
  grep -E -- "$pattern" "$file" | tail -1
}

if [[ -z $SPANS ]]; then
  SPANS=$WORK/spans.jsonl
  node examples/otlp-collector.mjs "$SPANS" >"$WORK/collector.log" 2>&1 &
  PIDS+=($!)
  wait_in "$WORK/collector.log" 'listening on' 10 >/dev/null
fi

CSRF=$(curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" "$A/api/session" | json '.csrfToken')
api() {
  curl -fsS -b "$JAR" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" -X "$1" "$A$2" ${3:+-d "$3"}
}

step "Tracing: a change made on A with a traceparent, followed by an app on B"
FLAG="traced-$(date +%H%M%S)"
api POST "$P/flags" "{\"key\":\"$FLAG\",\"name\":\"Traced\",\"type\":\"boolean\"}" >/dev/null
KEY=$(api POST "$P/environments/production/api-keys" '{"kind":"server","name":"observability demo"}' | json '.secret')
FLAGSHIP_SDK_KEY=$KEY FLAGSHIP_URL=$B FLAGSHIP_FLAG=$FLAG node examples/node-app/app.mjs >"$LOG" 2>&1 &
APP_PID=$!
PIDS+=("$APP_PID")
wait_in "$LOG" "ready: $FLAG is on for 0/1000"
INSTANCE=$(wait_in "$LOG" '^\[app\] instance ' | cut -d' ' -f3)

TRACE=$(hex 16)
CALLER=$(hex 8)
VERSION=$(api GET "$P/flags/$FLAG" | json '.environments.production.version')
curl -fsS -o /dev/null -b "$JAR" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" \
  -H "traceparent: 00-$TRACE-$CALLER-01" -X PUT "$A$P/flags/$FLAG/environments/production" \
  -d "{\"version\":$VERSION,\"enabled\":true,\"offVariant\":\"off\",\"prerequisites\":[],\"rules\":[],\"fallthrough\":{\"variant\":\"on\"}}"
echo "PUT on A with traceparent 00-$TRACE-$CALLER-01: $FLAG on for everyone"
RECEIVED=$(wait_in "$LOG" "received v[0-9]+ in trace 00-$TRACE-[0-9a-f]{16}-01" 15)
wait_in "$LOG" "change: $FLAG is on for 1000/1000" 5
FANOUT=$(echo "$RECEIVED" | sed -E 's/.*-([0-9a-f]{16})-01$/\1/')
RULESET=$(echo "$RECEIVED" | sed -E 's/.*received v([0-9]+) .*/\1/')
echo "the app received ruleset v$RULESET from fan-out span $FANOUT"

step "The collector holds one trace from the call to the app's stream"
HOST_A=$(docker inspect -f '{{.Config.Hostname}}' "$(docker compose ps -q flagship)")
HOST_B=$(docker inspect -f '{{.Config.Hostname}}' "$(docker compose ps -q flagship-b)")
# check_trace: prints the trace as a tree and exits 0 once it holds everything
# it should; exits 1 with what is missing, printed to stderr.
check_trace() {
  TRACE=$TRACE CALLER=$CALLER FANOUT=$FANOUT HOST_A=$HOST_A HOST_B=$HOST_B node -e '
    const fs = require("node:fs");
    const { TRACE, CALLER, FANOUT, HOST_A, HOST_B } = process.env;
    const spans = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l)).filter((s) => s.traceId === TRACE);
    // service.instance.id is "<host name>:<pid>", and each container has a host name of its own.
    const from = (s, host) => s.instance === host || (s.instance ?? "").startsWith(`${host}:`);
    const on = (s) => (from(s, HOST_A) ? "A" : from(s, HOST_B) ? "B" : "?");
    const request = spans.find((s) => s.kind === "server" && s.parentSpanId === CALLER);
    const fanout = spans.find((s) => s.spanId === FANOUT);
    const missing = [];
    if (!request) missing.push("the request span under the caller");
    else {
      if (on(request) !== "A") missing.push("the request span from A");
      if (!spans.some((s) => s.kind === "client" && s.parentSpanId === request.spanId))
        missing.push("query spans under the request");
    }
    if (!fanout) missing.push(`fan-out span ${FANOUT}, the one the app named`);
    else {
      if (fanout.name !== "stream fan-out" || fanout.kind !== "consumer") missing.push("a consumer span named stream fan-out");
      if (on(fanout) !== "B") missing.push("the fan-out span from B");
      if (request && fanout.parentSpanId !== request.spanId) missing.push("the fan-out under the request");
      if (!(fanout.attributes["flagship.streams"] >= 1)) missing.push("the fan-out writing to a stream");
    }
    if (missing.length > 0) {
      console.error(`${spans.length} spans so far; missing: ${missing.join(", ")}`);
      process.exit(1);
    }
    const children = new Map();
    for (const s of spans) {
      const list = children.get(s.parentSpanId) ?? [];
      list.push(s);
      children.set(s.parentSpanId, list);
    }
    const print = (s, depth) => {
      const a = s.attributes;
      const extra = s.name === "stream fan-out"
        ? ` streams=${a["flagship.streams"]} version=${a["flagship.version"]}` : "";
      const mark = s.spanId === FANOUT ? "  <- the app received its patch from this one" : "";
      console.log(`${"  ".repeat(depth)}${s.name} [${on(s)}] ${(s.endMs - s.startMs).toFixed(1)} ms${extra}${mark}`);
      for (const c of (children.get(s.spanId) ?? []).sort((x, y) => x.startMs - y.startMs)) print(c, depth + 1);
    };
    console.log(`trace ${TRACE}, ${spans.length} spans`);
    print(request, 0);
  ' "$SPANS"
}
start=$(date +%s)
until check_trace 2>"$WORK/trace.err"; do
  # Spans wait up to 5 s in each server's queue before they are sent.
  (($(date +%s) - start > 20)) && fail "the trace is incomplete: $(cat "$WORK/trace.err")"
  sleep 0.5
done

step "/metrics on A: the request in its latency histogram, the spans exported"
# Without FLAGSHIP_METRICS_TOKEN, /metrics answers loopback only, so read it from
# inside A's container, as its healthcheck reaches /readyz.
METRICS=$(docker compose exec -T flagship /nodejs/bin/node -e \
  "fetch('http://127.0.0.1:8080/metrics').then(async (r) => { if (!r.ok) process.exit(1); process.stdout.write(await r.text()); })") ||
  fail "could not read /metrics inside A's container"
echo "$METRICS" | grep -E '^flagship_admin_request_duration_seconds_count\{method="PUT",route="/api/projects/:project/flags/:flag/environments/:environment"\}' ||
  fail "no latency histogram for the PUT on A"
echo "$METRICS" | grep -E '^flagship_trace_spans_total\{result="exported"\} [1-9]' ||
  fail "A has exported no spans"

step "Connected SDKs: the app is connected on the ruleset it was sent, then stale once stopped"
# instance FIELD: FIELD of the app's instance in A's list, or undefined.
instance() {
  api GET "$P/environments/production/sdk-instances" | json ".instances.find(i => i.id === '$INSTANCE')?.$1"
}
start=$(date +%s)
until [[ $(instance state) == connected && $(instance rulesetVersion) == "$RULESET" ]]; do
  # The SDK beats once per interval, so this can take one interval.
  (($(date +%s) - start > 75)) && fail "instance $INSTANCE never showed as connected on v$RULESET"
  sleep 1
done
api GET "$P/environments/production/sdk-instances" | json ".instances.filter(i => i.id === '$INSTANCE').map(i =>
  \`\${i.id}: \${i.sdk} \${i.version} on \${i.runtime}, \${i.connection}, ruleset v\${i.rulesetVersion} (\${i.rulesetBehind} behind), \${i.state}\`)[0]"
STALE_AFTER=$(api GET "$P/environments/production/sdk-instances" | json '.staleAfterSeconds')
kill "$APP_PID"
wait "$APP_PID" 2>/dev/null || true
echo "app stopped; an instance turns stale after ${STALE_AFTER}s without a heartbeat"
start=$(date +%s)
until [[ $(instance state) == stale ]]; do
  (($(date +%s) - start > STALE_AFTER + 30)) && fail "instance $INSTANCE is still $(instance state)"
  sleep 1
done
echo "$INSTANCE is stale $(($(date +%s) - start))s after the app stopped"
api GET "$P/environments/production/sdk-instances" | json '.summary'
