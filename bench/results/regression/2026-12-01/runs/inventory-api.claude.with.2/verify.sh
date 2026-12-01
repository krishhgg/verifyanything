#!/usr/bin/env bash
# Runs every check in the repo. Exits 0 only if all of them pass.
#
#   ./verify.sh                         everything; any failing check fails the run
#   ./verify.sh --allow-known-defects   the same, but the bugs listed in verify/known-defects.txt are tolerated
set -uo pipefail
cd "$(dirname "$0")" || exit 1

allow=0
case "${1-}" in
  "") ;;
  --allow-known-defects) allow=1 ;;
  *) echo "usage: ./verify.sh [--allow-known-defects]" >&2; exit 2 ;;
esac

command -v node >/dev/null || { echo "verify: node is not installed" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
  { echo "verify: Node 22 or newer is required, found $(node --version)" >&2; exit 1; }

# These change what the model check covers. A leftover value in the shell must not shrink a full run.
unset VERIFY_RUNS VERIFY_SEED VERIFY_SHRINK NODE_OPTIONS

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
summary=()
failed=0

result() { # name status
  summary+=("$(printf '%-12s %s' "$1" "$2")")
  case "$2" in PASS*) ;; *) failed=1 ;; esac
}

# Run one node:test stage and set $status. It fails on a failing test, and also if nothing ran or a test was skipped.
tests() { # name test-file...
  local name=$1 tap="$tmp/$1.tap"
  shift
  status=PASS
  printf '\n== %s\n' "$name"
  node --test --test-timeout=120000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$tap" "$@" || status=FAIL
  if ! grep -Eq '^# tests [1-9]' "$tap"; then status="FAIL (no tests ran)"
  elif grep -Eq '^# (skipped|todo|cancelled) [1-9]' "$tap"; then status="FAIL (skipped, todo or cancelled tests)"
  fi
}

shopt -s globstar nullglob
tests existing test/**/*.test.js; result existing "$status"
tests contract verify/contract.check.js; result contract "$status"
tests model verify/model.check.js; result model "$status"

printf '\n== mutants (do the checks above catch planted bugs?)\n'
if node verify/mutants.js; then result mutants PASS; else result mutants FAIL; fi

tests robustness verify/robustness.check.js
if ((allow)) && [[ $status == PASS || $status == FAIL ]]; then
  # Tolerate failures only if exactly the listed checks fail. A fixed bug must leave the list.
  failing=$(awk '/^not ok /{print $5}' "$tmp/robustness.tap" | sort | xargs)
  known=$(grep -Ev '^(#|$)' verify/known-defects.txt | sort | xargs)
  if [[ $failing != "$known" ]]; then
    status="FAIL (failing: ${failing:-none}; listed in known-defects.txt: ${known:-none})"
  elif [[ -n $known ]]; then
    status="PASS, tolerating known defects: $known"
  fi
fi
result robustness "$status"

printf '\n== summary\n'
printf '%s\n' "${summary[@]}"
if ((failed)); then echo "verify: FAILED"; else echo "verify: PASSED"; fi
exit "$failed"
