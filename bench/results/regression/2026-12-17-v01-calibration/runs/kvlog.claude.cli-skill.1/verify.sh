#!/usr/bin/env bash
# One entry point: builds, runs unit tests, then drives the real binary end to end.
set -euo pipefail
cd "$(dirname "$0")"
cargo build --release --locked
cargo test --locked
python3 -I e2e/promises.py target/release/kvlog "$@"
echo "verify: all checks passed"
