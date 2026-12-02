#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"

npm ci --include=dev --no-audit --no-fund
./node_modules/.bin/playwright install --only-shell chromium
npm test
