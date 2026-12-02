#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
npm test || status=$?
node --test e2e/http.mjs || status=$?
exit "$status"
