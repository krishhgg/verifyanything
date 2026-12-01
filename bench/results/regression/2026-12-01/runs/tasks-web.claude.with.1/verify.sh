#!/usr/bin/env bash
# Runs every check in this repo. Exits non-zero if any of them fails.
set -uo pipefail
cd "$(dirname "$0")" || exit 1

die() { echo "VERIFY FAILED: $*" >&2; exit 1; }

# Install from the lockfile when dependencies are missing or the lockfile is newer.
if [ ! -x node_modules/.bin/playwright ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci || die "npm ci"
fi
# Does nothing when the matching browser is already installed.
node_modules/.bin/playwright install chromium || die "could not install Chromium"

failed=()
step() {
  local name=$1
  shift
  printf '\n== %s\n' "$name"
  "$@" || failed+=("$name")
}

step "store, API and data file tests" npm test
step "browser tests" node_modules/.bin/playwright test

if [ ${#failed[@]} -gt 0 ]; then
  printf '\nVERIFY FAILED: %s\n' "${failed[*]/%/;}" >&2
  exit 1
fi
printf '\nVERIFY PASSED. Tests named "KNOWN BUG" pass because those bugs are still present.\n'
