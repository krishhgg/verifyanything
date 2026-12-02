#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
npm test || status=1
node e2e/api.mjs || status=1
node e2e/browser.mjs || status=1
exit "$status"
