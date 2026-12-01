#!/usr/bin/env bash
# Run every check. Exits non-zero if any of them fails.
# Needs uv, the Python versions in PYTHONS, and setuptools>=68 (uv cache or package index).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)" || exit 1
PYTHONS=(3.10 3.11 3.12 3.13) # the first is the requires-python floor

command -v uv >/dev/null || { echo "FAIL: uv is not installed (https://docs.astral.sh/uv/)"; exit 1; }

WORK="$(mktemp -d)" || exit 1
trap 'rm -rf "$WORK"' EXIT
export PYTHONDONTWRITEBYTECODE=1
unset PYTHONPATH PYTHONHOME PYTHONOPTIMIZE

failed=()

step() {
    local name="$1"
    shift
    printf '\n=== %s\n' "$name"
    "$@" || failed+=("$name")
}

source_tests() {
    local python
    python="$(uv python find --no-project --system "$1")" || return 1
    (cd "$ROOT" && PYTHONPATH="$ROOT" "$python" tools/run_tests.py tests "$ROOT")
}

# The command the README tells contributors to run.
readme_command() {
    (cd "$ROOT" && python3 -m unittest discover -s tests)
}

# Build from a copy, so stale build output cannot leak in and the checkout stays clean.
build_package() {
    mkdir "$WORK/src" &&
        cp -R "$ROOT/pyproject.toml" "$ROOT/README.md" "$ROOT/tinyledger" "$WORK/src/" &&
        find "$WORK/src" -name __pycache__ -prune -exec rm -rf {} + &&
        uv build --quiet --no-config --out-dir "$WORK/dist" "$WORK/src"
}

check_wheel() {
    local python
    python="$(uv python find --no-project --system "${PYTHONS[0]}")" || return 1
    "$python" "$ROOT/tools/check_wheel.py" "$WORK"/dist/*.whl "$ROOT/tinyledger"
}

# Install the wheel into an empty environment and test it with no source tree in reach.
installed_tests() {
    local env="$WORK/env-$1" stage="$WORK/stage-$1" site
    uv venv --quiet --no-config --python "$1" "$env" &&
        uv pip install --quiet --no-config --python "$env/bin/python" "$WORK"/dist/*.whl &&
        mkdir "$stage" &&
        cp -R "$ROOT/tests" "$ROOT/tools" "$ROOT/README.md" "$stage/" &&
        site="$("$env/bin/python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')" &&
        (cd "$stage" && "$env/bin/python" tools/run_tests.py tests "$site")
}

for version in "${PYTHONS[@]}"; do
    step "source tests, Python $version" source_tests "$version"
done
step "README test command" readme_command
step "build sdist and wheel" build_package
step "wheel contents and metadata" check_wheel
for version in "${PYTHONS[0]}" "${PYTHONS[-1]}"; do
    step "installed wheel tests, Python $version" installed_tests "$version"
done

echo
if ((${#failed[@]})); then
    echo "VERIFY FAILED:"
    printf '  - %s\n' "${failed[@]}"
    exit 1
fi
echo "VERIFY PASSED"
