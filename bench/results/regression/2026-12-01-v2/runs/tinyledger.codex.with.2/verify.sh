#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

python3 -m unittest discover -s tests -v
python3 -m unittest discover -s tests/verification -p test_public_api.py -v
python3 -m unittest discover -s tests/verification -p test_properties.py -v
