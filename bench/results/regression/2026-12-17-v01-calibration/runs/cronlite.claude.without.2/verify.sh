#!/usr/bin/env bash
# Runs every check for cronlite; exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m compileall -q cronlite tests >/dev/null
python3 -m unittest discover -s tests -v
echo "verify: OK"
