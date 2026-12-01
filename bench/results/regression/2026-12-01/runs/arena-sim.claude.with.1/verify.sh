#!/usr/bin/env bash
# Runs all verification. Exits non-zero on any failure. See verify/README.md.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
unset NODE_OPTIONS NODE_TEST_CONTEXT VERIFY_CASES

# Raise this when you add tests. A run with fewer tests fails.
MIN_TESTS=45
LIMIT_SECONDS=600
REQUIRED=(test/sim.test.js test/rules.test.js test/model.test.js test/replay.test.js test/purity.test.js)

fail() {
  echo >&2
  echo "VERIFY FAILED: $*" >&2
  exit 1
}

command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"
major=$(node -p 'process.versions.node.split(".")[0]')
((major >= 22)) || fail "Node 22 or newer is required, found $(node --version)"

for file in "${REQUIRED[@]}"; do
  [[ -f $file ]] || fail "$file is missing"
done
files=()
while IFS= read -r file; do files+=("$file"); done < <(find test -name '*.test.js' | sort)

summary=$(mktemp)
trap 'rm -f "$summary"' EXIT

# A simulation stuck in a loop must fail the run too. macOS has no `timeout` by default.
guard=()
if command -v timeout >/dev/null; then guard=(timeout --kill-after=10 "$LIMIT_SECONDS"); fi

status=0
${guard[@]+"${guard[@]}"} node --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$summary" \
  "${files[@]}" || status=$?
((status != 124)) || fail "tests did not finish within ${LIMIT_SECONDS}s"
((status == 0)) || fail "tests failed (exit $status)"

# node --test exits 0 for skipped and todo tests, so count them here.
count() { awk -v key="$1" '$1 == "#" && $2 == key { n = $3 } END { print n }' "$summary"; }
total=$(count tests)
passed=$(count pass)
[[ -n $total && -n $passed ]] || fail "could not read the test summary"
for key in fail cancelled skipped todo; do
  [[ $(count "$key") == 0 ]] || fail "$(count "$key") tests are marked $key"
done
((total >= MIN_TESTS)) || fail "only $total tests ran, expected at least $MIN_TESTS"
((passed == total)) || fail "$passed of $total tests passed"

echo
echo "VERIFY PASSED: $passed tests"
