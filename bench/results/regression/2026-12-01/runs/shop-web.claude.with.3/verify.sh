#!/usr/bin/env bash
# Runs every check for the behaviour the README promises. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null || { echo "verify: node is required" >&2; exit 1; }

if [ ! -d node_modules/playwright-core ]; then
  npm ci
fi

# The browser tests need Chromium. Set CHROMIUM_PATH to use a specific binary.
if [ -z "${CHROMIUM_PATH:-}" ]; then
  if ! node -e 'import("playwright-core").then(async m=>{const p=m.chromium.executablePath();process.exit(require("fs").existsSync(p)?0:1)})' 2>/dev/null; then
    echo "verify: Chromium not found. Run 'npx playwright-core install chromium' or set CHROMIUM_PATH." >&2
    exit 1
  fi
fi

node --test
echo "verify: all checks passed"
