#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node verification/replay.mjs
