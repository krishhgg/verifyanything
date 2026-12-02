#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
npm test || status=1
npm run test:e2e || status=1
exit "$status"
