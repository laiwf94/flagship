#!/usr/bin/env bash
# The relay against the Docker stack, with its upstream killed. A relay on
# :8090 sits in front of instance A and a Node app follows a flag through it.
# The relay starts from a signed offline bundle and buffers events on disk.
# Then A is SIGKILLed, and while it is down:
# - the app keeps evaluating from the stream the relay holds open,
# - a second app starts cold against the relay and gets the same ruleset,
# - a client key's evaluation and three events requests are answered,
# - a change saved on B, which the relay does not follow, waits,
# - the relay itself is restarted: it comes back from its bundle, the apps
#   reconnect and the buffered events are still on disk.
# When A is back the relay resumes from its last version, the app gets the
# change made on B, the events reach the server exactly once, and the app, A
# and the relay hold one checksum.
# demo.sh runs this after examples/runtimes.sh; it also runs on its own
# against a running stack (docker compose --profile multi up -d --build --wait).
# Needs Docker, Node 22 and pnpm. Leaves the stack and the relay running.
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROFILES=multi,relay

A=${FLAGSHIP_URL:-http://localhost:8080}
B=${FLAGSHIP_URL_B:-http://localhost:8081}
R=${FLAGSHIP_RELAY_URL:-http://localhost:8090}
EMAIL=admin@example.com
PASSWORD=${FLAGSHIP_ADMIN_PASSWORD:-demo-password-change-me}
P=/api/projects/default
WORK=$(mktemp -d)
JAR=$WORK/cookies
LOG=$WORK/app.log
LOG2=$WORK/cold-app.log
PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  # A failed run must not leave the stack without its first instance.
  docker compose start flagship >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() {
  echo "FAILED: $*"
  for f in "$LOG" "$LOG2"; do [[ -s $f ]] && { echo "--- $(basename "$f")"; tail -40 "$f"; }; done
  echo "--- relay"
  docker compose logs --tail 40 relay || true
  exit 1
}
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s)$1))"; }
ms() { node -e 'console.log(Math.round(performance.timeOrigin + performance.now()))'; }
# until_ok SECONDS WHAT COMMAND...: run COMMAND until it succeeds.
until_ok() {
  local limit=$1 what=$2 start
  shift 2
  start=$(date +%s)
  until "$@" >/dev/null 2>&1; do
    (($(date +%s) - start > limit)) && fail "timed out after ${limit}s waiting for $what"
    sleep 0.2
  done
}
# metric NAME: one value from the relay's /metrics.
metric() { curl -fsS "$R/metrics" | awk -v n="$1" '$1 == n { print $2 }'; }
# metric_is NAME VALUE: whether the relay reports VALUE for NAME, for until_ok.
metric_is() { [[ $(metric "$1") == "$2" ]]; }

step "The relay: build its image (the relay target of the Dockerfile)"
pnpm --filter @flagship/core --filter @flagship/node build >/dev/null
docker compose build relay >/dev/null
docker image inspect flagship-relay:local --format 'flagship-relay:local {{.Size}} bytes'

CSRF=$(curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" "$A/api/session" | json '.csrfToken')
# api URL METHOD PATH [BODY]: an admin call on the instance at URL (sessions live in
# Postgres, so the one cookie works on A and on B).
api() {
  curl -fsS -b "$JAR" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" -X "$2" "$1$3" ${4:+-d "$4"}
}

RUN=$(date +%H%M%S)
FLAG="relay-banner-$RUN"
COUNTED="relay-counted-$RUN"
api "$A" POST "$P/flags" "{\"key\":\"$FLAG\",\"name\":\"Relay banner\",\"type\":\"boolean\",\"clientSide\":true}" >/dev/null
api "$A" POST "$P/flags" "{\"key\":\"$COUNTED\",\"name\":\"Relay counted\",\"type\":\"boolean\"}" >/dev/null
ver=$(api "$A" GET "$P/flags/$FLAG" | json '.environments.production.version')
api "$A" PUT "$P/flags/$FLAG/environments/production" \
  "{\"version\":$ver,\"enabled\":true,\"offVariant\":\"off\",\"prerequisites\":[],\"rules\":[],\"fallthrough\":{\"rollout\":{\"variants\":[{\"variant\":\"on\",\"weight\":30000},{\"variant\":\"off\",\"weight\":70000}]}}}" >/dev/null
export SERVER_KEY CLIENT_KEY
SERVER_KEY=$(api "$A" POST "$P/environments/production/api-keys" '{"kind":"server","name":"relay demo"}' | json '.secret')
CLIENT_KEY=$(api "$A" POST "$P/environments/production/api-keys" '{"kind":"client","name":"relay demo page"}' | json '.secret')
echo "flag $FLAG at 30% in production; server key ${SERVER_KEY:0:12}…, client key ${CLIENT_KEY:0:12}…"

step "Sign an offline bundle: a key pair, then the rulesets and key hashes for both keys"
KEYS=$(docker compose run --rm --no-deps -T relay dist/bundle-main.js keygen)
export FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY
FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY=$(echo "$KEYS" | sed -n 's/^FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY=//p')
FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY=$(echo "$KEYS" | sed -n 's/^FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY=//p')
[[ -n $FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY && -n $FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY ]] || fail "keygen printed: $KEYS"
echo "public key $FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY (the signing half stays with whoever makes bundles)"
# make_bundle: what a scheduled job would run to keep the relay's bundle fresh.
make_bundle() {
  FLAGSHIP_UPSTREAM_URL=http://flagship:8080 FLAGSHIP_RELAY_BUNDLE_KEYS="$SERVER_KEY,$CLIENT_KEY" \
    docker compose run --rm --no-deps -T -e FLAGSHIP_UPSTREAM_URL -e FLAGSHIP_RELAY_BUNDLE_KEYS \
    -e FLAGSHIP_RELAY_BUNDLE_SIGNING_KEY relay dist/bundle-main.js create /data/bundle.json
}
make_bundle
docker compose run --rm --no-deps -T -e FLAGSHIP_RELAY_BUNDLE_PUBLIC_KEY relay dist/bundle-main.js verify /data/bundle.json

step "Start the relay in front of A, and the Node app on the relay"
# --force-recreate: a relay left from an earlier run holds that run's public key.
docker compose up -d --wait --no-deps --force-recreate relay
echo "relay $R/readyz $(curl -fsS "$R/readyz")"
# Records an earlier, interrupted run left in the volume wait for keys that
# never come back, so the checks below count from here.
BASE=$(metric flagship_relay_events_buffered)
FLAGSHIP_SDK_KEY=$SERVER_KEY FLAGSHIP_URL=$R FLAGSHIP_FLAG=$FLAG node examples/node-app/app.mjs >"$LOG" 2>&1 &
APP_PID=$!
PIDS+=("$APP_PID")
FROM=0
mark() { FROM=$(wc -l <"$LOG"); }
since() { tail -n +"$((FROM + 1))" "$LOG"; }
# wait_for PATTERN [SECONDS]: wait for the app to print a matching line after
# the last mark, then print it.
wait_for() {
  local pattern=$1 limit=${2:-15} start
  start=$(date +%s)
  until since | grep -q -- "$pattern"; do
    (($(date +%s) - start > limit)) && fail "timed out after ${limit}s waiting for: $pattern"
    sleep 0.05
  done
  since | grep -- "$pattern" | tail -1
}
# ask: have the app evaluate its 1,000 users again and print the line.
ask() {
  mark
  kill -USR1 "$APP_PID"
  wait_for 'asked'
}
on_count() { sed -E 's/.* is on for ([0-9]+)\/1000.*/\1/' <<<"$1"; }
checksum_of() { sed -E 's/.*checksum ([0-9a-f]{64}).*/\1/' <<<"$1"; }

READY=$(wait_for "ready: $FLAG is on for")
echo "$READY"
ON=$(on_count "$READY")
SUM=$(checksum_of "$READY")
SUM_A=$(curl -fsS -H "authorization: Bearer $SERVER_KEY" "$A/sdk/v1/ruleset" | json '.checksum')
[[ $SUM == "$SUM_A" ]] || fail "the app's checksum through the relay differs from A's"
((ON > 200 && ON < 400)) || fail "expected about 300 of 1,000 users on at 30%, got $ON"
echo "the app, through the relay, holds A's checksum ${SUM_A:0:16}…; the relay holds $(metric flagship_relay_upstream_connected) upstream stream"

step "Kill the upstream: SIGKILL instance A"
mark
docker compose kill -s SIGKILL flagship >/dev/null
until_ok 30 "the relay to notice" metric_is flagship_relay_upstream_connected 0
echo "the relay's upstream stream is gone; the app's stream to the relay is not"
LINE=$(ask)
echo "$LINE"
[[ $LINE == *"status ready"* && $(on_count "$LINE") == "$ON" && $(checksum_of "$LINE") == "$SUM" ]] ||
  fail "the app stopped serving what it had"

step "A second app starts cold against the relay while A is down"
FLAGSHIP_SDK_KEY=$SERVER_KEY FLAGSHIP_URL=$R FLAGSHIP_FLAG=$FLAG node examples/node-app/app.mjs >"$LOG2" 2>&1 &
PIDS+=($!)
T0=$(ms)
until_ok 15 "the cold app" grep -q "ready: $FLAG" "$LOG2"
COLD=$(grep "ready: $FLAG" "$LOG2")
echo "$COLD"
echo "ready $(($(ms) - T0)) ms after starting"
[[ $(on_count "$COLD") == "$ON" && $(checksum_of "$COLD") == "$SUM" ]] || fail "the cold app disagrees with the first"
kill "${PIDS[-1]}"

step "A browser's client key and three events requests, while A is down"
EVAL=$(curl -fsS -H "authorization: Bearer $CLIENT_KEY" -H 'content-type: application/json' \
  -d '{"context":{"key":"user-1"}}' "$R/sdk/v1/evaluate")
echo "user-1 gets $(echo "$EVAL" | json ".flags['$FLAG'].variant") at version $(echo "$EVAL" | json '.version')"
[[ $(echo "$EVAL" | json '.checksum') =~ ^[0-9a-f]{64}$ ]] || fail "no checksum in the evaluation"
SENT=0
for n in 5 7 9; do
  code=$(curl -sS -o "$WORK/events.json" -w '%{http_code}' -H "authorization: Bearer $SERVER_KEY" \
    -H 'content-type: application/json' \
    -d "{\"events\":[{\"flag\":\"$COUNTED\",\"variant\":\"on\",\"count\":$n}]}" "$R/sdk/v1/events")
  [[ $code == 202 ]] || fail "events request answered $code: $(cat "$WORK/events.json")"
  SENT=$((SENT + n))
done
# The apps' own exposure batches wait there too, so at least three.
BUFFERED=$(metric flagship_relay_events_buffered)
echo "three requests answered 202 for $SENT exposures; $BUFFERED requests waiting on the relay's disk, the apps' included"
((BUFFERED - BASE >= 3)) || fail "expected at least 3 more buffered requests, got $((BUFFERED - BASE))"

step "A change saved on B while A is down waits for the relay's upstream"
api "$B" POST "$P/flags/$FLAG/environments/production/kill-switch" '{"enabled":false}' >/dev/null
echo "kill switch saved on B"
sleep 2
LINE=$(ask)
echo "$LINE"
[[ $(on_count "$LINE") == "$ON" ]] || fail "the app changed although the relay can't reach its upstream"

step "Restart the relay with A still down: it comes back from its signed bundle"
# The bundle holds the version the app has: nothing reached the relay since.
mark
docker compose restart relay >/dev/null
T0=$(ms)
until_ok 30 "the relay to be ready" curl -fsS "$R/readyz"
AFTER=$(metric flagship_relay_events_buffered)
echo "ready $(($(ms) - T0)) ms after the restart, with $AFTER events requests still buffered"
((AFTER >= BUFFERED)) || fail "buffered events were lost in the restart ($BUFFERED before, $AFTER after)"
wait_for 'status ready' 30
LINE=$(ask)
echo "$LINE"
[[ $(on_count "$LINE") == "$ON" && $(checksum_of "$LINE") == "$SUM" ]] || fail "the app changed across the relay restart"
echo "the app reconnected; the relay accepted its key from the bundle ($(metric 'flagship_relay_key_checks_total{result="bundle"}') checks)"

step "Start A again: the relay resumes and the app gets the change made on B"
mark
T0=$(ms)
docker compose start flagship >/dev/null
wait_for "change: $FLAG is on for 0/1000" 90
echo "the app had B's kill switch $(($(ms) - T0)) ms after A was started"
SUM_A=$(curl -fsS -H "authorization: Bearer $SERVER_KEY" "$A/sdk/v1/ruleset" | json '.checksum')
SUM_R=$(curl -fsS -H "authorization: Bearer $SERVER_KEY" "$R/sdk/v1/ruleset" | json '.checksum')
LINE=$(ask)
printf 'app   %s\nA     %s\nrelay %s\n' "$(checksum_of "$LINE")" "$SUM_A" "$SUM_R"
[[ $(checksum_of "$LINE") == "$SUM_A" && $SUM_R == "$SUM_A" ]] || fail "checksums differ after recovery"

step "The buffered events reach the server exactly once"
counted() {
  api "$A" GET "$P/flags/$COUNTED/exposures?environment=production&hours=1" |
    json ".totals.reduce((n, t) => n + t.count, 0)"
}
counted_is() { [[ $(counted) == "$1" ]]; }
until_ok 60 "the buffered events to drain" metric_is flagship_relay_events_buffered "$BASE"
until_ok 30 "the server to count $SENT exposures" counted_is "$SENT"
sleep 6
[[ $(counted) == "$SENT" ]] || fail "the server counted $(counted) exposures, not $SENT"
echo "the server counted $SENT exposures for $COUNTED; the relay replayed $(metric 'flagship_relay_events_total{result="replayed"}') requests after its restart"
