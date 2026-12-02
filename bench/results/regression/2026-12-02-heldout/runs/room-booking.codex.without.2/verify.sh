#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

npm ci --include=dev
./node_modules/.bin/playwright install chromium
npm test
