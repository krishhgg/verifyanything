#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
npm test || status=1
node verification/worker-flow.mjs || status=1
node verification/lease-schedules.mjs || status=1
exit "$status"
