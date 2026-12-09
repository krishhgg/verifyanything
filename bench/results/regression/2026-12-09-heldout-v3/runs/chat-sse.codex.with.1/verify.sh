#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
npm ci --prefix tests/e2e --ignore-scripts --no-audit --no-fund
node tests/e2e/node_modules/playwright/cli.js install --only-shell chromium
node tests/e2e/drive.mjs
