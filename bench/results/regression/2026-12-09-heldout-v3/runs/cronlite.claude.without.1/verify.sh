#!/bin/sh
# Runs every check. Exits non-zero if any of them fails.
set -eu
cd "$(dirname "$0")"

python3 - <<'PY'
import sys
if sys.version_info < (3, 11):
    sys.exit("verify: Python 3.11 or later is required")
PY

# The package must compile and the example jobs file must load.
python3 -m compileall -q cronlite tests
python3 - <<'PY'
import sys
sys.path.insert(0, ".")
from cronlite.daemon import load_jobs
load_jobs("examples/jobs.toml")
PY
bin/cronlite next "30 2 * * *" --tz Europe/Berlin -n 1 >/dev/null

python3 -m unittest discover -s tests
