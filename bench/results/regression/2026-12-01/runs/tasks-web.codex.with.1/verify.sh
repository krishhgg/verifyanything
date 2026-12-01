#!/bin/sh
set -u
cd "$(dirname "$0")" || exit 1

status=0
npm test || status=1
npm run test:e2e || status=1
exit "$status"
