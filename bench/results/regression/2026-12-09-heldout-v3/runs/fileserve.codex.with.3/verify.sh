#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
npm test || status=1
node --test verification/ranges.cjs || status=1
node verification/cli.mjs || status=1
exit "$status"
