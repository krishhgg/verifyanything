#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

[ -d node_modules/playwright ] || npm ci
npx playwright install chromium >/dev/null   # no-op when the browser is already cached

node --test                # store unit tests and API/static tests against a real server
node e2e/browser.mjs       # real Chromium drive of every README promise, at 1280 and 375 px wide
echo "verify: all checks passed"
