#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
node --version
npm test
node e2e/api.mjs
echo "verify: all checks passed"
