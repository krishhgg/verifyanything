#!/usr/bin/env bash
# Runs every check. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$PWD"

# unit: existing tests plus one assertion group per README promise
python3 -m unittest discover -s tests

# repro: known bug, to_minor loses digits past 28 significant. Passes while it reproduces.
if python3 repro/to_minor_large.py >/dev/null 2>&1; then
  echo "repro/to_minor_large.py now passes: the bug looks fixed. Move it into tests/ and delete the repro." >&2
else
  echo "known bug still reproduces: to_minor is not exact past 28 digits (repro/to_minor_large.py)"
fi
