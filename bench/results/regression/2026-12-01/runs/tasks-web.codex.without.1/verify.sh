#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm ci --include=dev
npm test
./node_modules/.bin/playwright install chromium
./node_modules/.bin/playwright test
