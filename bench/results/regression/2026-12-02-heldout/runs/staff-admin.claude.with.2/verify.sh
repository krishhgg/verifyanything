#!/usr/bin/env bash
# Runs every check. Exits non-zero when any fails.
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules/playwright ] || npm ci
npm test
node e2e/drive.mjs
