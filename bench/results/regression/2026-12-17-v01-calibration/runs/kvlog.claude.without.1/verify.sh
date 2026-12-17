#!/usr/bin/env bash
# Runs every check; exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
export RUSTFLAGS="${RUSTFLAGS:--D warnings}"
cargo build --release --locked
cargo test --locked
KVLOG_BIN="$PWD/target/release/kvlog" python3 -I tests/e2e.py
echo "verify: all checks passed"
