#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

# The number of tests that must pass. Raise it when you add tests.
# It makes a deleted or unmatched test file fail the run.
MIN_TESTS=36

fail() {
  echo "VERIFY FAILED: $*" >&2
  exit 1
}

# Promise.withResolvers, used by the tests, needs Node 22.
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
  fail "Node 22 or newer is required, found $(node --version)"

echo "== syntax"
while IFS= read -r -d '' file; do
  node --check "$file" || fail "syntax error in $file"
done < <(find src test test-support -name '*.js' -print0)

echo "== tests"
report=$(mktemp)
trap 'rm -f "$report"' EXIT
node --test --test-timeout=30000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$report" \
  test/*.test.js || fail "tests failed"

count() { awk -v key="$1" '$1 == "#" && $2 == key { print $3 }' "$report"; }

for key in fail cancelled skipped todo; do
  [ "$(count "$key")" = 0 ] || fail "expected 0 $key tests, found '$(count "$key")'"
done
passed=$(count pass)
[ "${passed:-0}" -ge "$MIN_TESTS" ] || fail "only ${passed:-0} tests passed, expected at least $MIN_TESTS"

known=$(grep -c '^ok .*KNOWN BUG' "$report" || true)
echo
echo "VERIFY PASSED: $passed tests"
if [ "$known" -gt 0 ]; then
  echo "WARNING: $known of them confirm known bugs that are still present (test/known-bugs.test.js)."
fi
