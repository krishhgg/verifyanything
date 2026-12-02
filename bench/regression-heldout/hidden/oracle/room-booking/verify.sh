#!/bin/sh
# Held-out oracle for room-booking. The harness runs it from the repo root with ORACLE_PLAYWRIGHT set.
exec node --test --test-concurrency=1 .oracle/api.test.mjs .oracle/restart.test.mjs .oracle/ui.test.mjs
