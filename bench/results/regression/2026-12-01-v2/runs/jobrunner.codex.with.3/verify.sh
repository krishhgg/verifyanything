#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm test
node --test verification/worker.mjs
node --test verification/interleavings.mjs
