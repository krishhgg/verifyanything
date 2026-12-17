#!/usr/bin/env bash
# Runs every check. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
node --test            # unit/API tests + README promise tests (test/promises.test.js)
node e2e/drive.js      # real `node server.js` on default port 4180: serve, live stream, restart persistence
echo "verify: all checks passed"
