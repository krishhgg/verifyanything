#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node verification/http.mjs

npm ci --prefix verification --ignore-scripts --prefer-offline --no-audit --no-fund
node verification/node_modules/playwright/cli.js install chromium
node verification/cli.mjs
