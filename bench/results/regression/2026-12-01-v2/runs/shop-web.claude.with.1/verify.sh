#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules/playwright-core ] || npm ci
node --test
node e2e/api.mjs
node e2e/browser.mjs
echo "verify: all checks passed"
