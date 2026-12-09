#!/bin/sh
set -eu
cd "$(dirname "$0")"

npm ci --include=dev --no-audit --no-fund
./node_modules/.bin/playwright install chromium

status=0
npm test || status=1
node --test checks/browser.js || status=1
exit "$status"
