#!/usr/bin/env bash
# Runs every check for when-words. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' || {
  echo "verify: Node 18 or newer is required" >&2
  exit 1
}

# The suite pins the README: rounding, calendar days, time zones, locales, errors, the
# command line, and an install of the packed tarball used through import and require.
echo "== tests (machine time zone: ${TZ:-default}) =="
node --test

# The default time zone must not change results that do not depend on it.
for tz in Asia/Kolkata America/Los_Angeles; do
  echo "== tests (TZ=$tz) =="
  TZ="$tz" node --test
done

echo "verify: all checks passed"
