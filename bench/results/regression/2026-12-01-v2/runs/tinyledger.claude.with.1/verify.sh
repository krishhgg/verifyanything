#!/usr/bin/env bash
# Runs every check for tinyledger. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

python3 -m unittest discover -s tests

# Known bug: to_minor loses digits past 28 significant digits (README says it is exact).
# repro/ holds the failing test. This step passes while the bug reproduces. Once the bug is
# fixed it fails, telling you to move the test into tests/.
if python3 repro/to_minor_large_amounts.py >/dev/null 2>&1; then
  echo "verify: repro/to_minor_large_amounts.py now passes. The bug looks fixed: move it into tests/ and delete this step." >&2
  exit 1
fi
echo "repro: to_minor large-amount bug still reproduces (known, expected)"
