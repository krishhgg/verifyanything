#!/bin/sh
set -eu

cd "$(dirname "$0")"
npm ci --include=dev
./node_modules/.bin/playwright install --only-shell chromium
npm test
