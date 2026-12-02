#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

status=0
npm test || status=$?
node verification/replay-cli.js || status=$?
exit "$status"
