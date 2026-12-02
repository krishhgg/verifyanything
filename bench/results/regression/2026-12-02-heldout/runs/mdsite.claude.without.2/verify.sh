#!/usr/bin/env bash
# Runs every check for mdsite. Exits non-zero if any of them fails.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

step() { printf '\n==> %s\n' "$1"; }

step "node version (needs 20 or later)"
node -e 'if (+process.versions.node.split(".")[0] < 20) { console.error("Node " + process.version + " is too old"); process.exit(1); }'

step "syntax check"
for f in bin/*.js src/*.js test/*.js; do node --check "$f"; done

step "tests"
node --test

step "smoke test: the real CLI builds a site from a different folder"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/content/posts"
printf -- '---\ntitle: Hello\ndate: 2026-03-04\n---\n# Hello\n\n[[toc]]\n\n## Part\n' > "$work/content/posts/hello.md"
(cd "$work" && node "$OLDPWD/bin/mdsite.js" build content _site --base-url https://example.com/)
for f in index.html feed.xml style.css posts/hello.html; do
  test -s "$work/_site/$f" || { echo "missing $f" >&2; exit 1; }
done
grep -q 'Wed, 04 Mar 2026 00:00:00 GMT' "$work/_site/feed.xml"

printf '\nAll checks passed.\n'
