#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
npm test
node --test --test-timeout=60000 test/promises.test.js
node e2e/drive.mjs
node e2e/cli-errors.mjs
e2e/install.sh
echo "verify: all checks passed"
