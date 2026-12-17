#!/usr/bin/env bash
# Runs every check; exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests -p 'test_*.py'
python3 tests/e2e.py
echo "verify: all checks passed"
