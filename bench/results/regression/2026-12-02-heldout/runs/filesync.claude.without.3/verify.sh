#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
  || { echo "verify: Node 20 or later is required" >&2; exit 1; }

for f in bin/filesync.js src/*.js test/*.js; do
  node --check "$f"
done

npm test --silent
echo "verify: all checks passed"
