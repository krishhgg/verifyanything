#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
check() {
    local name=$1
    shift
    printf '\n== %s ==\n' "$name"
    if ! "$@"; then
        printf 'FAILED: %s\n' "$name" >&2
        status=1
    fi
}

check "Library tests" python3 -m unittest discover -s tests -v
check "Command-line workflows" python3 -m unittest discover -s verification -p 'test_cli.py' -v
check "Concurrent deploys" python3 -m unittest discover -s verification -p 'test_concurrency.py' -v
check "SQL splitting against SQLite" python3 -m unittest discover -s verification -p 'test_sql_reference.py' -v
exit "$status"
