#!/usr/bin/env bash
# Runs all verification. Exits non-zero on any failure.
#   ./verify.sh              everything
#   ./verify.sh tests model  only the named checks
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
if ! command -v node >/dev/null; then
  echo "VERIFY FAILED: node is not installed" >&2
  exit 1
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo "VERIFY FAILED: Node 22 or newer is required, found $(node --version)" >&2
  exit 1
fi
exec node verify/run.mjs "$@"
