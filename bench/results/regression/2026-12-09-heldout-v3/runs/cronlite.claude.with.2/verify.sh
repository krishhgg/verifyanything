#!/usr/bin/env bash
# Runs every check for cronlite. Exits non-zero if any fails. Needs python3 (3.11+) only.
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1
echo "== unit tests"
python3 -m unittest tests.test_expr
echo "== promises (README schedules, time zones, exit codes)"
python3 -m unittest tests.test_promises
echo "== e2e: the real bin/cronlite run"
python3 tests/e2e_run.py
echo "verify: all checks passed"
