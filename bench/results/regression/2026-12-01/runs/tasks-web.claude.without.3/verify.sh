#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

[ -d node_modules/playwright-core ] || npm ci

# Fails (does not skip) if Chromium is missing, so the UI tests cannot be silently dropped.
node -e '
import("playwright-core").then(async ({ chromium }) => {
  const b = await chromium.launch().catch((e) => { console.error("Chromium unavailable: run `npx playwright-core install chromium`\n" + e.message); process.exit(1); });
  await b.close();
});'

for f in server.js src/*.js public/app.js; do node --check "$f"; done

# Store, API (real server, restart persistence, path traversal) and browser UI tests.
node --test "test/*.test.js"

echo "verify: all checks passed"
