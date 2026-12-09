#!/usr/bin/env bash
# Runs every check for tarpack. Exits non-zero on the first failing stage.
set -euo pipefail
cd "$(dirname "$0")"

for tool in cargo tar python3; do
    command -v "$tool" >/dev/null || { echo "verify: missing required tool: $tool" >&2; exit 1; }
done

echo "== cargo build (warnings are errors)"
RUSTFLAGS="-D warnings" cargo build --release --locked

echo "== cargo test"
RUSTFLAGS="-D warnings" cargo test --locked

echo "== end-to-end checks against GNU tar and Python tarfile"
TARPACK="$PWD/target/release/tarpack" python3 -I tests/verify.py

echo "verify: all checks passed"
