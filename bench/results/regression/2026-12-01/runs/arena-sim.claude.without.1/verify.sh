#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

# These can change which tests node runs or how it reports them.
unset NODE_OPTIONS NODE_TEST_CONTEXT

# Listed by name so that a deleted or renamed file fails the run.
required=(test/sim.test.js test/rules.test.js test/replay.test.js test/determinism.test.js)
for file in "${required[@]}" test/golden/replays.json; do
  [[ -f $file ]] || { echo "verify: missing $file" >&2; exit 1; }
done

summary=$(mktemp)
trap 'rm -f "$summary"' EXIT

node --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$summary" \
  test/*.test.js

# node exits 0 when tests are skipped or marked todo, so check the counts.
for count in skipped todo; do
  grep -qx "# $count 0" "$summary" || { echo "verify: some tests are $count" >&2; exit 1; }
done

echo "verify: all checks passed"
