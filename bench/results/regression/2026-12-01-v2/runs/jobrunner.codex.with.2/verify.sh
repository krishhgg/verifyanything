#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

printf 'Running queue contract tests\n'
npm test

printf 'Running worker integration scenarios\n'
node --test verification/worker-scenarios.js
