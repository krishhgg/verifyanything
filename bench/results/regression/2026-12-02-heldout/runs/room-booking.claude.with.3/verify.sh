#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

echo "== unit tests"
npm test

echo "== api e2e (real server, real HTTP)"
node e2e/api.mjs

echo "== browser e2e (real page in headless Chromium)"
node e2e/browser.mjs

# Known bug: .ics files do not escape semicolons in titles (see .verify/PROMISES.md).
# This check passes while the bug is present and fails when the bug is fixed or breaks differently.
echo "== known bug: ics semicolon escape"
if out=$(node e2e/repro-ics-semicolon.mjs 2>&1); then
  echo "The ics semicolon bug looks fixed. Move e2e/repro-ics-semicolon.mjs into the main checks and remove this block." >&2
  exit 1
elif grep -q "semicolon not escaped" <<<"$out"; then
  echo "bug still reproduces (expected)"
else
  echo "$out" >&2
  echo "The ics repro failed for a different reason than the known bug." >&2
  exit 1
fi

echo "verify: all checks passed"
