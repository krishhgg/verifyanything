#!/bin/sh
set -eu

cd "$(dirname "$0")"
build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
trap 'exit 1' HUP INT TERM

cargo test --locked --target-dir "$build_dir"
cargo build --locked --target-dir "$build_dir"
python3 tests/verify_cli.py "$build_dir/debug/tarpack"
