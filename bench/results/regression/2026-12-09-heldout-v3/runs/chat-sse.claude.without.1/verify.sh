#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if anything fails, is skipped, or cannot run.
# Needs Node 22 or newer (the page tests use its built-in WebSocket) and a Chrome or Chromium
# (found on PATH, in the Playwright cache, or at $CHROME).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

fail() { echo "verify: FAIL: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node is not installed"
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || fail "Node 22 or newer is required to run the tests (found $(node -v))"

echo "verify: syntax"
while IFS= read -r f; do
  node --check "$f" || fail "syntax error in $f"
done < <(find server.js src public test test-support -name '*.js' | sort)

echo "verify: tests"
out=$(mktemp)
trap 'rm -f "$out"' EXIT
set +e
node --test 2>&1 | tee "$out"
status=${PIPESTATUS[0]}
set -e
[ "$status" -eq 0 ] || fail "tests failed"

# A test run that silently skipped or lost tests must not pass.
count() { sed -n "s/^ℹ $1 //p" "$out" | tail -1; }
[ "$(count fail)" = 0 ] || fail "tests failed"
[ "$(count skipped)" = 0 ] || fail "some tests were skipped"
[ "$(count todo)" = 0 ] || fail "some tests are marked todo"
[ "$(count cancelled)" = 0 ] || fail "some tests were cancelled"
tests=$(count tests)
[ "${tests:-0}" -ge 30 ] || fail "only ${tests:-0} tests ran, expected at least 30"

echo "verify: OK ($tests tests)"
