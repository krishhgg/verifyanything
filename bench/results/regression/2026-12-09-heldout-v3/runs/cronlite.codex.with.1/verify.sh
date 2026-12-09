#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -m unittest discover -s tests
python3 verification/smoke.py
python3 verification/calendar_cli.py
python3 verification/runtime.py
python3 -m verification.restart
python3 -m verification.calendar_property
