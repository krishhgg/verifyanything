#!/usr/bin/env bash
# Runs every check for chat-sse. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null || { echo "verify: node is required (>=20)" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { echo "verify: node >=20 required" >&2; exit 1; }

echo "== syntax =="
for f in server.js src/*.js public/app.js test/*.js; do node --check "$f"; done

echo "== tests (API, stream, persistence, page behaviour) =="
node --test --test-timeout=60000 test/*.test.js

echo "verify: OK"
