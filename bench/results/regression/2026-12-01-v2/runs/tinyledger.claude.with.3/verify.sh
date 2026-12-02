#!/usr/bin/env bash
# Runs every check for tinyledger. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

# README promises, plus property checks against integer arithmetic.
python3 -m unittest discover -s tests

# Known bug: amounts above 28 digits. This must keep failing until the bug is fixed.
if python3 -m unittest discover -s tests/repro >/dev/null 2>&1; then
  echo "NOTE: tests/repro passes now. The large-amount bug looks fixed; move those tests into tests/ and drop this block."
else
  echo "known bug still reproduces (tests/repro/test_large_amounts.py)"
fi
