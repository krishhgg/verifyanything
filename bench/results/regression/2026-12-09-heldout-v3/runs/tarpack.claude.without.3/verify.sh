#!/usr/bin/env bash
# Runs every check. Exits non-zero on the first failure.
# TARPACK_SKIP_HUGE=1 skips the two tests that stream 8 GiB through a pipe (about 15 seconds).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

for tool in cargo python3 tar; do
    command -v "$tool" >/dev/null || { echo "verify: $tool is required" >&2; exit 1; }
done

echo "== cargo clippy"
cargo clippy --locked --all-targets -- -D warnings
echo "== cargo test"
cargo test --locked
echo "== cargo build --release"
cargo build --locked --release
echo "== end-to-end tests (GNU tar and Python tarfile interop, README guarantees)"
TARPACK="$PWD/target/release/tarpack" python3 -W ignore tests/e2e.py
echo "verify: all checks passed"
