#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"
node --version | grep -qE '^v(2[0-9]|[3-9][0-9])' || { echo "Node 20+ required" >&2; exit 1; }
npm test
node e2e/drive.mjs
# Known bug, kept as a repro check. Passes while the bug reproduces; fails if it is fixed (then fold it into the suite).
if node e2e/repro-ics-semicolon.mjs >/dev/null 2>&1; then
  echo "repro-ics-semicolon: bug looks fixed. Move e2e/repro-ics-semicolon.mjs into the gate as a normal check." >&2
  exit 1
fi
echo "verify: ok"
