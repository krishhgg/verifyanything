#!/usr/bin/env bash
# Runs every check. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== syntax check =="
for f in src/*.js test/*.js; do node --check "$f"; done

echo "== tests =="
npm test --silent
echo "verify: OK"
