#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

status=0
npm test || status=$?
npm run test:e2e || status=$?
exit "$status"
