#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -m unittest discover -s tests -v
python3 -m unittest discover -s verification -p 'cli_contract.py' -v
python3 -m unittest discover -s verification -p 'concurrent_deploys.py' -v
python3 -m unittest discover -s verification -p 'sql_reference.py' -v

# Keep this reproduction until quoted identifiers are handled in split_down.
if repro_output=$(python3 -m unittest discover -s verification -p 'quoted_identifier_repro.py' -v 2>&1); then
    echo "Quoted identifier now works. Move its reproduction into the regular CLI checks." >&2
    exit 1
elif ! grep -Fq 'AssertionError: 1 != 0 : schemashift: 1_create.sql failed: unrecognized token: "`first"' <<<"$repro_output"; then
    printf '%s\n' "$repro_output" >&2
    exit 1
fi
echo "Known parser bug reproduced for a down marker inside a backtick identifier."
