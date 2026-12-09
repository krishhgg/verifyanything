#!/usr/bin/env bash
# Runs every check for cronlite. Exits non-zero when any fails. Needs only Python 3.11+.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests
python3 e2e/drive.py
