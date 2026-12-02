#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
npm test
node e2e/drive.mjs
# Known bug: GET // crashes the server. Exits 0 while it reproduces, and says so once fixed.
va run --check repro-double-slash-crash
