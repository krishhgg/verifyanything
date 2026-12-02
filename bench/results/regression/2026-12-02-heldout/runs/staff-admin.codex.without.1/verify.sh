#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm ci --include=dev --prefer-offline
./node_modules/.bin/playwright install chromium
status=0
npm test || status=$?
node --test verification/api.mjs verification/browser.mjs || status=$?
exit "$status"
