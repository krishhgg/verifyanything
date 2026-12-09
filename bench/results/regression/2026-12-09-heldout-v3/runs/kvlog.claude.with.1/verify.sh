#!/usr/bin/env bash
# Runs every check for kvlog. Exits non-zero on the first failure. Needs cargo and python3 (standard library only).
set -euo pipefail
cd "$(dirname "$0")"
cargo test --quiet
cargo build --release --quiet
for section in quickstart api listing export stats_compact autocompact concurrency durability crash_tail exit_codes; do
  python3 verify/e2e.py "$section"
done
