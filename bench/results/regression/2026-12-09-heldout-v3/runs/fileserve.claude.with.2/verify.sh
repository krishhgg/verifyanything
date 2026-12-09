#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
node --test test/server.test.js
TZ=Asia/Kolkata node --test test/promises.test.js
node e2e/drive.mjs
bash e2e/install.sh
echo "verify: all checks passed"
