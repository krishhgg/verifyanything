#!/bin/sh
set -eu
cd "$(dirname "$0")"

cargo test --locked --target-dir target/verify
cargo build --locked --target-dir target/verify
python3 tests/verify.py target/verify/debug/kvlog
