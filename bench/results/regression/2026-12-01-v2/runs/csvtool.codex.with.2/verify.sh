#!/usr/bin/env bash
set -eu
cd -- "$(dirname -- "$0")"

status=0
npm test || status=1
node --test verification/cli.mjs || status=1
node --test verification/csv.mjs || status=1
exit "$status"
