#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests
python3 e2e/drive.py
# Known bug, kept as a repro check: exits 0 while it reproduces, and fails once the bug is fixed (clear `reproduces` then).
va run --check burst-reset
