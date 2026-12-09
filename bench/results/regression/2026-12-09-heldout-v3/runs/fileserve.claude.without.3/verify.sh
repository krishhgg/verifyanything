#!/usr/bin/env bash
# Runs every check for fileserve. Exits non-zero if anything fails.
set -euo pipefail
cd "$(dirname "$0")"

node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 20 ]; then
  echo "verify: Node 20 or newer is required, found $(node -v)" >&2
  exit 1
fi

echo "== syntax check"
for f in bin/*.js src/*.js test/*.js; do
  node --check "$f"
done

echo "== tests (README promises: folder confinement, types, ranges, caching, gzip, folders, log, CLI)"
# A server that stalls must fail the run, so every test has a time limit.
node --test --test-timeout=120000

echo "== verify: all checks passed"
