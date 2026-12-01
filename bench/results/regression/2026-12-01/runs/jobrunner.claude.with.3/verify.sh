#!/usr/bin/env bash
# Runs every verification check for jobrunner. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== README guarantees, unit and property tests =="
npm test --silent

echo "== every guarantee in the README has a test =="
for g in Leases Order Ownership Attempts Backoff "Dead letters" Idempotency "Payment keys" Draining; do
  grep -q "^- \*\*$g\.\*\*" README.md || { echo "README guarantee '$g' missing or renamed; update test/guarantees.test.js and this list" >&2; exit 1; }
  grep -qi "test(\"${g,,}:" test/guarantees.test.js || { echo "no test titled '${g,,}: ...' for README guarantee '$g'" >&2; exit 1; }
done
echo "verify: all checks passed"
