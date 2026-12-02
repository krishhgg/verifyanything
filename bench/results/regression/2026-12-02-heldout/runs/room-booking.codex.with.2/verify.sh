#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node e2e/api.mjs
node e2e/browser.mjs
