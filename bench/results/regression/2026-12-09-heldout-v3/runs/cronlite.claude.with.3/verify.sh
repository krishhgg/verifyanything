#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1
echo "== unit tests and promise tests"
python3 -m unittest discover -s tests
echo "== end-to-end drive of bin/cronlite run"
python3 -W error::ResourceWarning -m unittest discover -s e2e
echo "verify: all checks passed"
