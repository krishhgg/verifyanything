#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails, is skipped, or cannot run.
set -uo pipefail
cd "$(dirname "$0")" || exit 1

die() { echo "verify: FAILED: $*" >&2; exit 1; }

command -v node >/dev/null || die "node is not installed"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die "Node 22 or newer is required"

echo "== install dependencies"
npm ci --no-audit --no-fund --prefer-offline || die "npm ci failed"

echo "== browser"
node -e 'import("playwright").then(async ({ chromium }) => (await chromium.launch()).close()).catch((e) => { console.error(e.message); process.exit(1); })' ||
  die "Chromium cannot start. Install it with: npx playwright install --with-deps chromium"

failed=()
report=$(mktemp) || die "cannot create a temporary file"
trap 'rm -f "$report"' EXIT

echo "== syntax"
while IFS= read -r file; do
  node --check "$file" || failed+=("syntax: $file")
done < <(find server.js src public test e2e support -name '*.js')

# run <name> <test files...>
run() {
  local name=$1 file
  shift
  echo "== $name"
  # A missing file must fail here, or its tests would silently stop running.
  for file in "$@"; do
    [[ -f $file ]] || { failed+=("$name: $file is missing"); return; }
  done
  : >"$report"
  node --test --test-timeout=60000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$report" \
    "$@" || failed+=("$name")
  # Skipped and todo tests pass as far as Node is concerned. They do not pass here.
  grep -qx '# skipped 0' "$report" && grep -qx '# todo 0' "$report" || failed+=("$name: some tests were skipped or marked todo")
}

# The glob picks up new test files. The named checks catch deleted ones.
for file in test/shop.test.js test/money.test.js test/api.test.js; do
  [[ -f $file ]] || failed+=("$file is missing")
done
run "unit and API tests" test/*.test.js
[[ -f e2e/shop.spec.js ]] || failed+=("e2e/shop.spec.js is missing")
run "browser tests" e2e/*.spec.js

echo
if ((${#failed[@]})); then
  printf 'verify: FAILED: %s\n' "${failed[@]}" >&2
  exit 1
fi
echo "verify: all checks passed"
