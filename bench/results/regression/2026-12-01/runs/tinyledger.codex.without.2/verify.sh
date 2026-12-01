#!/bin/sh
set -eu

cd "$(dirname "$0")"
exec python3 - <<'PY'
import unittest

suite = unittest.defaultTestLoader.discover("tests")
if not suite.countTestCases():
    raise SystemExit("No tests discovered")
result = unittest.TextTestRunner(verbosity=2).run(suite)
raise SystemExit(0 if result.wasSuccessful() else 1)
PY
