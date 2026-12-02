#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

status=0
python3 -m unittest discover -s tests -v || status=$?
python3 -m unittest discover -s e2e -v || status=$?
exit "$status"
