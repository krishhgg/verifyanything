#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if any of them fails, is skipped, or runs no tests.
set -uo pipefail
cd "$(dirname "$0")"

# A filter inherited from the shell would silently run only some tests.
unset NODE_OPTIONS

for tool in node npm; do
  command -v "$tool" >/dev/null || { echo "verify: $tool is not installed" >&2; exit 1; }
done

want=$(node -p 'require("./package.json").devDependencies.playwright')
have=$(node -p 'try { require("./node_modules/playwright/package.json").version } catch { "" }')
if [ "$want" != "$have" ]; then
  npm ci --no-audit --no-fund || { echo "verify: npm ci failed" >&2; exit 1; }
fi
# Does nothing when the browser is already there.
npx --no-install playwright install chromium || { echo "verify: could not install Chromium" >&2; exit 1; }

rm -rf .verify/screens .verify/logs
mkdir -p .verify/logs
log=$(mktemp)
trap 'rm -f "$log"' EXIT
failed=()

# run <name> <minimum number of tests> <test files...>
run() {
  local name=$1 min=$2
  shift 2
  echo
  echo "== $name"
  timeout -k 10 600 node --test --test-force-exit --test-reporter=spec "$@" 2>&1 | tee "$log"
  local status=${PIPESTATUS[0]}
  cp "$log" ".verify/logs/${name// /-}.log"
  local count
  count=$(sed -n 's/^ℹ tests \([0-9]*\)$/\1/p' "$log" | tail -1)
  if [ "$status" -ne 0 ]; then
    failed+=("$name: exit $status")
  elif [ "${count:-0}" -lt "$min" ]; then
    failed+=("$name: ran ${count:-0} tests, expected at least $min")
  elif ! grep -qx 'ℹ skipped 0' "$log" || ! grep -qx 'ℹ todo 0' "$log"; then
    failed+=("$name: some tests are skipped or marked todo")
  fi
}

# Raise a minimum when you add tests. Lower one only when you remove tests on purpose.
run "unit"          3
run "money"         3  verify/money.check.js
run "api"          11  verify/api.check.js
run "browser"      17  verify/e2e.check.js
run "known defects" 3  verify/known-defects.check.js

echo
if [ ${#failed[@]} -ne 0 ]; then
  echo "VERIFY FAILED"
  printf '  - %s\n' "${failed[@]}"
  echo "Logs: .verify/logs/   Screenshots of the browser journeys: .verify/screens/"
  exit 1
fi
echo "VERIFY PASSED, but KNOWN DEFECTS remain: the shop is wrong in the cases listed in verify/KNOWN-DEFECTS.md"
