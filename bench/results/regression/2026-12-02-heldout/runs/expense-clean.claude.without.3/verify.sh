#!/usr/bin/env bash
# Runs every check for expense-clean. Exits non-zero if any check fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

PY="${PYTHON:-python3}"
export PYTHONDONTWRITEBYTECODE=1

echo "== syntax: compile every module =="
"$PY" - <<'PYEOF'
import pathlib, sys
bad = 0
for f in sorted(pathlib.Path(".").glob("**/*.py")):
    try:
        compile(f.read_text(encoding="utf-8"), str(f), "exec")
    except SyntaxError as e:
        print(f"{f}: {e}"); bad = 1
sys.exit(bad)
PYEOF

echo "== tests: unit and command-line contract =="
"$PY" -W error -m unittest discover -s tests

echo "== smoke: the documented example commands =="
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf 'date,description,amount\n03/04/2026,Coffee,$3.50\nbad,Oops,1\n' > "$tmp/export.csv"
"$PY" -m expenseclean "$tmp/export.csv" --out "$tmp/clean.csv" --rejects "$tmp/rejects.csv" 2> "$tmp/err.txt"
grep -q '1 written' "$tmp/err.txt"
grep -q '1 rejected' "$tmp/err.txt"
[ "$(cat "$tmp/clean.csv")" = $'date,description,amount,currency\n2026-03-04,Coffee,3.50,USD' ]
if "$PY" -m expenseclean "$tmp/export.csv" --strict >/dev/null 2>&1; then
    echo "--strict should exit 1 when rows are rejected"; exit 1
fi

echo "verify: all checks passed"
