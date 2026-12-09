#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== unit and promise tests"
npm test

echo "== installed package (pack, install, run the command, require, import)"
./e2e/install.sh
