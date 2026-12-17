#!/usr/bin/env bash
# Runs every check. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONWARNINGS=ignore
python3 -m unittest discover -s tests -v 2>&1 | tail -n 60
