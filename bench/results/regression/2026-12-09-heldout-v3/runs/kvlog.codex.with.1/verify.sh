#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

failed=0
cargo test --locked || failed=1
python3 tests/http_contract.py || failed=1
exit "$failed"
