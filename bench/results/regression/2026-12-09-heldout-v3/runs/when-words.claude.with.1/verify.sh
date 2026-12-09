#!/usr/bin/env bash
# Runs every check. Exits non-zero when any fails. Needs only node 18+ and npm.
set -euo pipefail
cd "$(dirname "$0")"
npm test
node --test test/promises.test.js
node e2e/install.mjs
