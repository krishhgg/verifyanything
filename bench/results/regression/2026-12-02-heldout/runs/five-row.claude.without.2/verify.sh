#!/usr/bin/env bash
# Runs every check for five-row. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'const [maj] = process.versions.node.split(".").map(Number); if (maj < 20) { console.error("Node 20 or later is required, found " + process.version); process.exit(1); }'

echo "== syntax"
for f in server.js src/*.js test/*.js; do node --check "$f"; done

echo "== tests"
node --test --test-timeout=60000

echo "verify: all checks passed"
