#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

npm test
bash e2e/run.sh
