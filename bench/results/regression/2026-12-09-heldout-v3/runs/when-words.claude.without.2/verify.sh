#!/usr/bin/env bash
# Runs every check for this repo. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== tests (library contract, package entry points, CLI)"
node --test

echo "== packed tarball contains what the package needs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
npm pack --silent --pack-destination "$tmp" >/dev/null
tarball=$(ls "$tmp"/*.tgz)
listing=$(tar -tzf "$tarball")
for f in package/lib/index.js package/lib/index.mjs package/index.d.ts package/bin/when-words.js \
  package/locales/en.json package/locales/de.json package/locales/fr.json package/locales/pl.json; do
  grep -qx "$f" <<<"$listing" || { echo "missing from tarball: $f" >&2; exit 1; }
done

echo "== installed package works via require, import, and the bin"
mkdir "$tmp/app" && cd "$tmp/app"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund "$tarball"
node -e 'const w=require("when-words"); if (w.duration(3900000)!=="1 h 5 min") process.exit(1)'
node --input-type=module -e 'import w,{relative} from "when-words"; if (relative("2026-05-20T11:55:00Z",{now:"2026-05-20T12:00:00Z"})!=="5 minutes ago"||w.relative!==relative) process.exit(1)'
[ "$(npx --no-install when-words duration 3900000 --long)" = "1 hour, 5 minutes" ]
cd - >/dev/null

if [ -x node_modules/.bin/tsc ]; then
  echo "== types"
  node_modules/.bin/tsc --noEmit --strict index.d.ts
fi

echo "verify: all checks passed"
