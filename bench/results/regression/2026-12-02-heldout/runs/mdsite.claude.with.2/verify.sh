#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# Unit tests plus end-to-end runs of bin/mdsite.js against every promise in the README.
npm test
