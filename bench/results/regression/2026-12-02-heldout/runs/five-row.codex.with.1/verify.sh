#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
node e2e/http.mjs defaults
node e2e/http.mjs runtime
