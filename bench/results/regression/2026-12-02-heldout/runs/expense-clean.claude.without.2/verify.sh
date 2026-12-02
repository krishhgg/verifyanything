#!/usr/bin/env bash
# Runs every check for expense-clean. Exits non-zero if any check fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
export PYTHONDONTWRITEBYTECODE=1
export PYTHONPATH="$PWD${PYTHONPATH:+:$PYTHONPATH}"

PY="${PYTHON:-python3}"

echo "== python version (needs 3.10+)"
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' \
  || { echo "FAIL: Python 3.10 or later is required" >&2; exit 1; }

echo "== syntax"
"$PY" - <<'PYEOF'
import pathlib, sys
bad = 0
for f in sorted(pathlib.Path(".").glob("expenseclean/*.py")) + sorted(pathlib.Path(".").glob("tests/*.py")):
    try:
        compile(f.read_text(encoding="utf-8"), str(f), "exec")
    except SyntaxError as e:
        print(f"FAIL: {f}: {e}", file=sys.stderr)
        bad = 1
sys.exit(bad)
PYEOF

echo "== standard library only"
"$PY" - <<'PYEOF'
import ast, pathlib, sys
bad = 0
for f in pathlib.Path("expenseclean").glob("*.py"):
    for node in ast.walk(ast.parse(f.read_text(encoding="utf-8"))):
        names = []
        if isinstance(node, ast.Import):
            names = [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names = [node.module or ""]
        for n in names:
            top = n.split(".")[0]
            if top != "expenseclean" and top not in sys.stdlib_module_names:
                print(f"FAIL: {f} imports non-standard module {n}", file=sys.stderr)
                bad = 1
sys.exit(bad)
PYEOF

echo "== tests"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
"$PY" -m unittest discover -s tests -v >"$out" 2>&1 || { cat "$out"; echo "FAIL: tests failed" >&2; exit 1; }
tail -n 4 "$out"
# A run that finds no tests would otherwise look like a pass.
ran="$(sed -n 's/^Ran \([0-9]*\) tests\? in.*/\1/p' "$out" | tail -n 1)"
if [ -z "$ran" ] || [ "$ran" -lt 50 ]; then
  echo "FAIL: expected at least 50 tests, ran '${ran:-0}'" >&2
  exit 1
fi
if grep -qE '\.\.\. (skipped|expected failure)' "$out"; then
  echo "FAIL: skipped or expected-failure tests are not allowed" >&2
  exit 1
fi

echo "== README quick start"
tmp="$(mktemp -d)"
trap 'rm -f "$out"; rm -rf "$tmp"' EXIT
printf 'date,description,amount\n03/04/2026,Coffee,"$1,234.50"\nbad,x,1\n' >"$tmp/export.csv"
"$PY" -m expenseclean "$tmp/export.csv" --out "$tmp/clean.csv" --rejects "$tmp/rejects.csv" 2>"$tmp/err"
grep -q '^2026-03-04,Coffee,1234.50,USD$' "$tmp/clean.csv" || { echo "FAIL: quick start output wrong" >&2; exit 1; }
grep -q 'line 3:' "$tmp/err" || { echo "FAIL: quick start summary wrong" >&2; exit 1; }
if "$PY" -m expenseclean "$tmp/export.csv" --strict >/dev/null 2>&1; then
  echo "FAIL: --strict should exit 1 when rows are rejected" >&2
  exit 1
fi

echo "OK: all checks passed"
