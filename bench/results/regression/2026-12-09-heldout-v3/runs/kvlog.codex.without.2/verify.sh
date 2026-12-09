#!/bin/sh
set -eu
cd "$(dirname "$0")"

status=0
cargo test --locked || status=1
if cargo build --locked --target-dir target/verify; then
    python3 tests/verify.py target/verify/debug/kvlog || status=1
else
    status=1
fi
exit "$status"
