#!/usr/bin/env bash
# One entry point: runs every check, exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
node --test --test-timeout=30000 "test/*.test.js"
node e2e/drive.mjs
