#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
cargo test --quiet
cargo build --release --quiet
python3 -I e2e/promises.py target/release/kvlog
