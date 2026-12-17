#!/usr/bin/env bash
# One command that runs every check; non-zero exit on any failure.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$PWD
cargo test --quiet
# Install the binary the way users get it, into a fresh prefix, and drive it from outside the checkout.
PREFIX=$(mktemp -d)
trap 'rm -rf "$PREFIX"' EXIT
cargo install --path "$ROOT" --root "$PREFIX" --locked --quiet
cd "$PREFIX"
python3 -I "$ROOT/e2e/drive.py" "$PREFIX/bin/kvlog"
