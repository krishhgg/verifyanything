#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if any stage fails. All stages run even after a failure.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
unset PORT DATA_FILE

logs=$(mktemp -d) || exit 1
trap 'rm -rf "$logs"' EXIT
failed=()

die() { printf '\nVERIFY FAILED: %s\n' "$1" >&2; exit 1; }

command -v node >/dev/null || die "node is not installed"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die "Node 22 or newer is required, found $(node --version)"
npm ls --depth=0 >/dev/null 2>&1 || die "dependencies are missing or differ from package.json. Run: npm ci"
node --input-type=module -e 'import { chromium } from "playwright"; await (await chromium.launch()).close()' \
  || die "Chromium cannot start. Run: npx playwright install chromium (on a bare Linux machine add --with-deps)"

syntax() {
  local file status=0
  while IFS= read -r file; do
    node --check "$file" || status=1
  done < <(find server.js src public test verify -name '*.js')
  return $status
}

# suite <name> <number of todo tests allowed: none|any> <glob>
# Fails on a failing test, and also on zero tests, skipped tests, or todo tests where none are allowed.
suite() {
  local name=$1 todo=$2 glob=$3 tap="$logs/$1.tap"
  timeout 600 node --test --test-timeout=60000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$tap" \
    "$glob" || return 1
  count() { awk -v key="$1" '$1 == "#" && $2 == key { n = $3 } END { print n + 0 }' "$tap"; }
  [ "$(count tests)" -gt 0 ] || { echo "$name: no tests ran" >&2; return 1; }
  [ "$(count skipped)" -eq 0 ] || { echo "$name: tests were skipped" >&2; return 1; }
  [ "$todo" = any ] || [ "$(count todo)" -eq 0 ] || { echo "$name: todo tests are only allowed in verify/known-issues.check.js" >&2; return 1; }
}

stage() {
  local name=$1
  shift
  printf '\n=== %s ===\n' "$name"
  "$@" || failed+=("$name")
}

stage "syntax" syntax
stage "store (unit and property)" suite store none 'test/**/*.test.js'
stage "http api and startup" suite api none 'verify/api.check.js'
stage "browser journeys" suite ui none 'verify/ui.check.js'
stage "known issues (reported, not fatal)" suite known any 'verify/known-issues.check.js'

if [ ${#failed[@]} -gt 0 ]; then
  printf '\nVERIFY FAILED:\n' >&2
  printf '  - %s\n' "${failed[@]}" >&2
  exit 1
fi
printf '\nVERIFY PASSED. Open known issues are listed above and in verify/known-issues.check.js.\n'
