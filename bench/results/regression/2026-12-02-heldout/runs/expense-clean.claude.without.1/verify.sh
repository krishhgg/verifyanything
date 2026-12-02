#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
export PYTHONDONTWRITEBYTECODE=1

echo "== syntax check"
python3 -m compileall -q expenseclean tests >/dev/null

echo "== tests"
python3 -W error -m unittest discover -s tests -v

echo "== README quick start"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf 'date,description,amount\n03/04/2026,Tea,$3\n' > "$tmp/in.csv"
python3 -m expenseclean "$tmp/in.csv" --out "$tmp/out.csv" --rejects "$tmp/rej.csv" 2>/dev/null
grep -qx '2026-03-04,Tea,3.00,USD' "$tmp/out.csv"

echo "verify: all checks passed"
