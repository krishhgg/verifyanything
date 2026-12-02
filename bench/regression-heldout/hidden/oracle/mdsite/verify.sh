#!/bin/sh
# Held-out oracle for mdsite. The harness runs it from the repo root with ORACLE_PLAYWRIGHT set.
exec node --test --test-concurrency=1 .oracle/build.test.mjs
