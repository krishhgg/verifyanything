#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec python3 - <<'PY'
import sys
import unittest

suite = unittest.defaultTestLoader.discover("tests")
if not suite.countTestCases():
    sys.exit("Verification failed: no tests discovered.")
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
