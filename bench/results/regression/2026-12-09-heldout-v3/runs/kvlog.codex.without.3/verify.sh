#!/bin/sh
set -eu
cd "$(dirname "$0")"

cargo test --locked
cargo build --locked --release
metadata=$(cargo metadata --locked --offline --no-deps --format-version 1)
target_dir=$(python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])' <<EOF
$metadata
EOF
)
python3 tests/verify.py "$target_dir/release/kvlog"
