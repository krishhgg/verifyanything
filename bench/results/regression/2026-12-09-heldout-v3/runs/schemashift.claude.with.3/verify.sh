#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests -p 'test_schemashift.py'
python3 -m unittest discover -s tests -p 'test_promises.py'
