#!/usr/bin/env bash
# Runs every check for five-row. Exits non-zero if any check fails.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "Node 20 or later is required" >&2; exit 1; }

echo "== syntax"
for f in server.js src/*.js test/*.js; do node --check "$f"; done

echo "== tests (rules, API, restarts, turn clock)"
node --test --test-timeout=60000

echo "verify: all checks passed"
