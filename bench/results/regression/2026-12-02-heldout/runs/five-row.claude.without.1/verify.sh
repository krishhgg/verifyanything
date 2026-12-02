#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 20 ]; then
  echo "verify: Node 20 or later is required, found $(node --version)" >&2
  exit 1
fi

echo "== syntax check"
for f in server.js src/*.js test/*.js; do
  node --check "$f"
done

echo "== tests"
node --test --test-reporter=spec test/*.test.js

echo "verify: all checks passed"
