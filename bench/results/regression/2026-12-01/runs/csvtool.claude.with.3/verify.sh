#!/usr/bin/env bash
# Runs every check for csvtool. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"
node --version >/dev/null
node --test
