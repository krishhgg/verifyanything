#!/usr/bin/env bash
# Runs every check. Exits non-zero when any fails.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests -p 'test_schemashift.py'
python3 -m unittest tests.test_promises.TestOrderAndCommands
python3 -m unittest tests.test_promises.TestSqlHandling
python3 -m unittest tests.test_promises.TestSafety
python3 -m unittest tests.test_promises.TestConcurrency
