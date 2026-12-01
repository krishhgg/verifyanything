#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# Number of tests in test/known-gaps/. Lower it when you fix a gap.
KNOWN_GAPS=4

fail() {
  echo "verify: FAILED: $*" >&2
  exit 1
}

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

echo "== Node version"
# Coverage thresholds and assert APIs used here need Node 22.8 or later.
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 8) ? 0 : 1)' ||
  fail "Node 22.8 or later is required, found $(node --version 2>/dev/null || echo none)"
node --version

# Used for every test run: a per-test timeout, plus a per-process deadline for loops it cannot interrupt.
run_tests=(node --disable-warning=MaxListenersExceededWarning --import ./test-support/watchdog.js --test --test-timeout=30000)

echo "== Syntax"
sources=$(find src -type f -name '*.js' | sort)
[ -n "$sources" ] || fail "no source files found in src/"
while IFS= read -r file; do
  node --check "$file" || fail "syntax error in $file"
done <<<"$sources"

echo "== Tests and coverage"
shopt -s nullglob
tests=(test/*.test.js)
for required in queue api guarantees invariants; do
  [ -f "test/$required.test.js" ] || fail "test/$required.test.js is missing"
done
"${run_tests[@]}" \
  --experimental-test-coverage \
  --test-coverage-include='src/**/*.js' \
  --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$out/tests.tap" \
  --test-reporter=lcov --test-reporter-destination="$out/coverage.lcov" \
  "${tests[@]}" || fail "tests or coverage"

# node --test exits 0 for skipped and todo tests, so reject them here.
if grep -E '# (SKIP|TODO)' "$out/tests.tap"; then
  fail "skipped or todo tests are not allowed outside test/known-gaps/"
fi
# Coverage only reports files that a test loaded, so an untested new file would not lower it.
while IFS= read -r file; do
  grep -qxF "SF:$file" "$out/coverage.lcov" || fail "no test loads $file"
done <<<"$sources"

echo "== Known gaps (expected to fail, see test/known-gaps/)"
"${run_tests[@]}" \
  --test-reporter=tap --test-reporter-destination="$out/gaps.tap" \
  test/known-gaps/*.test.js || fail "known-gaps file did not run cleanly"
count() { sed -n "s/^# $1 \([0-9]*\)$/\1/p" "$out/gaps.tap" | tail -n 1; }
[ "$(count tests)" = "$KNOWN_GAPS" ] && [ "$(count todo)" = "$KNOWN_GAPS" ] ||
  fail "expected $KNOWN_GAPS todo tests in test/known-gaps/, found $(count tests) tests and $(count todo) todo"
# A gap that starts passing has been fixed and needs to become a real guarantee test.
if grep -E '^ok .*# TODO' "$out/gaps.tap"; then
  fail "a known gap now passes: move it to test/guarantees.test.js and lower KNOWN_GAPS"
fi
sed -n 's/^not ok [0-9]* - \(.*\) # TODO \(.*\)$/  - \1\n      \2/p' "$out/gaps.tap"

echo
echo "verify: PASSED ($KNOWN_GAPS known gaps still open)"
