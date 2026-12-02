#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
echo 'Running unit tests'
python3 -m unittest discover -s tests -v || status=$?
echo 'Running CLI verification'
python3 checks/cli.py -v || status=$?
exit "$status"
