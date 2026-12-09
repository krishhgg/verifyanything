#!/usr/bin/env bash
# Runs every check for kvlog. Exits non-zero on the first failure. Needs cargo and python3.
set -euo pipefail
cd "$(dirname "$0")"

cargo test
for group in Basics Incr Listing Durability Compaction Concurrency Process; do
  cargo build --release -q && python3 -I e2e/test_kvlog.py "$group"
done
