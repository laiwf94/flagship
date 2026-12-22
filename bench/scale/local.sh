#!/usr/bin/env bash
# Runs the scale benchmark on one Linux host without building images:
# Postgres in Docker, and the built server, RELAYS relays and GENERATORS
# generators as local processes, then the driver. Use it where the Docker
# build can't run or to profile; bench/scale/run.sh is the containerised run.
# Build first: pnpm build. Settings come from the environment:
#   STREAMS (10000)  CHANGES (20)  RELAYS (2)  GENERATORS (2)
#   OUT (scale.json, written to bench/results)  LABEL
#   TARGETS (the relays; http://127.0.0.1:8080 for no relays)
#   PROF=1 writes CPU profiles of the server and relays to $LOGS/prof.
#   LOGS (a new temporary directory): process logs.
# Relay N listens on 127.0.1.N:8090 so each has its own address and every
# generator gets a full ephemeral port range per relay. Each process holds
# its streams within the shell's open-file limit (ulimit -n): spread 50,000
# streams over at least 4 relays and 4 generators where that limit is 20,000.
# Example: STREAMS=50000 RELAYS=4 GENERATORS=4 OUT=scale-50k.json bench/scale/local.sh
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
STREAMS=${STREAMS:-10000} CHANGES=${CHANGES:-20} RELAYS=${RELAYS:-2} GENERATORS=${GENERATORS:-2}
LOGS=${LOGS:-$(mktemp -d)}
mkdir -p "$LOGS"
pg=flagship-scale-pg
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill -INT "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  docker rm -f "$pg" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for() {
  for _ in $(seq 1 240); do
    curl -sf "$1" >/dev/null && return 0
    sleep 0.5
  done
  echo "scale: $1 did not answer; logs in $LOGS" >&2
  return 1
}

# Passwords and tokens below are for this benchmark only.
export FLAGSHIP_ADMIN_EMAIL=scale@example.com
export FLAGSHIP_ADMIN_PASSWORD=scale-benchmark-password
export FLAGSHIP_METRICS_TOKEN=scale-benchmark-metrics-token

docker rm -f "$pg" >/dev/null 2>&1 || true
docker run -d --name "$pg" -p 127.0.0.1:55432:5432 --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=flagship -e POSTGRES_PASSWORD=flagship -e POSTGRES_DB=flagship \
  postgres:17-alpine >/dev/null
until docker exec "$pg" pg_isready -U flagship -h 127.0.0.1 >/dev/null 2>&1; do sleep 0.5; done

prof=()
[[ ${PROF:-} == 1 ]] && prof=(--cpu-prof "--cpu-prof-dir=$LOGS/prof")

(
  cd "$root/apps/server"
  FLAGSHIP_DATABASE_URL=postgres://flagship:flagship@127.0.0.1:55432/flagship \
    FLAGSHIP_HOST=127.0.0.1 FLAGSHIP_PORT=8080 FLAGSHIP_LOG_LEVEL=warn \
    FLAGSHIP_MAX_STREAMS=1000000 FLAGSHIP_MAX_STREAMS_PER_KEY=1000000 NODE_ENV=production \
    exec node --experimental-async-context-frame "${prof[@]}" dist/main.js
) >"$LOGS/server.log" 2>&1 &
pids+=($!)
wait_for http://127.0.0.1:8080/readyz

relays=()
for i in $(seq 1 "$RELAYS"); do
  (
    cd "$root/apps/relay"
    FLAGSHIP_UPSTREAM_URL=http://127.0.0.1:8080 FLAGSHIP_HOST="127.0.1.$i" FLAGSHIP_PORT=8090 \
      FLAGSHIP_LOG_LEVEL=warn FLAGSHIP_MAX_STREAMS=1000000 FLAGSHIP_MAX_STREAMS_PER_KEY=1000000 \
      NODE_ENV=production exec node "${prof[@]}" dist/main.js
  ) >"$LOGS/relay$i.log" 2>&1 &
  pids+=($!)
  relays+=("http://127.0.1.$i:8090")
done
generators=()
for i in $(seq 1 "$GENERATORS"); do
  node "$root/bench/scale/client.mjs" generator --host 127.0.0.1 --port $((9100 + i)) \
    >"$LOGS/generator$i.log" 2>&1 &
  pids+=($!)
  generators+=("http://127.0.0.1:$((9100 + i))")
done
for r in "${relays[@]}"; do wait_for "$r/readyz"; done
for g in "${generators[@]}"; do wait_for "$g/healthz"; done

GIT_COMMIT=${GIT_COMMIT:-$(git -C "$root" rev-parse HEAD 2>/dev/null || true)} \
  node "$root/bench/scale/client.mjs" drive --server=http://127.0.0.1:8080 \
  "--targets=${TARGETS:-$(IFS=,; echo "${relays[*]}")}" \
  "--generators=$(IFS=,; echo "${generators[*]}")" \
  "--streams=$STREAMS" "--changes=$CHANGES" "--label=${LABEL:-}" \
  "--out=$root/bench/results/${OUT:-scale.json}"
