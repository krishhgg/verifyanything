#!/usr/bin/env bash
# Runs every check for tinyledger. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== compile =="
python3 -m compileall -q tinyledger tests

echo "== tests (README rules, public API, README examples) =="
python3 -W error -m unittest discover -s tests

echo "== import with no installed deps =="
python3 -I -c "import sys; sys.path.insert(0, '.'); import tinyledger; assert tinyledger.to_minor('1.00', 'USD') == 100"

echo "verify: OK"
