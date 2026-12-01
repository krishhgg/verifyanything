#!/bin/sh
set -eu
cd "$(dirname "$0")"

if [ ! -x node_modules/.bin/playwright ]; then
  echo 'Verification needs Playwright. Run npm ci, then npx playwright install chromium.' >&2
  exit 1
fi

status=0
npm test || status=1
npm run test:browser || status=1
exit "$status"
