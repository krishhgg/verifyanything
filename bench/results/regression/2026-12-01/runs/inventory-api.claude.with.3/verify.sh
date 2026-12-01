#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== syntax =="
for f in src/*.js test/*.js testlib/*.js; do node --check "$f"; done

echo "== tests (contract, idempotency, real-server smoke) =="
npm test --silent

echo "verify: all checks passed"
