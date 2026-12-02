#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node --test verification/money.check.mjs
./node_modules/.bin/playwright test
