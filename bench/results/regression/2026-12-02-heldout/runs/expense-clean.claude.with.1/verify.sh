#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests -p 'test_clean.py'
python3 -m unittest discover -s tests -p 'test_cli_e2e.py'
