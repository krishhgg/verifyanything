#!/bin/sh
# Runs every check. Exits non-zero if any fails.
set -eu
cd "$(dirname "$0")"

python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else "cronlite needs Python 3.11 or later")'

echo "== compile =="
PYTHONDONTWRITEBYTECODE=1 python3 -I -c '
import ast, pathlib, sys
for p in sorted(pathlib.Path(".").rglob("*.py")):
    ast.parse(p.read_text(), str(p))
print("ok")'

echo "== shell syntax =="
sh -n bin/cronlite
sh -n verify.sh

echo "== tests =="
python3 -m unittest discover -s tests
