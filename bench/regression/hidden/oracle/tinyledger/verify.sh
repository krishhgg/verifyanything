#!/bin/sh
# Oracle for tinyledger.
set -e
cd "$(dirname "$0")/.."
PYTHONPATH=. PYTHONDONTWRITEBYTECODE=1 exec python3 -m unittest discover -s .oracle -p 'test_*.py'
