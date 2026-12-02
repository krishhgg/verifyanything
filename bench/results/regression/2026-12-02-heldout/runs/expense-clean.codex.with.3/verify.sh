#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -m unittest discover -s tests -v
python3 verification/cli.py
python3 -m unittest discover -s verification -p parser_properties.py -v
