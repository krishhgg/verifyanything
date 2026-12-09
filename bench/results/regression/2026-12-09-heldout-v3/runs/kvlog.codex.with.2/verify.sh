#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

echo "Running Rust unit tests"
cargo test --locked
echo "Building the release binary"
cargo build --locked --release
echo "Checking the release binary over HTTP"
python3 tests/verify_http.py
