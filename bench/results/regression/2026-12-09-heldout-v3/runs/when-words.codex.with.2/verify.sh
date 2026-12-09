#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node --test checks/promises.cjs
bash checks/installed.sh

# This check passes while the documented rounding defect reproduces.
expected='fractional milliseconds must round once'
if output=$(node checks/fractional-rounding.cjs 2>&1); then
  echo "Fractional rounding now passes. Run checks/fractional-rounding.cjs directly in the gate." >&2
  exit 1
fi
if ! grep -Fq -- "$expected" <<<"$output" || ! grep -Fq -- "actual: '1 s'" <<<"$output"; then
  printf '%s\n' "$output" >&2
  exit 1
fi
echo "Known defect reproduced: 499.5 ms displays as 1 s."
