#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

[ -d node_modules/playwright-core ] || npm ci
for f in server.js src/*.js public/*.js test/*.js test-support/*.js; do node --check "$f"; done
npm test
echo "verify: all checks passed"
