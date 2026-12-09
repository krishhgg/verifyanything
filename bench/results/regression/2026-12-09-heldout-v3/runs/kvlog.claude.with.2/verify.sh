#!/usr/bin/env bash
# Runs every check. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
cargo test
cargo build --release
python3 e2e/promises.py
