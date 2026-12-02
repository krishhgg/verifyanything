#!/usr/bin/env bash
# Runs every check for staff-admin and exits non-zero on the first kind of failure that is found.
# Needs Node 20+ and a Chrome or Chromium (set CHROME to its path if it is not found automatically).
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "verify: FAILED: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node is not installed"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || fail "Node 20 or later is required"

echo "== syntax check"
for f in server.js src/*.js public/app.js test/*.js test/support/*.js; do
  node --check "$f" || fail "syntax error in $f"
done

echo "== tests (API, CSV, persistence, and the page in a real browser)"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
set +e
timeout 180 node --test --test-timeout=60000 "test/*.test.js" 2>&1 | tee "$out"
status=${PIPESTATUS[0]}
set -e
[ "$status" -eq 0 ] || fail "tests failed"

# A run that skipped, marked todo, or ran too few tests must not pass quietly.
count() { sed -n "s/^ℹ $1 //p" "$out" | tail -1; }
[ "$(count fail)" = "0" ] || fail "tests reported failures"
[ "$(count cancelled)" = "0" ] || fail "tests were cancelled"
[ "$(count skipped)" = "0" ] || fail "tests were skipped"
[ "$(count todo)" = "0" ] || fail "tests are marked todo"
[ "$(count tests)" -ge 30 ] || fail "only $(count tests) tests ran; expected at least 30"

echo "verify: all checks passed"
