#!/usr/bin/env sh
set -eu

cd "$(dirname "$0")"
npm ci --include=dev

status=0
npm test || status=$?
(
  ./node_modules/.bin/playwright install chromium &&
    ./node_modules/.bin/playwright test
) || status=$?
exit "$status"
