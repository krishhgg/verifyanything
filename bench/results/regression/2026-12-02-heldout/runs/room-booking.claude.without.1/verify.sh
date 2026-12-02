#!/usr/bin/env bash
# Runs every check for room-booking. Exits non-zero if any of them fails.
# Needs Node 20+ and a Chrome or Chromium (set CHROME_BIN if it is not found on its own).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 22 ]; then
  echo "verify: Node 22 or later is needed to run the tests (found $(node -v))" >&2
  exit 1
fi

echo "== syntax =="
for f in server.js src/*.js public/app.js test/*.js; do
  node --check "$f"
done

echo "== tests: rules, HTTP API, restarts, saving, browser =="
npm test --silent

echo "verify: all checks passed"
