#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m compileall -q ratelimiter tests
python3 -W error -m unittest discover -s tests -v
echo "verify: all checks passed"
