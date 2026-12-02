#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node e2e/http-game.mjs
node e2e/http-runtime.mjs
