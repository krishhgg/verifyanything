#!/usr/bin/env bash
# Runs every check for chat-sse and exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

echo "== syntax"
for f in server.js src/*.js public/app.js test/*.js; do node --check "$f"; done

echo "== dependencies"
if [ ! -d node_modules/playwright-core ]; then npm ci --no-audit --no-fund; fi

echo "== browser"
if ! node -e 'const {chromium}=require("playwright-core");const fs=require("fs");process.exit(fs.existsSync(chromium.executablePath())?0:1)'; then
  echo "Chromium for playwright-core is missing. Run: npx playwright-core install chromium" >&2
  exit 1
fi

echo "== tests (API, history file, stream, and the page in Chromium)"
node --test --test-timeout=60000 --test-concurrency=1 test/*.test.js

echo "verify: all checks passed"
