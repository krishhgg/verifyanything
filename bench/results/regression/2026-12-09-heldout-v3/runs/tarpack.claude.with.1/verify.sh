#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure. Needs cargo, python3 and GNU tar.
set -euo pipefail
cd "$(dirname "$0")"
cargo test --locked
cargo build --release --locked
python3 -W ignore e2e/promises.py
bash e2e/install.sh
echo "verify: all checks passed"
