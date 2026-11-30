#!/usr/bin/env bash
# What this repository's CI runs, in one place so it can be tried locally:
#
#   ci.sh install        build the flagship CLI from source at FLAGSHIP_REF (in CI)
#   ci.sh pull-request   accessors up to date, the plan for review, code references
#   ci.sh main           the same, then apply exactly the plan it printed
#   ci.sh drift          fail (status 3) when the server no longer matches flags.yaml
#
# Needs FLAGSHIP_SERVER and FLAGSHIP_TOKEN, except for the accessor check: a
# token for this project with flags:read, projects:read, change-requests:read
# and code-references:write to plan, plus flags:write and change-requests:write
# to apply. FLAGSHIP_CLI says how to run the CLI (default: flagship).
set -euo pipefail
cd "$(dirname "$0")"
read -ra flagship <<<"${FLAGSHIP_CLI:-flagship}"
mode=${1:-}
# Commands that don't read flags.yaml (scan) take the project from it too.
FLAGSHIP_PROJECT=${FLAGSHIP_PROJECT:-$(sed -n 's/^project: *//p' flags.yaml)}
export FLAGSHIP_PROJECT

# The step summary of a GitHub Actions job, or nowhere outside one.
summary() { if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then cat >>"$GITHUB_STEP_SUMMARY"; else cat >/dev/null; fi; }

accessors() {
  echo "== typed accessors"
  # Needs no credentials: the accessors come from the file, not the server.
  "${flagship[@]}" codegen --file flags.yaml --out src/flags.ts --check
}

plan() {
  echo "== plan"
  local text
  text=$("${flagship[@]}" plan flags.yaml --prune --out plan.json)
  echo "$text"
  printf '### flagship plan\n\n```\n%s\n```\n' "$text" | summary
}

references() {
  echo "== code references"
  # Code reads flags through src/flags.ts, so that is where each key appears;
  # the compiler finds the calls to an accessor.
  "${flagship[@]}" scan
}

install() {
  # Until the CLI is published as a package, build it from the flagship repository.
  local dir=${RUNNER_TEMP:-/tmp}/flagship-cli
  rm -rf "$dir"
  git clone --quiet --depth 1 --branch "${FLAGSHIP_REF:-main}" https://github.com/laiwf94/flagship "$dir"
  (cd "$dir" && corepack enable && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --filter '@flagship/cli...' &&
    pnpm --filter '@flagship/cli...' build) >/dev/null
  echo "FLAGSHIP_CLI=node $dir/packages/cli/dist/bin.js" | if [[ -n ${GITHUB_ENV:-} ]]; then cat >>"$GITHUB_ENV"; else cat; fi
}

case $mode in
  install)
    install
    ;;
  pull-request)
    accessors
    plan
    references
    ;;
  main)
    accessors
    plan
    echo "== apply"
    "${flagship[@]}" apply --plan plan.json
    references
    ;;
  drift)
    echo "== drift check"
    status=0
    "${flagship[@]}" plan flags.yaml --prune --check || status=$?
    if ((status == 3)); then
      echo "The server does not match flags.yaml: apply the file, or pull the change into it."
    fi
    exit "$status"
    ;;
  *)
    echo "usage: ci.sh install|pull-request|main|drift" >&2
    exit 2
    ;;
esac
