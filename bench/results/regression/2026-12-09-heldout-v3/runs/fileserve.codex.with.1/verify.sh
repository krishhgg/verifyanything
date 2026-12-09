#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm test
node --test verification/reference.cjs
npm ci --prefix verification/browser --ignore-scripts --no-audit --no-fund
node verification/browser/node_modules/playwright/cli.js install --only-shell chromium
node verification/browser/installed.mjs
