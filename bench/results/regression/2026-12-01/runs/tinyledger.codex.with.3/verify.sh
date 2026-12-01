#!/bin/sh
set -u
cd "$(dirname "$0")" || exit 1

status=0
python3 -m unittest discover -s tests -v || status=1
python3 -I verification/consumer.py || status=1
exit "$status"
