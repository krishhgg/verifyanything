#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

die() { echo "verify: FAILED: $*" >&2; exit 1; }

command -v node >/dev/null || die "node is not installed"
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 8) ? 0 : 1)' \
  || die "node 22.8 or newer is required, found $(node --version)"

# Listed by name so that a deleted or renamed test file fails the run.
required=(test/queue.test.js test/guarantees.test.js test/api.test.js test/random.test.js test/known-defects.test.js)
for f in "${required[@]}"; do
  [[ -f $f ]] || die "missing $f"
done

echo "== syntax"
while IFS= read -r -d '' f; do
  node --check "$f" || die "syntax error in $f"
done < <(find src test -name '*.js' -print0)

echo "== tests and coverage"
report=$(mktemp)
trap 'rm -f "$report"' EXIT

# A drain loop that never ends starves node's own test timeout, so bound the whole process.
limit=()
if command -v timeout >/dev/null; then limit=(timeout --kill-after=5 120); fi

# A leftover SEED would shrink the random test to one sequence.
env -u SEED ${limit[@]+"${limit[@]}"} node --test \
  --test-timeout=60000 \
  --experimental-test-coverage \
  --test-coverage-include='src/**' \
  --test-coverage-lines=100 \
  --test-coverage-branches=100 \
  --test-coverage-functions=100 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$report" \
  'test/**/*.test.js' \
  || die "tests or coverage (exit $?; 124 means the 120 s limit was hit)"

# node exits 0 for skipped and todo tests, so check the totals.
for total in skipped todo cancelled; do
  grep -qx "# $total 0" "$report" || die "some tests are $total"
done

# Coverage only reports files that a test loaded.
for f in src/*.js; do
  grep -qE "(from|import\()[[:space:]]*[\"']\.\./$f[\"']" test/*.test.js || die "no test imports $f"
done

defects=$(grep -c '^knownDefect(' test/known-defects.test.js || true)
echo
echo "verify: PASSED ($defects known defects are still open, see test/known-defects.test.js)"
