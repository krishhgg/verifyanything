#!/bin/sh
set -eu

cd "$(dirname "$0")"
npm ci --no-audit --no-fund
failed=0
npm test || failed=1
if ./node_modules/.bin/playwright install chromium; then
    ./node_modules/.bin/playwright test || failed=1
else
    failed=1
fi
exit "$failed"
