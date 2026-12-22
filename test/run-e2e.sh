#!/usr/bin/env bash
# End-to-end test in one go (also what CI runs):
#   openGym's API at OPENGYM_REF on :3999 + the mock Hevy API on :4999 + a fresh paired profile,
#   then test/two-way.test.mjs. Needs node 22+, npm, git, curl, openssl.
#
#   test/run-e2e.sh                 # OPENGYM_REF defaults to the Dockerfile's
#   OPENGYM_REF=v1.4.7 test/run-e2e.sh
set -euo pipefail
cd "$(dirname "$0")/.."
REF=${OPENGYM_REF:-$(sed -n 's/^ARG OPENGYM_REF=//p' Dockerfile)}
WORK=${E2E_WORK:-$(mktemp -d)}
mkdir -p "$WORK"
OG="$WORK/og-$REF"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

wait_for() { for _ in $(seq 1 50); do curl -s -o /dev/null "$1" && return 0; sleep 0.2; done; echo "timed out waiting for $1" >&2; exit 1; }

echo "== openGym $REF"
if [ ! -d "$OG" ]; then git clone -q --depth 1 --branch "$REF" https://github.com/DuarteSantos8/openGym.git "$OG"; fi
(cd "$OG/api" && npm ci --no-audit --no-fund --omit=optional --silent)

echo "== bundle openGym's Hevy importer"
[ -x "$WORK/node_modules/.bin/esbuild" ] || npm install --prefix "$WORK" --no-audit --no-fund --silent esbuild@0.24.2
"$WORK/node_modules/.bin/esbuild" entry.js --bundle --platform=node --format=esm \
  --alias:og="$OG/frontend/src/lib" --outfile=dist/hevy-lib.mjs --log-level=warning

echo "== start servers"
rm -rf "$WORK/ogdata" && mkdir -p "$WORK/ogdata"
(cd "$OG/api" && PORT=3999 DATA_DIR="$WORK/ogdata" PASSWORD_LOGIN=1 exec node server.js) > "$WORK/opengym.log" 2>&1 & PIDS+=($!)
node test/mock-hevy.mjs 4999 > "$WORK/mock.log" 2>&1 & PIDS+=($!)
wait_for http://localhost:3999/api/me
wait_for http://localhost:4999/v1/routines

echo "== fresh openGym profile, paired"
PW="e2e-$(openssl rand -hex 12)"
H=(-H 'origin: http://localhost:3999' -H 'sec-fetch-site: same-origin' -H 'content-type: application/json')
rm -f /tmp/cj
curl -sf -c /tmp/cj "${H[@]}" -X POST http://localhost:3999/api/register/password -d "{\"name\":\"e2e\",\"password\":\"$PW\"}" > /dev/null
H+=(-b /tmp/cj)
curl -sf "${H[@]}" -X PUT http://localhost:3999/api/data \
  -d '{"state":{"workouts":[],"routines":[],"customEx":[],"unit":"kg"},"baseRev":0,"stamped":true}' > /dev/null
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[process.argv[1]]??""))' "$1"; }
CODE=$(curl -sf "${H[@]}" -X POST http://localhost:3999/api/pair/create -d "{\"current\":\"$PW\"}" | json code)
TOKEN=$(curl -sf -H 'content-type: application/json' -X POST http://localhost:3999/api/pair/redeem -d "{\"code\":\"$CODE\"}" | json token)
[ -n "$TOKEN" ] || { echo "pairing failed" >&2; exit 1; }
rm -rf /tmp/h2odata && mkdir -p /tmp/h2odata
echo "{\"token\":\"$TOKEN\"}" > /tmp/h2odata/state.json

echo "== title dates"
node --test test/title-date.test.mjs test/config.test.mjs

echo "== two-way test"
HEVY_API_URL=http://localhost:4999 node test/two-way.test.mjs

echo "== web site"
E2E_PW="$PW" HEVY_API_URL=http://localhost:4999 node test/web.test.mjs

echo "== static demo export"
node --test test/pages.test.mjs

echo "== read-only check against the mock"
HEVY_API_URL=http://localhost:4999 HEVY_API_KEY=test-key DATA_DIR="$WORK/checkdata" node src/main.mjs check
