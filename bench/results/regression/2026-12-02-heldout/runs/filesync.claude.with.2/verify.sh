#!/usr/bin/env bash
# Runs every check. Exits non-zero when any fails.
set -euo pipefail
cd "$(dirname "$0")"
npm test
node --test e2e/cli.e2e.mjs
