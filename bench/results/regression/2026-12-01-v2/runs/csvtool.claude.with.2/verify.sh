#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"
node --test test/cli.test.js
node --test test/e2e.test.js
