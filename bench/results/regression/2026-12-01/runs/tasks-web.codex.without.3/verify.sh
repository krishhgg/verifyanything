#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

npm ci --include=dev
npm test
npm exec -- playwright install chromium
npm exec -- playwright test
