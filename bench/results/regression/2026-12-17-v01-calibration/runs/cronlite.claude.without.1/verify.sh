#!/usr/bin/env bash
# Runs every check for cronlite; exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests -v
bin/cronlite next "30 2 * * *" --tz Europe/Berlin -n 3 >/dev/null  # README example works
echo "verify: all checks passed"
