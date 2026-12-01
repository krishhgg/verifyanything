#!/usr/bin/env bash
# Runs every check for arena-sim. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== syntax =="
for f in src/*.js test/*.js; do node --check "$f"; done

echo "== tests (rules, golden replays, determinism, CLI) =="
npm test --silent

echo "== replay is identical across two processes =="
a=$(node src/replay.js --seed 7 --ticks 120 --scenario brawl)
b=$(node src/replay.js --seed 7 --ticks 120 --scenario brawl)
[ "$a" = "$b" ] || { echo "FAIL: two runs of the same seed differ"; exit 1; }
c=$(node src/replay.js --seed 8 --ticks 120 --scenario brawl)
[ "$a" != "$c" ] || { echo "FAIL: different seeds gave identical games"; exit 1; }

echo "verify: OK"
