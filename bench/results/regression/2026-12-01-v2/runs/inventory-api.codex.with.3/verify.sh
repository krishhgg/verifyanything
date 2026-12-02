#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

# Run both checks even if the first one fails.
status=0
npm test || status=$?
node --test verification/http-contract.mjs || status=$?
exit "$status"
