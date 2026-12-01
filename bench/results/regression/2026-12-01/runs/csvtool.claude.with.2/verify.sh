#!/usr/bin/env bash
# Runs every check. Exits non-zero if any check fails, is skipped, or goes missing.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

# Fewer passing tests than this means tests were lost. Raise it when you add tests.
MIN_TESTS=60
DEFECTS=5

command -v node >/dev/null || { echo "verify: node is not installed" >&2; exit 1; }
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
failed=0
fail() { echo "verify: FAIL: $*" >&2; failed=1; }
# Reads one counter from the summary at the end of a TAP report.
count() { awk -v key="$2" '$1 == "#" && $2 == key { n = $3 } END { print n + 0 }' "$1"; }
tests() {
  node --test --test-timeout=120000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$1" "${@:2}"
}

echo "== tests: examples, CLI contract, properties, reference vectors"
suite=(test/cli.test.js test/verify/contract.test.js test/verify/properties.test.js test/verify/reference.test.js)
for f in "${suite[@]}"; do [ -f "$f" ] || fail "missing test file $f"; done
# Also pick up test files added later.
shopt -s nullglob
for f in test/*.test.js test/verify/*.test.js; do
  [[ " ${suite[*]} " == *" $f "* || $f == test/verify/known-defects.test.js ]] || suite+=("$f")
done
tests "$tmp/suite.tap" "${suite[@]}" || fail "a test failed"
passed=$(count "$tmp/suite.tap" pass)
for key in skipped todo cancelled; do
  n=$(count "$tmp/suite.tap" "$key")
  [ "$n" -eq 0 ] || fail "$n test(s) $key; every test must run and count"
done
[ "$passed" -ge "$MIN_TESTS" ] || fail "only $passed tests passed, expected at least $MIN_TESTS"

echo
echo "== known defects: each is expected to fail until someone fixes it"
tests "$tmp/defects.tap" test/verify/known-defects.test.js >"$tmp/defects.log" 2>&1 || fail "known-defects run broke: $(tail -n 20 "$tmp/defects.log")"
grep -E '^not ok .*# TODO' "$tmp/defects.tap" | sed -E 's/^not ok [0-9]+ - /  still broken: /; s/ # TODO.*//'
fixed=$(grep -E '^ok .*# TODO' "$tmp/defects.tap")
[ -z "$fixed" ] || fail "a known defect now passes. Move its test to contract.test.js, drop 'todo', and lower DEFECTS:
$fixed"
total=$(count "$tmp/defects.tap" tests)
[ "$total" -eq "$DEFECTS" ] && [ "$(count "$tmp/defects.tap" todo)" -eq "$DEFECTS" ] ||
  fail "expected $DEFECTS known-defect tests, all marked todo; found $total"

echo
if [ "$failed" -eq 0 ]; then echo "verify: PASS ($passed tests, $DEFECTS known defects still open)"; else echo "verify: FAILED" >&2; fi
exit "$failed"
