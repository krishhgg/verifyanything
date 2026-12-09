#!/bin/sh
# Runs every check for schemashift. Exits non-zero on the first failure.
set -eu
cd "$(dirname "$0")"

python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else "verify: Python 3.10 or later is required")'

echo "== syntax"
python3 -B -m compileall -q -d . schemashift tests >/dev/null
sh -n bin/schemashift

echo "== tests"
python3 -W error -B -m unittest discover -s tests

echo "verify: ok"
