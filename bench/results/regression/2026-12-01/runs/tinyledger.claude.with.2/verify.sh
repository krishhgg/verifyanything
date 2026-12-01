#!/usr/bin/env bash
# Run every check in this repo. Exits non-zero on the first failure.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# 3.10 is the floor in pyproject.toml's requires-python.
PYTHONS=(3.10 3.11 3.12 3.13)

trap 'status=$?; [ -z "${work:-}" ] || rm -rf "$work"; if [ "$status" -ne 0 ]; then echo "VERIFY FAILED during: ${step:-setup}" >&2; fi' EXIT

step="tool check"
command -v uv >/dev/null || { echo "uv is required: https://docs.astral.sh/uv/" >&2; exit 1; }
work=$(mktemp -d)
# Keep the caller's Python settings out of the run.
unset PYTHONPATH PYTHONHOME PYTHONWARNINGS PYTHONOPTIMIZE VIRTUAL_ENV

step="tests against the source tree"
echo "== $step"
uv run --no-project --python "${PYTHONS[0]}" python -B tests/run.py source

step="package build"
echo "== $step"
# Build from a copy, so stale build output cannot leak in and the checkout stays clean.
mkdir "$work/src"
tar --exclude=./.git --exclude=./.venv --exclude=./.verify --exclude=./build --exclude=./dist \
    --exclude='*.egg-info' --exclude=__pycache__ -cf - . | tar -xf - -C "$work/src"
# Builds the sdist, then the wheel from that sdist, so both are exercised.
uv build --quiet --out-dir "$work/dist" "$work/src"

step="package metadata and contents"
echo "== $step"
uv run --no-project --python 3.12 python -I -B tests/check_package.py "$work"/dist/*.whl

for version in "${PYTHONS[@]}"; do
    step="tests against the installed wheel on Python $version"
    echo "== $step"
    env_dir="$work/venv-$version"
    # A directory with the tests and docs but no tinyledger/, so only the installed package can be imported.
    sandbox="$work/run-$version"
    mkdir "$sandbox"
    cp -R tests README.md "$sandbox/"
    uv venv --quiet --python "$version" "$env_dir"
    uv pip install --quiet --python "$env_dir/bin/python" "$work"/dist/*.whl
    "$env_dir/bin/python" -I -B "$sandbox/tests/run.py" installed
done

echo "VERIFY PASSED"
