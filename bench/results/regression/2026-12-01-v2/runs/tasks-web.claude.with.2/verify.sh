#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failing step.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d node_modules/playwright ]; then
  echo "== installing dependencies"
  npm ci
fi

echo "== syntax check"
for f in server.js src/*.js public/app.js; do node --check "$f"; done

echo "== unit tests"
node --test test/store.test.js

echo "== end-to-end tests (real server, real browser)"
node --test "test/e2e/*.test.js"

echo "verify: all checks passed"
