#!/bin/sh
set -eu

cd "$(dirname "$0")"
npm ci --include=dev
npm exec -- playwright install chromium --only-shell
npm test
npm run test:browser
