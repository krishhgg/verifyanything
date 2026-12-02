#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules/playwright-core ] || npm ci --silent
npm test
node e2e/drive.mjs
