#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

cache_dir="$(mktemp -d)"
trap 'rm -rf -- "$cache_dir"' EXIT
export PYTHONPYCACHEPREFIX="$cache_dir"

printf '%s\n' 'Running existing tests'
python3 -m unittest discover -v -s tests
printf '%s\n' 'Running CLI contract checks'
python3 -m unittest -v verification.test_cli
printf '%s\n' 'Running concurrent deploy checks'
python3 -m unittest -v verification.test_concurrent
printf '%s\n' 'Comparing SQL statement splitting with SQLite'
python3 -m unittest -v verification.test_sql
