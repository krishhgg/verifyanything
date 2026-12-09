#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
# Needs Node 20+ and Chrome or Chromium (set CHROME=/path/to/chrome if it is not found on its own).
set -euo pipefail
cd "$(dirname "$0")"

node -e 'if (+process.versions.node.split(".")[0] < 20) { console.error("Node 20 or newer is required"); process.exit(1); }'
for f in server.js src/*.js public/app.js test/*.js test/helpers/*.js; do node --check "$f"; done
node --test --test-timeout=120000 test/*.test.js
echo "verify: all checks passed"
