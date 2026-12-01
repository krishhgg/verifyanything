#!/usr/bin/env bash
# Runs all verification. Exits non-zero on any failure.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

fail() { printf 'verify: FAILED: %s\n' "$*" >&2; exit 1; }
trap 'status=$?; rm -rf -- "${tmp:-}"; [[ $status == 0 ]] || echo "verify: FAILED (exit $status)" >&2' EXIT

command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"
tmp=$(mktemp -d)
export TMPDIR="$tmp"

shopt -s nullglob globstar

echo "== syntax"
for file in bin/**/*.js src/**/*.js test/**/*.js; do
  node --check "$file"
done

echo "== tests"
# Listed by name so that deleting or renaming one of these files is noticed.
for file in test/{cli,contract,out,install}.test.js; do
  [[ -f $file ]] || fail "$file is missing"
done
tests=()
for file in test/**/*.test.js; do
  [[ $file == test/known-bugs.test.js ]] || tests+=("$file")
done
node --test --test-timeout=120000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$tmp/report.tap" \
  "${tests[@]}"
# A skipped or todo test checks nothing, so neither is allowed outside known-bugs.test.js.
grep -qx '# skipped 0' "$tmp/report.tap" || fail "some tests were skipped"
grep -qx '# todo 0' "$tmp/report.tap" || fail "some tests are marked todo"

if [[ -f test/known-bugs.test.js ]]; then
  echo "== known bugs (reported, do not fail the run)"
  report="$tmp/known-bugs.tap"
  node --test --test-timeout=120000 --test-reporter=tap test/known-bugs.test.js >"$report" ||
    { cat "$report"; fail "test/known-bugs.test.js did not run cleanly"; }
  sed -nE \
    -e 's/^not ok [0-9]+ - (.*) # TODO.*/still broken: \1/p' \
    -e 's/^ok [0-9]+ - (.*) # TODO.*/NOW PASSES, move it to contract.test.js: \1/p' \
    "$report"
fi

echo "verify: OK"
