#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"
npm ci --silent
npm test
node e2e/shop.mjs
echo "verify: all checks passed"
