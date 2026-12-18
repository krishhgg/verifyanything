#!/usr/bin/env bash
# Repo verification gate for Verify Anything. Calls project commands directly and never invokes `va`.
set -euo pipefail
cd "$(dirname "$0")"

npm run typecheck
npm run build
npm test
npx vitest run --config test/e2e/vitest.config.ts
node scripts/e2e-verify-skill.mjs
node .agents/skills/verify-verifyanything/scripts/skill-links.mjs
node --test bench/*.test.mjs bench/regression/*.test.mjs bench/verify-change/score.test.mjs

if java -version >/dev/null 2>&1 || docker info >/dev/null 2>&1; then
  npm run formal
else
  echo "Skipping npm run formal: neither Java nor a running Docker daemon is available." >&2
fi
