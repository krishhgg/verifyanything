#!/usr/bin/env bash
# Runs every check. Exits non-zero when any fails.
set -euo pipefail
cd "$(dirname "$0")"

# The browser drive needs playwright-core (a dev dependency) and a Chromium that Playwright can find.
[ -d node_modules/playwright-core ] || npm ci --no-audit --no-fund

node --test test/api.test.js
node --test test/promises.test.js
node e2e/drive.mjs
echo "verify.sh: all checks passed"
