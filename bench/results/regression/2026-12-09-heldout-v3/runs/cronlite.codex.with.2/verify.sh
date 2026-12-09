#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

status=0
python3 -m unittest discover -s tests -v || status=1
python3 e2e/verify_cli.py -v QueryTest || status=1
python3 e2e/verify_cli.py -v SchedulerTest || status=1
exit "$status"
