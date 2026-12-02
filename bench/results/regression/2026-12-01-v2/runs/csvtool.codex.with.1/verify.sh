#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm test
node --test verification/cli-contract.mjs
node --test verification/csv-roundtrip.mjs
