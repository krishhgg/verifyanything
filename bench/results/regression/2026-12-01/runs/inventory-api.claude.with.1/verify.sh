#!/usr/bin/env bash
# Runs all verification for this repo. Exits non-zero on any failure.
# No dependencies to install: Node 20+ and npm only.
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "VERIFY FAILED: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail "Node 20 or newer is required, found $(node --version)"

# Narrowing the random tests is for debugging one failure, not for a verdict.
unset VERIFY_SEEDS

echo "== syntax"
while IFS= read -r file; do
  node --check "$file" || fail "syntax error in $file"
done < <(find src test -name '*.js' | sort)

echo "== tests"
# A missing file must fail the run, so the required files are listed by name.
required=(
  test/api.test.js
  test/contract.test.js
  test/concurrency.test.js
  test/model.test.js
  test/startup.test.js
  test/known-defects.test.js
)
for file in "${required[@]}"; do
  [[ -f $file ]] || fail "$file is missing"
done
mapfile -t files < <(find test -name '*.test.js' | sort)

tap=$(mktemp)
trap 'rm -f "$tap"' EXIT
status=0
node --test --test-timeout=180000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$tap" \
  "${files[@]}" || status=$?
(( status == 0 )) || fail "tests failed (exit $status)"

# node --test exits 0 when tests are skipped or marked todo. Here that is a failure.
for kind in skipped todo cancelled; do
  grep -qx "# $kind 0" "$tap" || fail "some tests were $kind: $(grep -x "# $kind .*" "$tap" || echo 'no summary found')"
done
# A file whose tests were all removed still "passes", so each required file must still hold tests.
for file in "${required[@]}"; do
  grep -qE '^[[:space:]]*test\(' "$file" || fail "$file defines no tests"
done

echo
if grep -q 'STILL BROKEN:' "$tap"; then
  echo "KNOWN DEFECTS still in the product (not regressions; see test/known-defects.test.js):"
  grep -o 'STILL BROKEN: .*' "$tap" | sed 's/\\#/#/g; s/^STILL BROKEN: /  - /'
  echo "Run VERIFY_STRICT=1 ./verify.sh to fail on them."
  echo
fi
echo "VERIFY PASSED"
