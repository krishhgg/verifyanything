#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests
python3 -m unittest discover -s e2e -p 'test_*.py' -v 2>&1 | tail -n 40
test "${PIPESTATUS[0]}" -eq 0
