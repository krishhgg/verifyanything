#!/bin/sh
# Held-out oracle for five-row. The harness runs it from the repo root.
exec node --test --test-concurrency=1 .oracle/game.test.mjs .oracle/clock.test.mjs
