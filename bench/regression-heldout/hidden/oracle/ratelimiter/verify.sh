#!/bin/sh
# Held-out oracle for ratelimiter. The harness runs it from the repo root.
exec node --test --test-concurrency=1 .oracle/limits.test.mjs .oracle/service.test.mjs
