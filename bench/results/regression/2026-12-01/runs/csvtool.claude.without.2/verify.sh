#!/usr/bin/env bash
# Runs all verification for this repository. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

fail() { echo "verify: FAILED: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || fail "Node 22 or newer is required, found $(node --version)"

# `node --test` succeeds when it finds nothing to run, so check the files are there.
for file in test/{cli,contract,out,install}.test.js test/known-defects.todo.js; do
  [ -s "$file" ] || fail "$file is missing or empty"
done

report=$(mktemp)
trap 'rm -f "$report"' EXIT

echo "== tests (node $(node --version))"
node --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$report" \
  'test/**/*.test.js' || fail "tests failed"

# A skipped or todo test would let a broken behaviour pass unnoticed.
for counter in skipped todo; do
  grep -qx "# $counter 0" "$report" || fail "some tests are marked $counter"
done

echo
echo "== known defects (reported, not counted as failures)"
node --test test/known-defects.todo.js || fail "test/known-defects.todo.js could not run"

echo
echo "verify: OK"
