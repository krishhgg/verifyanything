#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node --test verification/promises.js
node verification/installed-package.cjs

# A known defect must fail with its recorded assertion until the fix lands.
repro() {
  local expected=$1 output status
  shift
  if output=$("$@" 2>&1); then
    printf '%s\n' "Reproduction now passes. Update the registered check and run it directly." >&2
    return 1
  else
    status=$?
  fi
  if [[ $status != 1 || $output != *"AssertionError [ERR_ASSERTION]: $expected"* ]]; then
    printf '%s\n' "$output" >&2
    return 1
  fi
  printf 'Known defect reproduced: %s\n' "$expected"
}
repro 'Fractional milliseconds round once at seconds' node verification/repro/fractional-duration.cjs
