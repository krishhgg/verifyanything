#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

status=0
run_check() {
  if ! "$@"; then
    printf 'Verification failed: %s\n' "$*" >&2
    status=1
  fi
}

run_check npm test
run_check node --test verification/cli.mjs
run_check node --test verification/csv.mjs
exit "$status"
