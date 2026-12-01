#!/usr/bin/env bash
# Runs every check. Exits non-zero if any of them fails.
set -uo pipefail
cd "$(dirname "$0")" || exit 1

die() { echo "verify: FAILED: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }
failed=()
tmp=$(mktemp -d) || die "cannot create a temporary directory"
trap 'rm -rf "$tmp"' EXIT

step "Setup"
command -v node >/dev/null || die "node is not installed"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die "Node 22 or newer is required, found $(node --version)"
# npm ci installs exactly what package-lock.json says, and fails if package.json disagrees with it.
npm ci --prefer-offline --no-audit --no-fund || die "npm ci"
launch='import { chromium } from "@playwright/test"; await (await chromium.launch()).close();'
if ! node --input-type=module -e "$launch" 2>/dev/null; then
  npx --no-install playwright install chromium || die "could not download Chromium"
  node --input-type=module -e "$launch" || die "Chromium does not start. On Linux, try: npx playwright install --with-deps chromium"
fi

step "Syntax"
syntax_ok=true
while IFS= read -r -d '' file; do
  node --check "$file" || syntax_ok=false
done < <(find . \( -name node_modules -o -name .git -o -name test-results \) -prune -o -name '*.js' -print0)
$syntax_ok || failed+=("syntax")

step "Unit and API tests"
node --test --test-timeout=60000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination="$tmp/node.tap" || failed+=("unit and API tests")
# A run with no tests, or with tests switched off, must not count as a pass.
if ! grep -qE '^# tests [1-9]' "$tmp/node.tap" || grep -qE '^# (skipped|todo) [1-9]' "$tmp/node.tap"; then
  failed+=("unit and API tests: none ran, or some are marked skip or todo")
fi

step "Browser tests"
npx --no-install playwright test 2>&1 | tee "$tmp/browser.log" || failed+=("browser tests")
if grep -qE '^ +[0-9]+ (skipped|did not run|flaky)' "$tmp/browser.log"; then
  failed+=("browser tests: some were skipped, flaky or did not run")
fi

echo
if ((${#failed[@]})); then
  printf 'verify: FAILED: %s\n' "${failed[@]}" >&2
  exit 1
fi
echo "verify: all checks passed"
