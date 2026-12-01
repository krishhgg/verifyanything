#!/usr/bin/env bash
# Runs every check in this repo. Exits non-zero if any of them fails or does not run.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
unset NODE_OPTIONS VERIFY_SEED VERIFY_CASES

fail() { echo "VERIFY FAILED: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail "node 20 or newer is required, found $(node --version)"

# A deleted test file must not turn into a pass.
for name in sim rules rules-property contract replay determinism; do
  [[ -f "test/$name.test.js" ]] || fail "test/$name.test.js is missing"
done
# Raise this when you add tests. It catches tests that silently stop running.
MIN_TESTS=46

summary="$(mktemp)"
trap 'rm -f "$summary"' EXIT

echo "== tests"
node --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$summary" \
  test/*.test.js || fail "tests"

count() { awk -v key="$1" '$1 == "#" && $2 == key { n = $3 } END { print n + 0 }' "$summary"; }
for key in fail cancelled skipped todo; do
  [[ "$(count "$key")" == 0 ]] || fail "$(count "$key") tests reported as $key"
done
(( $(count pass) >= MIN_TESTS )) || fail "only $(count pass) tests passed, expected at least $MIN_TESTS"

echo "== replay baseline, node"
node verification/baseline.js || fail "replay baseline on node"

echo "== replay baseline, second JavaScript engine (bun)"
if command -v bun >/dev/null; then
  bun verification/baseline.js || fail "replay baseline on bun"
elif [[ -n "${CI:-}" || -n "${VERIFY_REQUIRE_BUN:-}" ]]; then
  fail "bun is required here and is not installed"
else
  echo "NOT VERIFIED: bun is not installed, so replays were checked on one engine only"
fi

echo "VERIFY PASSED"
