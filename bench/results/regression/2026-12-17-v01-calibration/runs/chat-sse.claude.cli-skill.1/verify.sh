#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
node --test --test-timeout=30000
node e2e/smoke.mjs
