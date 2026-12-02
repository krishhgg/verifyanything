#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm test
node checks/timezone.mjs
node e2e/booking.mjs
