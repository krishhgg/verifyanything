#!/bin/sh
# Runs every check. Exits non-zero if any of them fails.
set -eu
cd "$(dirname "$0")"

echo "== syntax"
python3 -m compileall -q schemashift tests
sh -n bin/schemashift

echo "== tests"
python3 -W error::ResourceWarning -m unittest discover -s tests

echo "== smoke: examples through bin/schemashift"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bin/schemashift --db "$tmp/app.db" --dir examples/migrations up
bin/schemashift --db "$tmp/app.db" --dir examples/migrations status --json >/dev/null
bin/schemashift --db "$tmp/app.db" --dir examples/migrations down

echo "verify: all checks passed"
