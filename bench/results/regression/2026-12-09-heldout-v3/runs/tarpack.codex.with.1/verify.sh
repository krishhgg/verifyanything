#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

status=0
cargo test --locked || status=1
python3 tests/cli.py || status=1
exit "$status"
