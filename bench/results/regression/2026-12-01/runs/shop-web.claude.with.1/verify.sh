#!/usr/bin/env bash
# Runs every check in this repo. Exits non-zero if any of them fails.
# Usage: ./verify.sh
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

# Settings from the caller's shell must not change what is tested.
unset GATEWAY_TIMEOUT_FIRST PORT NODE_OPTIONS NODE_TEST_CONTEXT

fail_setup() {
  echo "verify: setup failed: $1" >&2
  exit 1
}

command -v node >/dev/null || fail_setup "node is not installed"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || fail_setup "Node 22 or newer is required, found $(node --version)"

if ! npm ls --depth=0 >/dev/null 2>&1; then
  npm ci || fail_setup "npm ci"
fi
npx --no-install playwright install chromium || fail_setup "could not install Chromium (on a fresh Linux machine run: npx playwright install --with-deps chromium)"

failed=()
step() {
  local name=$1
  shift
  printf '\n=== %s\n' "$name"
  "$@" || failed+=("$name")
}

# Node's runner passes when it finds nothing, so the files are listed and each must exist.
unit_tests=(
  test/shop.test.js
  test/money.test.js
  test/api.test.js
  test/idempotency.property.test.js
)
node_suite() {
  local file log status
  for file in "${unit_tests[@]}"; do
    [[ -f $file ]] || { echo "missing test file: $file" >&2; return 1; }
  done
  for file in test/*.test.js; do
    [[ " ${unit_tests[*]} " == *" $file "* ]] || { echo "add $file to unit_tests in verify.sh" >&2; return 1; }
  done
  log=$(mktemp) || return 1
  node --test --test-reporter=spec "${unit_tests[@]}" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  if ! grep -q '^ℹ skipped 0$' "$log" || ! grep -q '^ℹ todo 0$' "$log"; then
    echo "skipped or todo tests are not allowed" >&2
    status=1
  fi
  rm -f "$log"
  return "$status"
}

step "money rules, HTTP API, payment orderings (node --test)" node_suite
step "the shop in a real browser (playwright)" npx --no-install playwright test
step "npm start, then one purchase (screenshots in test-results-drive/)" node .agents/skills/verify-shop-web/drive.mjs test-results-drive

echo
if [[ -f KNOWN-BUGS.md ]]; then
  echo "KNOWN BUGS, still present and NOT covered by a passing result (see KNOWN-BUGS.md):"
  grep '^## ' KNOWN-BUGS.md | sed 's/^## /  - /'
  echo
fi
if ((${#failed[@]})); then
  echo "VERIFY FAILED:"
  printf '  - %s\n' "${failed[@]}"
  exit 1
fi
echo "VERIFY PASSED"
