#!/usr/bin/env bash
# Runs every check for jobrunner. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

for f in src/*.js test/*.js; do node --check "$f"; done
npm test
