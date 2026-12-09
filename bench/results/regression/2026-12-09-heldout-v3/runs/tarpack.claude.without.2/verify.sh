#!/usr/bin/env bash
# Runs every check. Exits non-zero if any step fails.
set -euo pipefail
cd "$(dirname "$0")"

for tool in cargo python3 tar; do
    command -v "$tool" >/dev/null || { echo "verify.sh: $tool is required" >&2; exit 1; }
done

step() { printf '\n== %s\n' "$1"; }

step "build (warnings are errors)"
RUSTFLAGS="-D warnings" cargo build --release --locked

step "unit tests"
RUSTFLAGS="-D warnings" cargo test --locked

step "end-to-end tests against GNU tar and Python tarfile"
TARPACK="$PWD/target/release/tarpack" python3 -I tests/e2e.py

printf '\nverify.sh: all checks passed\n'
