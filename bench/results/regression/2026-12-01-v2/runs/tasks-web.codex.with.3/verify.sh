#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
npm test || status=$?
npm run test:e2e || status=$?
exit "$status"
