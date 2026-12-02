#!/usr/bin/env bash
# Runs every check for filesync. Exits non-zero if any check fails.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "verify: Node 20 or later is required" >&2; exit 1; }

echo "== syntax check"
for f in bin/*.js src/*.js test/*.js; do node --check "$f"; done

echo "== tests (CLI behavior, locking, packaging)"
node --test --test-reporter=spec test/*.test.js

echo "verify: all checks passed"
