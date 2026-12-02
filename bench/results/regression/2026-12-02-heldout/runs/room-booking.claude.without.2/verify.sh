#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 22 ]; then
  echo "verify: Node 22 or later is needed (the browser tests use the built-in WebSocket). Found $(node -v)." >&2
  exit 1
fi

echo "== syntax"
for f in server.js src/*.js support/*.js test/*.js public/app.js; do
  node --check "$f"
done

echo "== tests (API, persistence, calendar export, time zones, browser)"
node --test

echo "verify: all checks passed"
