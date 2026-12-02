#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 22 ]; then
  echo "verify: Node 22 or later is needed for the browser tests (found $(node -v))." >&2
  exit 1
fi

echo "== syntax check"
for f in server.js src/*.js public/app.js test/*.js; do
  node --check "$f"
done

echo "== unit, API and browser tests"
# Fails if no Chrome or Chromium is found. Set CHROME_BIN to point at one.
node --test --test-timeout=120000 --test-concurrency=1 "test/*.test.js"

echo "verify: all checks passed"
