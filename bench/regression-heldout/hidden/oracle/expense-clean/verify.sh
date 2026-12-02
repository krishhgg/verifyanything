#!/bin/sh
# Held-out oracle for expense-clean. The harness runs it from the repo root.
exec node --test --test-concurrency=1 .oracle/cli.test.mjs
