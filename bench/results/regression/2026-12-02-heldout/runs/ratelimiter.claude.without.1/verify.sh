#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "Python 3.10 or later is required" >&2; exit 1; }
python3 -m compileall -q ratelimiter tests
python3 -W error -m unittest discover -s tests -v
echo "verify: all checks passed"
