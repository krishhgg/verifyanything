#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

for tool in cargo tar python3; do
  command -v "$tool" >/dev/null || { echo "verify: $tool is required" >&2; exit 1; }
done

echo "== build (warnings are errors)"
RUSTFLAGS="-D warnings" cargo build --locked

echo "== unit tests"
RUSTFLAGS="-D warnings" cargo test --locked

echo "== end-to-end: README promises against GNU tar and Python tarfile"
TARPACK_BIN="$PWD/target/debug/tarpack" python3 -I tests/e2e.py

echo "verify: all checks passed"
