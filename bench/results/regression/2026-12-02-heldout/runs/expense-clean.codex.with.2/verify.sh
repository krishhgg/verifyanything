#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -m unittest discover -s tests -v
python3 -m unittest discover -s checks -p cli.py -v
python3 -m unittest discover -s checks -p parser_properties.py -v
