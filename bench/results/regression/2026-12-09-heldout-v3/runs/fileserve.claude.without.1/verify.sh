#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "verify: Node 20 or newer required" >&2; exit 1; }

echo "== syntax"
for f in bin/*.js src/*.js test/*.js; do node --check "$f"; done

echo "== tests (README promises: security, types, ranges, caching, gzip, folders, log, CLI)"
npm test --silent

echo "verify: all checks passed"
