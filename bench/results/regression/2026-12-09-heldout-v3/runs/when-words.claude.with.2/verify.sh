#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
npm test
bash e2e/install.sh
echo "verify: all checks passed"
