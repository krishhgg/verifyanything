#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
node --test test/*.test.js
node --test e2e/cli.test.mjs
