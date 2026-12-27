#!/usr/bin/env bash
# The audit chain against the Docker stack: an export that verifies against the
# signing key's public half, held here as an auditor would hold it, and the same
# export failing verification once one entry is edited, once an entry is cut
# out, and once an entry is edited and rehashed so its own links look right.
#
# docker-compose.yml gives both instances a demo FLAGSHIP_AUDIT_SIGNING_KEY,
# whose public half is PUBLIC_KEY below, so each signs the chain's head once a
# UTC day. demo.sh runs this last; on its own, start the stack first:
#   docker compose --profile multi up -d --build --wait
#   bash examples/audit.sh
# Needs Docker, Node 22 and pnpm, with @flagship/cli built.
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROFILES=${COMPOSE_PROFILES:-multi}

A=${FLAGSHIP_URL:-http://localhost:8080}
EMAIL=admin@example.com
PASSWORD=${FLAGSHIP_ADMIN_PASSWORD:-demo-password-change-me}
P=/api/projects/default
# The public half of the demo signing key in docker-compose.yml.
PUBLIC_KEY=0KBXnV+dJxZaG61Xh8Ki4LOGJJz5Q7JWn+bPNcEpQw0=
KEY_ID=d7cd52cb71a1f1a2
WORK=$(mktemp -d)
JAR=$WORK/cookies
TOKEN_ID=
cleanup() {
  if [[ -n $TOKEN_ID ]]; then
    curl -fsS -o /dev/null -b "$JAR" -H "x-csrf-token: $CSRF" -X DELETE "$A/api/tokens/$TOKEN_ID" || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() {
  echo "FAILED: $*"
  exit 1
}
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s)$1))"; }
flagship() { FLAGSHIP_SERVER=$A FLAGSHIP_TOKEN=$TOKEN node packages/cli/dist/bin.js "$@"; }

CSRF=$(curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" "$A/api/session" | json '.csrfToken')
api() {
  curl -fsS -b "$JAR" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" -X "$1" "$A$2" ${3:+-d "$3"}
}

step "Audit chain: an admin token that can only read the audit log"
created=$(api POST /api/tokens '{"name":"audit export demo","scopes":["audit:read"],"expiresInDays":1}')
TOKEN=$(json '.secret' <<<"$created")
TOKEN_ID=$(json '.id' <<<"$created")
echo "token ${TOKEN:0:10}… (audit:read)"

# Today's checkpoint is signed by the first housekeeping turn that finds the
# chain non-empty. A fresh stack can start before anything is linked, and then
# waits an hour; a restart runs the turn again at once.
checkpoints() { api GET /api/audit/checkpoints | json '.checkpoints.length'; }
for _ in $(seq 1 20); do
  (($(checkpoints) > 0)) && break
  sleep 0.5
done
if (($(checkpoints) == 0)); then
  echo "no checkpoint yet today; restarting A so its housekeeping signs the head now"
  docker compose restart flagship >/dev/null
  docker compose up -d --wait flagship >/dev/null
  CSRF=$(curl -fsS -c "$JAR" -H 'content-type: application/json' \
    -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" "$A/api/session" | json '.csrfToken')
  for _ in $(seq 1 60); do
    (($(checkpoints) > 0)) && break
    sleep 0.5
  done
  (($(checkpoints) > 0)) || fail "A did not sign a checkpoint after a restart"
fi
[[ $(api GET /api/audit/checkpoints | json '.key.keyId') == "$KEY_ID" ]] ||
  fail "the server signs with another key than the demo's"

# A change after the checkpoint, so the export has entries on both sides of it.
api POST "$P/flags" "{\"key\":\"audit-demo-$RANDOM$RANDOM\",\"name\":\"Audit demo\",\"type\":\"boolean\"}" >/dev/null

step "Export the chain and verify it against the public key"
echo "$PUBLIC_KEY" >"$WORK/audit.pub"
flagship audit export --out "$WORK/audit.jsonl"
flagship audit verify "$WORK/audit.jsonl" --public-key "$WORK/audit.pub" | tee "$WORK/verify.txt"
grep -qE '^Intact: .*[1-9][0-9]* signed checkpoints verified\.$' "$WORK/verify.txt" ||
  fail "the export did not verify with a signed checkpoint"

# verify_broken NAME EXPECTED: verify the tampered copy NAME, which must fail
# with exit status 1 and a message matching EXPECTED.
verify_broken() {
  local code=0
  flagship audit verify "$WORK/$1" --public-key "$WORK/audit.pub" >"$WORK/out.txt" 2>&1 || code=$?
  sed 's/^/  | /' "$WORK/out.txt"
  ((code == 1)) || fail "$1 verified (exit $code)"
  grep -qE -- "$2" "$WORK/out.txt" || fail "$1 failed for another reason than: $2"
}

# tamper SCRIPT OUT: runs SCRIPT over the export's lines as `lines` (parsed),
# with `entries` the indexes of the entry lines, and writes the result to OUT.
tamper() {
  node -e "
    const fs = require('node:fs');
    const lines = fs.readFileSync(process.argv[1], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const entries = lines.flatMap((l, i) => (l.type === 'entry' ? [i] : []));
    $1
    fs.writeFileSync(process.argv[2], lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  " "$WORK/audit.jsonl" "$WORK/$2"
}

step "Tamper: one entry's reason is rewritten"
tamper "
  const e = lines[entries[Math.floor(entries.length / 2)]];
  e.reason = 'nothing to see here';
  console.log('rewrote the reason of entry ' + e.seq + ' (' + e.action + ')');
" edited.jsonl
verify_broken edited.jsonl '^Broken at line [0-9]+ \(audit entry [^)]+\): entry [0-9]+ does not match its hash: it was changed\.$'

step "Tamper: one entry is cut out"
tamper "
  const [cut] = lines.splice(entries[Math.floor(entries.length / 3)], 1);
  console.log('removed entry ' + cut.seq + ' (' + cut.action + ')');
" removed.jsonl
verify_broken removed.jsonl '^Broken at line [0-9]+'

step "Tamper: the first entry is edited and its whole chain rehashed"
# Rehashing from the start keeps every link consistent; only the signed
# checkpoint, which the forger can't re-sign, still names the old hash.
node --input-type=module -e "
  import fs from 'node:fs';
  import { auditEntryHash } from './packages/core/dist/index.js';
  const lines = fs.readFileSync(process.argv[1], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entries = lines.filter((l) => l.type === 'entry');
  entries[0].actor = 'Somebody Else';
  let prev = entries[0].prev;
  for (const e of entries) {
    e.prev = prev;
    e.hash = auditEntryHash(prev, e);
    prev = e.hash;
  }
  lines[0].head = { seq: entries.at(-1).seq, hash: prev };
  fs.writeFileSync(process.argv[2], lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  console.log('rewrote the actor of entry ' + entries[0].seq + ' and rehashed ' + entries.length + ' entries');
" "$WORK/audit.jsonl" "$WORK/rehashed.jsonl"
verify_broken rehashed.jsonl "checkpoint of .* does not match the entry's hash"

echo "every tampered copy failed verification and named where; the original verified"
