#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Read source even after two same-size edits in one filesystem timestamp tick.
cache_dir="$(mktemp -d)"
trap 'rmdir "$cache_dir"' EXIT
export PYTHONPYCACHEPREFIX="$cache_dir"
export PYTHONDONTWRITEBYTECODE=1

python3 -m unittest discover -s tests -v
python3 verification/cli.py -v
python3 verification/daemon.py -v
