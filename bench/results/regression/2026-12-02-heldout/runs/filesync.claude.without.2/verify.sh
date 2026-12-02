#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 20 ]; then
  echo "verify: Node 20 or later is required, found $(node -v)" >&2
  exit 1
fi

echo "== syntax =="
for f in bin/*.js src/*.js test/*.js; do
  node --check "$f"
done

echo "== tests =="
npm test --silent

echo "verify: all checks passed"
