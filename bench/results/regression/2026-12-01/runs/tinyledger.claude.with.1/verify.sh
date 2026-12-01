#!/usr/bin/env bash
# Runs every check in this repo. Exits non-zero if any of them fails.
# Needs python3 >= 3.10 and uv (for the clean-install check).
cd "$(dirname "$0")" || exit 1
unset PYTHONPATH PYTHONHOME PYTHONHASHSEED
export PYTHONDONTWRITEBYTECODE=1
PY=${PYTHON:-python3}

# A listed file that disappears fails the run, because it then holds zero tests.
required=(
  test_money.py
  test_contract.py
  test_readme.py
  test_reference.py
  test_properties.py
  test_determinism.py
  test_known_defects.py
)

failed=()
step() {
  local name=$1
  shift
  echo "== $name"
  if "$@"; then
    echo "-- ok: $name"
  else
    echo "-- FAIL: $name"
    failed+=("$name")
  fi
}

for file in "${required[@]}"; do
  step "$file" "$PY" scripts/run_tests.py "$file"
done

# Test files added later run too, without editing this script.
for path in tests/test_*.py; do
  file=${path##*/}
  [[ " ${required[*]} " == *" $file "* ]] || step "$file" "$PY" scripts/run_tests.py "$file"
done

step "clean install" "$PY" scripts/package.py

echo
if ((${#failed[@]})); then
  echo "VERIFY FAILED (${#failed[@]}): ${failed[*]}"
  exit 1
fi
echo "VERIFY PASSED"
echo "Note: tests/test_known_defects.py records README promises that the code breaks today."
echo "A pass does not mean those are fixed. See docs/reference/money.md."
