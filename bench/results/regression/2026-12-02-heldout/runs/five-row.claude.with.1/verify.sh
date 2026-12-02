#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
node --version >/dev/null
npm test
node e2e/drive.mjs
node e2e/promises.mjs
