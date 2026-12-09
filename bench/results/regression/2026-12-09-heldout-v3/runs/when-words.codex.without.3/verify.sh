#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

echo "Running library tests"
npm test

echo "Packing and installing when-words in a temporary project"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
archive=$(npm pack --ignore-scripts --pack-destination "$scratch" --loglevel=error)
cp verification/package.cjs verification/types.mts "$scratch/"
cd -- "$scratch"
printf '%s\n' '{"name":"when-words-verification","private":true}' > package.json
npm install --offline --ignore-scripts --no-audit --no-fund --no-package-lock "./$archive"

echo "Running installed package and command tests"
node --test package.cjs

echo "Checking installed TypeScript declarations"
npm exec --yes --prefer-offline --package=typescript@5.9.3 -- tsc \
  --noEmit --strict --module NodeNext types.mts
