#!/bin/sh
# Oracle for csvtool.
set -e
cd "$(dirname "$0")/.."
exec node --test --test-concurrency=1 .oracle/*.test.mjs
