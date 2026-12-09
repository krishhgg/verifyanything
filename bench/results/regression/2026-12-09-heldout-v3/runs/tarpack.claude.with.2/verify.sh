#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"
cargo test --quiet
cargo build --release --quiet
python3 -W ignore verify/promises.py
verify/installed.sh
