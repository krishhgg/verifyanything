#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# Rules tests, golden replay hashes, CLI replay and determinism scan.
npm test
