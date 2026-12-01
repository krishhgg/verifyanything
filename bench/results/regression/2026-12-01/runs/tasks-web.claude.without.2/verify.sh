#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# Tests that are expected to fail because of a defect that has not been fixed yet.
# Lower this when you fix one and remove its `todo`.
KNOWN_DEFECTS=2

step() { printf '\n== %s\n' "$1"; }
fail() { printf '\nverify: FAILED: %s\n' "$1" >&2; exit 1; }
trap 'fail "a step above exited with an error"' ERR

step "dependencies"
want=$(node -p 'require("./package.json").devDependencies.playwright')
have=$(node -p 'require("./node_modules/playwright/package.json").version' 2>/dev/null || true)
if [[ "$want" != "$have" ]]; then npm ci --no-audit --no-fund; fi
node -e 'const fs = require("fs"); process.exit(fs.existsSync(require("playwright").chromium.executablePath()) ? 0 : 1)' ||
  fail "the test browser is missing. Run: npx playwright install chromium"
echo "ok"

step "syntax"
for file in server.js src/*.js public/*.js test/*.js verify/*.js; do node --check "$file"; done
echo "ok"

step "tests (store, API and server, browser)"
for file in test/store.test.js verify/api.test.js verify/ui.test.js; do
  [[ -f "$file" ]] || fail "$file is missing"
done
report=$(mktemp)
trap 'rm -f "$report"' EXIT
node --test --test-timeout=60000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$report" \
  test/*.test.js verify/*.test.js

count() { awk -v key="$1" '$1 == "#" && $2 == key { print $3 }' "$report"; }
[[ "$(count skipped)" == 0 ]] || fail "$(count skipped) test(s) skipped. Every test must run."
if grep -Eq '^ *ok .* # TODO' "$report"; then
  fail "a todo test now passes. Remove its todo and lower KNOWN_DEFECTS, so it can't break again unnoticed."
fi
[[ "$(count todo)" == "$KNOWN_DEFECTS" ]] || fail "expected $KNOWN_DEFECTS todo test(s), found $(count todo)"

printf '\nverify: PASSED (%s tests passed, %s known defects still open)\n' "$(count pass)" "$KNOWN_DEFECTS"
