#!/usr/bin/env bash
# Runs every check for staff-admin. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 22 ]; then
  echo "verify: Node 22 or later is needed (the browser tests use the built-in WebSocket); found $(node -v)" >&2
  exit 1
fi

echo "== syntax =="
for f in server.js src/*.js public/*.js test/*.js tools/*.js; do
  node --check "$f"
done

echo "== tests: API, CSV, saving to disk, and the page in a real browser =="
# The browser tests need Chrome or Chromium. They fail, not skip, when none is found; set CHROME to its path.
node --test --test-reporter=spec

echo "verify: all checks passed"
