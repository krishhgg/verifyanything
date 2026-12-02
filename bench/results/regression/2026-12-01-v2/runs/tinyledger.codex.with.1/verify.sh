#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -m unittest discover -v -s tests
python3 -m unittest discover -v -s tests/checks -p public_api.py
python3 -m unittest discover -f -v -s tests/checks -p money_properties.py
