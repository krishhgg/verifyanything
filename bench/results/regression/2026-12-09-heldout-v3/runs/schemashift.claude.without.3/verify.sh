#!/bin/sh
# Runs every check. Exits non-zero if any fails.
set -eu
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "verify: Python 3.10 or later is required" >&2; exit 1; }
echo "== syntax"
python3 -c "import ast,glob,sys
for f in glob.glob('schemashift/*.py')+glob.glob('tests/*.py'): ast.parse(open(f,encoding='utf-8').read(),f)"
echo "== tests"
if ! python3 -W error::ResourceWarning -m unittest discover -s tests 2>&1; then
    echo "verify: FAILED" >&2
    exit 1
fi
echo "verify: OK"
