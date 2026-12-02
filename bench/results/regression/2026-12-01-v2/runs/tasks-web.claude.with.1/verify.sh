#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules/playwright ] || npm ci
npm test
node e2e/drive.mjs
