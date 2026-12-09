#!/bin/sh
set -eu
cd "$(dirname "$0")"

npm ci --include=dev
status=0
npm test || status=1
if ./node_modules/.bin/playwright install chromium; then
  npm run test:browser || status=1
else
  status=1
fi
exit "$status"
