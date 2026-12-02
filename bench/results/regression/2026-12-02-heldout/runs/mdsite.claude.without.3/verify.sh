#!/usr/bin/env bash
# Runs every check. Exits non-zero if any fails.
set -euo pipefail
cd "$(dirname "$0")"

echo "== node version"
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) { console.error("mdsite needs Node 20 or later, found " + process.version); process.exit(1); }'

echo "== syntax"
for f in bin/*.js src/*.js test/*.js; do node --check "$f"; done

echo "== tests"
node --test

echo "== packaged install"
# Install the tarball the way a user would, then build from an unrelated folder.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tarball=$(npm pack --silent --pack-destination "$work" | tail -n1)
mkdir "$work/prefix" "$work/site" "$work/site/content"
npm install --silent --no-audit --no-fund --prefix "$work/prefix" "$work/$tarball"
printf -- '---\ntitle: Smoke\ndate: 2026-03-04\n---\n# Smoke\n\n[[toc]]\n\n## Part\n' > "$work/site/content/smoke.md"
(cd "$work/site" && "$work/prefix/node_modules/.bin/mdsite" build content _site --base-url https://example.com/)
for f in index.html feed.xml style.css smoke.html; do
  [ -s "$work/site/_site/$f" ] || { echo "installed mdsite did not write $f" >&2; exit 1; }
done
grep -q 'Wed, 04 Mar 2026 00:00:00 GMT' "$work/site/_site/feed.xml" || { echo "feed date is wrong" >&2; exit 1; }

echo "verify: all checks passed"
