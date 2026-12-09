#!/bin/sh
# Runs every check for cronlite. Exits non-zero if any check fails.
set -eu
cd "$(dirname "$0")"

python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else "verify: cronlite needs Python 3.11 or later")'

# Every file must compile, including ones no test imports.
python3 -m compileall -q cronlite tests
sh -n bin/cronlite

# Schedule tests, then tests that start real cronlite processes (about 40 seconds).
python3 -m unittest discover -s tests
echo "verify: all checks passed"
