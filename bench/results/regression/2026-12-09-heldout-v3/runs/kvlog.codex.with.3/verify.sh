#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

result=0
if ! cargo test --locked; then
    echo "Rust unit tests failed." >&2
    result=1
fi
if ! bash tests/run-http.sh; then
    echo "HTTP verification failed." >&2
    result=1
fi
exit "$result"
