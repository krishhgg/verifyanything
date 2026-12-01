#!/usr/bin/env bash
# Runs all verification and exits non-zero on any failure.
#   ./verify.sh                 every stage
#   ./verify.sh model workers   only the named stages
set -uo pipefail
cd "$(dirname "$0")" || exit 1
unset NODE_OPTIONS NODE_TEST_CONTEXT

# name | test file | minimum passing tests | exact number of todo tests
# The counts make a deleted, skipped or silenced test fail the run. Raise them when you add tests.
STAGES=(
  "unit|test/queue.test.js|3|0"
  "guarantees|test/guarantees.test.js|17|0"
  "model|test/model.test.js|2|0"
  "workers|test/workers.test.js|4|0"
  "defects|test/known-defects.test.js|0|6"
)

command -v node >/dev/null || { echo "verify: node is not installed" >&2; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
(( major >= 22 )) || { echo "verify: Node 22 or newer is required, found $(node --version)" >&2; exit 1; }

# A hung run must fail too. A loop of promises can starve node's own test timeout, so use the system's.
limit=()
if command -v timeout >/dev/null; then limit=(timeout 120)
elif command -v gtimeout >/dev/null; then limit=(gtimeout 120)
else echo "verify: no timeout command found, a hung test will not be stopped" >&2
fi

known=" unit guarantees model workers defects extra "
for want in "$@"; do
  [[ $known == *" $want "* ]] || { echo "verify: unknown stage '$want'. Stages:$known" >&2; exit 2; }
done
selected() { local name=$1; shift; (( $# == 0 )) || [[ " $* " == *" $name "* ]]; }

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
failed=()

# run_stage name min_pass todo file...
run_stage() {
  local name=$1 min=$2 todo=$3; shift 3
  local tap="$tmp/$name.tap" problems=()
  echo; echo "== $name"
  ${limit[@]+"${limit[@]}"} node --test --test-timeout=60000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$tap" "$@"
  local status=$?
  (( status == 0 )) || problems+=("node --test exited with $status")
  count() { awk -v key="$1" '$1 == "#" && $2 == key { n = $3 } END { print n + 0 }' "$tap" 2>/dev/null || echo 0; }
  (( $(count pass) >= min )) || problems+=("expected at least $min passing tests, got $(count pass)")
  (( $(count todo) == todo )) || problems+=("expected $todo todo tests, got $(count todo)")
  (( $(count skipped) == 0 )) || problems+=("$(count skipped) tests were skipped")
  if [[ $name == defects ]] && grep -qE '^ *ok [0-9]+ .*# TODO' "$tap"; then
    grep -E '^ *ok [0-9]+ .*# TODO' "$tap"
    problems+=("a known defect now passes: move its test to test/guarantees.test.js and update the counts")
  fi
  if (( ${#problems[@]} )); then
    local problem
    for problem in "${problems[@]}"; do echo "verify: $name FAILED: $problem"; done
    failed+=("$name")
  fi
}

listed=" "
for stage in "${STAGES[@]}"; do
  IFS='|' read -r name file min todo <<<"$stage"
  listed+="$file "
  selected "$name" "$@" || continue
  if [[ -f $file ]]; then run_stage "$name" "$min" "$todo" "$file"
  else echo; echo "verify: $name FAILED: $file is missing"; failed+=("$name")
  fi
done

# Test files added later run here, so none is silently left out.
if selected extra "$@" && [[ -d test ]]; then
  extra=()
  while IFS= read -r file; do
    [[ $listed == *" $file "* ]] || extra+=("$file")
  done < <(find test -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \) | sort)
  (( ${#extra[@]} == 0 )) || run_stage extra 0 0 "${extra[@]}"
fi

echo
if (( ${#failed[@]} )); then
  echo "verify: FAILED (${failed[*]})"
  exit 1
fi
if selected defects "$@"; then
  echo "verify: passed. The todo tests above are known defects that still reproduce (test/known-defects.test.js)."
else
  echo "verify: passed"
fi
