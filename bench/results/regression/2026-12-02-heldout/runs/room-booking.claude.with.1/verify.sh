#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails. Needs Node 20+, `npm ci`, and a Chromium (see e2e/ui.mjs).
set -euo pipefail
cd "$(dirname "$0")"

echo "== unit tests"
npm test

echo "== e2e/api.mjs: the real server over HTTP"
node e2e/api.mjs

echo "== e2e/ui.mjs: the real page in Chromium"
node e2e/ui.mjs

# Known bug, kept out of the gate's failures: a ";" in a booking title is not escaped in the .ics file.
# This passes while the bug shows up with this exact message. Any other failure fails the gate.
echo "== repro: ics semicolon (known bug)"
set +e
out=$(node e2e/repro-ics-semicolon.mjs 2>&1)
rc=$?
set -e
if [ "$rc" -eq 0 ]; then
  echo "The ics semicolon bug looks fixed. Move e2e/repro-ics-semicolon.mjs into the main checks and delete this block." >&2
  exit 1
elif ! grep -q "semicolon not escaped" <<<"$out"; then
  echo "$out" >&2
  echo "repro check failed for a reason other than the known bug" >&2
  exit 1
fi
echo "bug still reproduces (known): semicolon not escaped"

echo "verify.sh: all checks passed"
