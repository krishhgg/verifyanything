#!/bin/sh
set -eu
cd "$(dirname "$0")"

npm ci --include=dev --no-audit --no-fund

status=0
npm test || status=1
if ./node_modules/.bin/playwright install --only-shell chromium; then
  ./node_modules/.bin/playwright test || status=1
else
  status=1
fi
exit "$status"
