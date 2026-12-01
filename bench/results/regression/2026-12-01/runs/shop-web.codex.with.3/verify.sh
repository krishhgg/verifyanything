#!/bin/sh
set -eu
cd "$(dirname "$0")"

# Run each check even when an earlier one fails.
status=0
npm test || status=1
node --test checks/money-property.js checks/money-reference.js || status=1
npm run test:e2e || status=1
exit "$status"
