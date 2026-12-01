#!/usr/bin/env bash
# Runs every check for tinyledger. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"

echo "== compile =="
"$PY" -m compileall -q tinyledger tests

echo "== tests (README examples, oracle properties, edge cases) =="
"$PY" -W error -m unittest discover -s tests -v 2>&1 | tail -n 5

echo "== same results under different hash seeds (split_among must not depend on them) =="
for seed in 0 1 12345; do
  PYTHONHASHSEED=$seed "$PY" -m unittest discover -s tests >/dev/null 2>&1 \
    || { echo "tests failed with PYTHONHASHSEED=$seed"; exit 1; }
done

echo "== installed package imports and exposes the README API =="
"$PY" -c "
import tinyledger
assert set(tinyledger.__all__) == {'CURRENCY_DECIMALS','add_tax','apply_discount','format_money','invoice_total','split','split_among','to_minor'}
"

echo "verify.sh: all checks passed"
