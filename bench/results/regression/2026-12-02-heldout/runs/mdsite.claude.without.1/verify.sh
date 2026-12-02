#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "verify: Node 20 or later is required" >&2; exit 1; }

# Syntax check every source file, so a typo fails even in code no test reaches.
for f in bin/*.js src/*.js test/*.js; do node --check "$f"; done

# The unit and end-to-end tests.
node --test

# The package must not grow dependencies (README: "No dependencies").
node -e '
const p = require("./package.json");
for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
  if (p[k] && Object.keys(p[k]).length) { console.error("verify: package.json has " + k); process.exit(1); }
'

echo "verify: all checks passed"
