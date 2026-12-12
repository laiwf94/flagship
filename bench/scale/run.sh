#!/usr/bin/env bash
# Runs the scale benchmark in Docker and tears the stack down afterwards,
# exiting with the driver's status. Settings come from the environment:
#   STREAMS (10000)  CHANGES (20)  RELAYS (2)  GENERATORS (2)
#   TARGETS (dns:relay:8090; http://server:8080 for no relays)
#   OUT (scale.json, written to bench/results)  LABEL
#   NOFILE (1048576): open files per container, at most the Docker host's hard limit
#   NO_BUILD=1 uses the flagship:local and flagship-relay:local images as they are.
# Example: STREAMS=50000 RELAYS=4 GENERATORS=4 OUT=scale-50k.json bench/scale/run.sh
set -euo pipefail
cd "$(dirname "$0")"
export GIT_COMMIT=${GIT_COMMIT:-$(git rev-parse HEAD 2>/dev/null || true)}
build=(--build)
[[ ${NO_BUILD:-} == 1 ]] && build=()
status=0
docker compose up "${build[@]}" --abort-on-container-exit --exit-code-from driver || status=$?
docker compose down -v --remove-orphans
exit "$status"
