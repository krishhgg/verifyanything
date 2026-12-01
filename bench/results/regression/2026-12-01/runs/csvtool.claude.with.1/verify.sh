#!/usr/bin/env bash
# Runs every check in this repo. Exits non-zero if any check fails or did not run.
set -euo pipefail
cd "$(dirname "$0")"

# Tests marked todo in test/known-bugs.test.js. Any other todo, or any skip, fails the run.
KNOWN_BUGS=6

# Removing or renaming one of these must fail the run, not shrink it.
REQUIRED=(
  test/cli.test.js
  test/contract.test.js
  test/out.test.js
  test/install.test.js
  test/rfc4180.test.js
  test/property.test.js
  test/known-bugs.test.js
)

fail() { echo "verify: FAIL: $*" >&2; exit 1; }

for tool in node npm python3 bash; do
  command -v "$tool" >/dev/null || fail "$tool is required"
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || fail "Node 22 or newer is required"
for file in "${REQUIRED[@]}"; do
  [ -f "$file" ] || fail "$file is missing"
done

# Install from the lockfile unless the installed fast-check already matches it.
if ! node -e 'const v = (f) => require(f); process.exit(v("./node_modules/fast-check/package.json").version === v("./package-lock.json").packages["node_modules/fast-check"].version ? 0 : 1)' 2>/dev/null; then
  npm ci --ignore-scripts --no-audit --no-fund || fail "npm ci failed"
fi

tap="$(mktemp)"
trap 'rm -f "$tap"' EXIT

status=0
node --test --test-timeout=180000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$tap" \
  'test/**/*.test.js' || status=$?
[ "$status" -eq 0 ] || fail "tests failed (node --test exit $status)"

# The totals are the unindented "# name N" lines at the end of the TAP report.
count() { awk -v key="$1" '$0 ~ "^# " key " [0-9]+$" { n = $3 } END { print n }' "$tap"; }
[ "$(count skipped)" = 0 ] || fail "$(count skipped) test(s) skipped"
[ "$(count cancelled)" = 0 ] || fail "$(count cancelled) test(s) cancelled"
[ "$(count todo)" = "$KNOWN_BUGS" ] || fail "expected $KNOWN_BUGS todo tests (known bugs), found $(count todo)"
if grep -Eq '^ *ok [0-9]+ .*# TODO' "$tap"; then
  grep -E '^ *ok [0-9]+ .*# TODO' "$tap" >&2
  fail "a known bug now passes. Remove its todo, move the test, and lower KNOWN_BUGS"
fi

echo
echo "verify: PASS ($(count pass) passed). $KNOWN_BUGS known bugs are still open, see test/known-bugs.test.js."
