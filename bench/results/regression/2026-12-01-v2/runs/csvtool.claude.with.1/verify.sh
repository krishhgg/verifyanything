#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node --test e2e/cli.e2e.mjs

# Known bug kept as a repro: this passes while the bug still reproduces.
# Once the repro test passes, the bug is fixed. Move it into cli.e2e.mjs then.
if node --test e2e/where-operator-in-value.repro.mjs >/dev/null 2>&1; then
  echo "verify: where-operator-in-value passes, so the bug is fixed. Move it into e2e/cli.e2e.mjs and remove this block." >&2
  exit 1
fi
echo "verify: known bug where-operator-in-value still reproduces (expected)"
