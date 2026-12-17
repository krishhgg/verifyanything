#!/usr/bin/env bash
# Runs every check. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
for f in server.js src/*.js public/app.js; do node --check "$f"; done
node --test "test/*.test.js"
echo "verify: all checks passed"
