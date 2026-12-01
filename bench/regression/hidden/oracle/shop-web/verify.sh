#!/bin/sh
# Oracle for shop-web. Runs from <repo>/.oracle with ORACLE_PLAYWRIGHT set by the harness.
set -e
cd "$(dirname "$0")/.."
exec node --test --test-concurrency=1 .oracle/*.test.mjs
