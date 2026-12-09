#!/usr/bin/env bash
# Runs every check for kvlog and exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

echo "== cargo build (warnings are errors)"
RUSTFLAGS="-D warnings" cargo build --release --locked --target-dir target/verify

echo "== cargo test"
cargo test --locked

echo "== end-to-end tests against the release binary"
KVLOG_BIN="$PWD/target/verify/release/kvlog" python3 -I tests/e2e.py

echo "verify: all checks passed"
