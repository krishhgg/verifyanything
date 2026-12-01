#!/bin/sh

cd "$(dirname "$0")" || exit 1
status=0
npm test || status=1
node verification/lease-model.js || status=1
exit "$status"
