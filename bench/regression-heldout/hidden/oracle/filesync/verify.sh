#!/bin/sh
# Held-out oracle for filesync. The harness runs it from the repo root.
exec node --test --test-concurrency=1 .oracle/cli.test.mjs .oracle/install.test.mjs
