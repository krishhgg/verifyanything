#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node --test verification/promises.mjs
node verification/duration-property.mjs
node verification/installed.mjs

# Keep the known rounding defect visible and reject any unrelated failure.
expected_failure() {
  local expected=$1 output
  shift
  if output=$("$@" 2>&1); then
    echo "The fractional duration check now passes. Remove its expected-failure wrapper." >&2
    return 1
  fi
  if ! grep -Fq -- "$expected" <<<"$output"; then
    printf '%s\n' "$output" >&2
    return 1
  fi
  echo "Known defect reproduced: $expected"
}

expected_failure 'fractional milliseconds must round to seconds only once' \
  node verification/repro-fractional-duration.mjs
