#!/usr/bin/env bash
# Runs everything that guards kvlog's documented behaviour. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"
echo "== cargo build --release"
cargo build --release --locked
echo "== cargo test"
cargo test --locked
echo "== black-box tests against the release binary"
KVLOG_BIN="$PWD/target/release/kvlog" python3 -I -B -W ignore tests/blackbox.py -v
echo "verify: all checks passed"
