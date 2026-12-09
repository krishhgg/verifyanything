#!/bin/sh
set -eu
cd "$(dirname "$0")"

for tool in cargo python3 tar; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        printf 'Verification requires %s\n' "$tool" >&2
        exit 1
    fi
done

if ! tar --version | grep -q 'GNU tar'; then
    printf 'Verification requires GNU tar on PATH\n' >&2
    exit 1
fi

build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
trap 'exit 1' HUP INT TERM

cargo test --locked --target-dir "$build_dir"
cargo build --locked --target-dir "$build_dir"
python3 -u tests/verify_cli.py "$build_dir/debug/tarpack"
