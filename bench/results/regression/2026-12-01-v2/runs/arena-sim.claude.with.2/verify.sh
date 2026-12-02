#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"
node --test test/rules.test.js test/sim.test.js
node --test test/replay.test.js
npm test
