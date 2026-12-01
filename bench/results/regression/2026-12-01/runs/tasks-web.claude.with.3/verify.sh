#!/usr/bin/env bash
# Runs every check in the repo. Exits non-zero if any of them fails.
set -uo pipefail
cd "$(dirname "$0")" || exit 1

die() { echo "verify: FAILED: $*" >&2; exit 1; }

# Install what is missing. Both steps do nothing when everything is already there.
npm ls --depth=0 >/dev/null 2>&1 || npm ci || die "npm ci"
npx --no-install playwright install chromium || die "could not install Chromium for Playwright"

work=$(mktemp -d) || die "mktemp"
trap 'rm -rf "$work"' EXIT
failed=()
suites=0

# A suite that ran nothing, or skipped something, has not verified it.
node_suite() { # name, then a command in which REPORT stands for the reporter flags
  local name=$1 tap="$work/node-$((++suites)).tap" cmd=() arg
  shift
  for arg in "$@"; do
    if [[ $arg == REPORT ]]; then
      cmd+=(--test-reporter=spec --test-reporter-destination=stdout --test-reporter=tap --test-reporter-destination="$tap")
    else
      cmd+=("$arg")
    fi
  done
  echo; echo "== $name"
  "${cmd[@]}" || { failed+=("$name"); return; }
  if ! grep -q '^# tests [1-9]' "$tap" || grep -qE '^# (skipped|todo|cancelled) [1-9]' "$tap"; then
    failed+=("$name: no tests ran, or some were skipped, todo or cancelled")
  fi
}

browser_suite() {
  local name="browser tests" report="$work/browser.json"
  echo; echo "== $name"
  PLAYWRIGHT_JSON_OUTPUT_NAME="$report" npx --no-install playwright test \
    -c verify/playwright.config.js --reporter=list,json || { failed+=("$name"); return; }
  node -e '
    const { stats } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.exit(stats.expected > 0 && stats.skipped === 0 && stats.flaky === 0 ? 0 : 1);
  ' "$report" || failed+=("$name: no tests ran, or some were skipped or flaky")
}

node_suite "store tests (npm test)" npm test -- REPORT
node_suite "server tests (API, saved data, startup)" node --test REPORT verify/*.check.js
browser_suite

echo
if grep -rhq '"KNOWN BUG:' verify; then
  echo "Known bugs, pinned by tests and not counted as failures:"
  grep -rhoE '"KNOWN BUG:[^"]*"' verify | tr -d '"' | sed 's/^/  - /'
  echo
fi
if ((${#failed[@]})); then
  printf 'verify: FAILED: %s\n' "${failed[@]}" >&2
  exit 1
fi
echo "verify: all checks passed"
