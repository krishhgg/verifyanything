#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

command -v node >/dev/null || { echo "verify: node is not installed" >&2; exit 1; }
command -v npm >/dev/null || { echo "verify: npm is not installed" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
  { echo "verify: Node 22 or newer is required, found $(node --version)" >&2; exit 1; }

# These files must exist, so that deleting or renaming one cannot pass unnoticed.
required=(test/api.test.js test/contract.test.js test/startup.test.js test/robustness.test.js)

report=$(mktemp) || exit 1
trap 'rm -f "$report"' EXIT
failed=()

# find rather than a ** glob, which older bash (the macOS default) does not support.
files=()
while IFS= read -r file; do
  files+=("$file")
done < <(find test -type f -name '*.test.js' | LC_ALL=C sort)
((${#files[@]})) || { echo "VERIFY FAILED: no test files found" >&2; exit 1; }

for file in "${required[@]}"; do
  [[ -f $file ]] || failed+=("$file (missing)")
done

for file in "${files[@]}"; do
  printf '\n=== %s ===\n' "$file"
  : >"$report"
  if ! node --test --test-timeout=60000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$report" \
    "$file"; then
    failed+=("$file")
  # A run that executes nothing, or skips something, exits 0. Treat that as a failure.
  # Node reports a file with no tests as one passing test named after the file.
  elif ! grep -Eq '^# tests [1-9]' "$report" || grep -Eq "^# Subtest: (.*/)?${file##*/}\$" "$report"; then
    failed+=("$file (ran no tests)")
  elif ! grep -qx '# skipped 0' "$report" || ! grep -qx '# todo 0' "$report"; then
    failed+=("$file (has skipped or todo tests)")
  # .only makes a plain run look filtered once someone passes --test-only.
  elif grep -Eq '\b(test|it|describe|suite)\.only\(|\bonly: *true' "$file"; then
    failed+=("$file (contains .only)")
  fi
done

echo
if ((${#failed[@]})); then
  echo "VERIFY FAILED"
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
echo "VERIFY PASSED (${#files[@]} test files)"
