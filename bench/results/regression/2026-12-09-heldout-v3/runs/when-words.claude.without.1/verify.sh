#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

echo "== syntax =="
for f in lib/index.js bin/when-words.js; do node --check "$f"; done
node --check lib/index.mjs

echo "== tests (library, CLI, packed install) =="
node --test

if command -v tsc >/dev/null 2>&1; then
  echo "== types =="
  tsc --noEmit --strict index.d.ts
else
  echo "== types: tsc not installed, skipped =="
fi

echo "verify: ok"
