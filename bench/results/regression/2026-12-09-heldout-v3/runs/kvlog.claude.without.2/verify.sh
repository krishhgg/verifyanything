#!/usr/bin/env bash
# Runs every check for kvlog. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

echo "== build (warnings are errors)"
RUSTFLAGS="-D warnings" cargo build --release --locked

echo "== unit tests and end-to-end tests"
RUSTFLAGS="-D warnings" cargo test --release --locked

echo "verify: all checks passed"
