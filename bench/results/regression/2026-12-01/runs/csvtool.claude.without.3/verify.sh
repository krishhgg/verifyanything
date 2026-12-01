#!/usr/bin/env bash
# Runs every check for csvtool. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null || { echo "verify: node is not installed" >&2; exit 1; }

echo "== syntax check =="
for f in bin/*.js src/*.js test/*.js; do
  node --check "$f"
done

echo "== tests =="
out=$(node --test 2>&1) || { echo "$out"; echo "verify: tests failed" >&2; exit 1; }
echo "$out" | tail -n 9
# Guard against a run that silently found no tests.
passed=$(echo "$out" | sed -n 's/^ℹ pass \([0-9]*\)$/\1/p')
[ "${passed:-0}" -ge 1 ] || { echo "verify: no tests ran" >&2; exit 1; }

echo "== smoke test of the installed entry point =="
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf 'a,b\n1,2\n3,4\n' > "$tmp/s.csv"
[ "$(node bin/csvtool.js filter "$tmp/s.csv" --where 'a>1')" = $'a,b\n3,4' ]
set +e
node bin/csvtool.js head "$tmp/missing.csv" 2>/dev/null; [ $? -eq 1 ] || { echo "verify: expected exit 1" >&2; exit 1; }
node bin/csvtool.js bogus "$tmp/s.csv" 2>/dev/null; [ $? -eq 2 ] || { echo "verify: expected exit 2" >&2; exit 1; }
set -e

echo "verify: all checks passed"
