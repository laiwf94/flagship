#!/usr/bin/env bash
# One rollout followed by three more runtimes, all on instance B: a Go service
# on sdk/go streaming changes (examples/go-app), a worker on @flagship/edge
# served by workerd (examples/edge), and a React page rendered on the server
# from @flagship/node bootstrap values (examples/react-ssr). Each evaluates
# the same flag for user-0 … user-999 and reports which users are on as a
# digest. At every step of the rollout the three must agree user for user,
# the users from the first step must stay on as it grows, and at the end all
# three hold the ruleset checksum that A and B serve.
# demo.sh runs this last; it also runs on its own against a running stack.
# Needs Node 22, pnpm and Go 1.22 or later.
set -euo pipefail
cd "$(dirname "$0")/.."

A=${FLAGSHIP_URL:-http://localhost:8080}
B=${FLAGSHIP_URL_B:-http://localhost:8081}
EMAIL=admin@example.com
PASSWORD=${FLAGSHIP_ADMIN_PASSWORD:-demo-password-change-me}
EDGE_PORT=${FLAGSHIP_EDGE_PORT:-8787}
SSR_PORT=${FLAGSHIP_SSR_PORT:-3000}
EDGE=http://127.0.0.1:$EDGE_PORT
SSR=http://127.0.0.1:$SSR_PORT
P=/api/projects/default
WORK=$(mktemp -d)
JAR=$WORK/cookies
GLOG=$WORK/go.log
ELOG=$WORK/edge.log
SLOG=$WORK/ssr.log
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
  for f in "$GLOG" "$ELOG" "$SLOG"; do [[ -s $f ]] && { echo "--- $(basename "$f")"; tail -40 "$f"; }; done
  exit 1
}
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s)$1))"; }

step "Three more runtimes: build the Go service, the edge worker's SDK and the React page's SDKs"
pnpm --filter @flagship/core --filter @flagship/node --filter @flagship/browser --filter @flagship/react \
  --filter @flagship/edge build >/dev/null
(cd examples/go-app && go vet ./... && go build -o "$WORK/go-app" .)
echo "go-app built with $(go version | cut -d' ' -f3)"

CSRF=$(curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" "$A/api/session" | json '.csrfToken')
api() {
  curl -fsS -b "$JAR" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" -X "$1" "$A$2" ${3:+-d "$3"}
}

FLAG="new-header-$(date +%H%M%S)"
api POST "$P/flags" "{\"key\":\"$FLAG\",\"name\":\"New header\",\"type\":\"boolean\",\"clientSide\":true}" >/dev/null
SERVER_KEY=$(api POST "$P/environments/production/api-keys" '{"kind":"server","name":"runtimes demo"}' | json '.secret')
CLIENT_KEY=$(api POST "$P/environments/production/api-keys" '{"kind":"client","name":"runtimes demo page"}' | json '.secret')
echo "flag $FLAG (off, visible to client keys); server key ${SERVER_KEY:0:12}…, client key ${CLIENT_KEY:0:12}…"

step "Start them on B: Go (stream), edge worker under workerd (refresh after 500 ms), React SSR"
FLAGSHIP_SDK_KEY=$SERVER_KEY FLAGSHIP_URL=$B "$WORK/go-app" "$FLAG" >"$GLOG" 2>&1 &
PIDS+=($!)
FLAGSHIP_SDK_KEY=$SERVER_KEY FLAGSHIP_URL=$B FLAGSHIP_MAX_AGE_MS=500 PORT=$EDGE_PORT \
  node examples/edge/serve.ts >"$ELOG" 2>&1 &
PIDS+=($!)
FLAGSHIP_SDK_KEY=$SERVER_KEY FLAGSHIP_CLIENT_KEY=$CLIENT_KEY FLAGSHIP_URL=$B FLAGSHIP_FLAG=$FLAG PORT=$SSR_PORT \
  node examples/react-ssr/src/server.ts >"$SLOG" 2>&1 &
PIDS+=($!)
# wait_in FILE PATTERN [SECONDS]: wait for a line matching PATTERN in FILE, then print it.
wait_in() {
  local file=$1 pattern=$2 limit=${3:-30} start
  start=$(date +%s)
  until grep -q -- "$pattern" "$file" 2>/dev/null; do
    (($(date +%s) - start > limit)) && fail "timed out after ${limit}s waiting for: $pattern"
    sleep 0.1
  done
  grep -- "$pattern" "$file" | tail -1
}
wait_in "$GLOG" "\[go\] ready: $FLAG is on for 0/1000"
wait_in "$ELOG" 'workerd on'
wait_in "$SLOG" 'listening on'
until curl -fsS -o /dev/null "$EDGE/summary?flag=$FLAG" 2>/dev/null; do sleep 0.1; done

# summary URL: GET a /summary as "N/1000 digest D checksum C".
summary() {
  curl -fsS "$1/summary?flag=$FLAG" | json '.on + "/" + JSON.parse(s).users + " digest " + JSON.parse(s).digest + " checksum " + JSON.parse(s).checksum'
}
# go_reports: how many ready and change lines the Go service has printed.
go_reports() { grep -c '^\[go\] \(ready\|change\):' "$GLOG" || true; }
# go_mark: later calls to agree wait for a report printed after this.
go_mark() { GO_LINES=$(go_reports); }
# agree: wait for the Go service to report a change after the last go_mark,
# then for the worker and the page to report the same users; prints all three
# and leaves the digest in $DIGEST.
agree() {
  local want line start e s
  start=$(date +%s)
  until (($(go_reports) > GO_LINES)); do
    (($(date +%s) - start > 15)) && fail "the Go service printed no change within 15s"
    sleep 0.05
  done
  line=$(grep '^\[go\] change:' "$GLOG" | tail -1)
  want=$(echo "$line" | sed -E 's/.* is on for ([0-9]+\/1000) users, digest ([0-9a-f]{16}) \(ruleset v[0-9]+, checksum ([0-9a-f]{64})\)/\1 digest \2 checksum \3/')
  start=$(date +%s)
  until e=$(summary "$EDGE") && s=$(summary "$SSR") && [[ $e == "$want" && $s == "$want" ]]; do
    (($(date +%s) - start > 15)) && fail "the runtimes disagree: go $want, edge $e, react $s"
    sleep 0.2
  done
  printf '  go     %s\n  edge   %s\n  react  %s\n' "$want" "$e" "$s"
  DIGEST=$(echo "$want" | cut -d' ' -f3)
}
rollout() { echo "{\"rollout\":{\"variants\":[{\"variant\":\"on\",\"weight\":$(($1 * 1000))},{\"variant\":\"off\",\"weight\":$(((100 - $1) * 1000))}]}}"; }
target() {
  local version
  version=$(api GET "$P/flags/$FLAG" | json '.environments.production.version')
  api PUT "$P/flags/$FLAG/environments/production" \
    "{\"version\":$version,\"enabled\":true,\"offVariant\":\"off\",\"prerequisites\":[],\"rules\":[],\"fallthrough\":$1}" >/dev/null
}
# on_keys: the users the worker serves the flag to, one per line.
on_keys() {
  node -e '
const flag = process.argv[1], base = process.argv[2];
const users = Array.from({ length: 1000 }, (_, i) => i);
Promise.all(users.map((i) => fetch(`${base}/?flag=${flag}&user=${i}`).then((r) => r.json())))
  .then((all) => console.log(all.filter((d) => d.value === true).map((d) => d.user).join("\n")));
' "$FLAG" "$EDGE"
}

step "Roll $FLAG out to 25% on A: all three serve the same users"
go_mark
target "$(rollout 25)"
agree
on_keys >"$WORK/at25"
echo "  $(wc -l <"$WORK/at25") users on, by asking the worker for each one"

step "Grow it to 60%: the same users agree, and everyone from 25% stays on"
go_mark
target "$(rollout 60)"
agree
on_keys >"$WORK/at60"
missing=$(comm -23 <(sort "$WORK/at25") <(sort "$WORK/at60") | wc -l)
((missing == 0)) || fail "$missing users from the 25% step are off at 60%"
echo "  all $(wc -l <"$WORK/at25") users from 25% are among the $(wc -l <"$WORK/at60") at 60%"

step "The page for one of them: rendered with the bootstrap values the browser hydrates with"
USER=$(head -1 "$WORK/at25")
curl -fsS "$SSR/?user=$USER" >"$WORK/page.html"
node -e '
const html = require("node:fs").readFileSync(process.argv[1], "utf8");
const [flag, user] = process.argv.slice(2);
const boot = JSON.parse(html.match(/<script id="flagship-bootstrap" type="application\/json">(.*?)<\/script>/s)[1]);
const shown = html.match(/<p id="checkout"[^>]*>(.*?)<\/p>/)[1];
const f = boot.flags[flag];
console.log(`  ${user}: page shows "${shown}"; bootstrap v${boot.version} for ${boot.contextKey}: ${flag} = ${f.value} (${f.variant}, ${f.reason})`);
if (shown !== "New checkout" || f.value !== true || boot.contextKey !== user) process.exit(1);
' "$WORK/page.html" "$FLAG" "$USER" || fail "the page does not match its bootstrap"
grep -q 'src="/client.js"' "$WORK/page.html" && curl -fsS -o /dev/null "$SSR/client.js" || fail "no client bundle"
echo "  /client.js: $(curl -fsS "$SSR/client.js" | wc -c) bytes, hydrating with BrowserClient and the same bootstrap"

step "Kill switch on A: everyone off, and every runtime holds A's checksum"
go_mark
api POST "$P/flags/$FLAG/environments/production/kill-switch" '{"enabled":false}' >/dev/null
agree
[[ $DIGEST == $(printf '' | sha256sum | cut -c1-16) ]] || fail "someone is still on after the kill switch"
SUM_A=$(curl -fsS -H "authorization: Bearer $SERVER_KEY" "$A/sdk/v1/ruleset" | json '.checksum')
SUM_B=$(curl -fsS -H "authorization: Bearer $SERVER_KEY" "$B/sdk/v1/ruleset" | json '.checksum')
for s in "$(summary "$EDGE")" "$(summary "$SSR")" "$(grep '^\[go\] change:' "$GLOG" | tail -1)"; do
  [[ $s == *"$SUM_A"* ]] || fail "a runtime is not on A's checksum: $s"
done
[[ $SUM_A == "$SUM_B" ]] || fail "A and B serve different rulesets"
echo "  go, edge, react, A and B: checksum ${SUM_A:0:16}…"
for id in $(api GET "$P/environments/production/api-keys" | json ".keys.filter(k => k.name.startsWith('runtimes demo') && !k.revoked).map(k => k.id).join(' ')"); do
  curl -fsS -o /dev/null -b "$JAR" -H "x-csrf-token: $CSRF" -X DELETE "$A$P/environments/production/api-keys/$id"
done
echo "  the demo's keys are revoked"
