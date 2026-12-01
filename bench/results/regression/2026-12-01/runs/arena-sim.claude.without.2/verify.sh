#!/usr/bin/env bash
# Runs every check in the repo. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

fail() { echo "verify: FAIL: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"

# A deleted or renamed check must not pass silently. Add new required files here.
required=(
  test/sim.test.js
  test/rules.test.js
  test/model.test.js
  test/determinism.test.js
  test/replay.test.js
  test/cli.test.js
  test/golden/replays.json
)
for f in "${required[@]}"; do
  [[ -s $f ]] || fail "missing or empty: $f"
done

summary=$(mktemp)
trap 'rm -f "$summary"' EXIT

node --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$summary" \
  test/*.test.js || fail "tests failed (see above)"

# node exits 0 when tests are skipped or marked todo, so check the counts.
for line in "# fail 0" "# cancelled 0" "# skipped 0" "# todo 0"; do
  grep -qx "$line" "$summary" || fail "expected '$line' in the test summary. Skipped and todo tests are not allowed."
done

echo "verify: OK"
