#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

# Rules in docs/RULES.md, replay determinism, golden hashes, and the replay command.
npm test
