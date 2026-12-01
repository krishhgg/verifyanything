#!/usr/bin/env bash
# Runs every check in this repo. Exits non-zero if any step fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

step="startup"
trap 'status=$?; if [ "$status" -ne 0 ]; then printf "\nVERIFY FAILED during: %s (exit %s)\n" "$step" "$status" >&2; fi' EXIT
begin() { step="$1"; printf '\n== %s ==\n' "$step"; }

begin "Node version"
node -e 'const major = Number(process.versions.node.split(".")[0]); if (major < 22) { console.error(`Node 22 or newer is required, found ${process.version}`); process.exit(1); }'
node --version

begin "Install locked dependencies"
npm ci --prefer-offline --no-audit --no-fund
npx --no-install playwright install chromium

begin "Store tests (npm test)"
report="$(npm test --silent -- --test-reporter=tap 2>&1)" || { printf '%s\n' "$report"; exit 1; }
printf '%s\n' "$report"
# node --test exits 0 when it finds no tests or when tests are skipped.
for line in '^# tests [1-9][0-9]*$' '^# skipped 0$' '^# todo 0$'; do
  grep -qE "$line" <<<"$report" || { echo "Store tests must run, with none skipped or todo (no line matches $line)" >&2; exit 1; }
done

begin "Server and browser checks"
npx --no-install playwright test --config verify/playwright.config.js

printf '\nVERIFY PASSED\n'
