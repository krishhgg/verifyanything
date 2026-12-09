#!/usr/bin/env bash
# Runs every check for fileserve. Exits non-zero if any check fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "verify: Node 20 or newer is required" >&2; exit 1; }

echo "== syntax check"
for f in bin/*.js src/*.js test/*.js; do node --check "$f"; done

echo "== package.json"
node -e '
const p = require("./package.json");
for (const f of Object.values(p.bin)) require("fs").accessSync(f);
if (p.scripts.test.indexOf("node --test") !== 0) throw new Error("npm test must run node --test");
'

echo "== tests"
node --test --test-timeout=60000 test/*.test.js

echo "verify: all checks passed"
