#!/usr/bin/env bash
# Verify tinyledger. Exits non-zero at the first failing step.
#
# Needs git and uv. uv supplies the Python versions and the build backend, downloading
# any that are not already cached.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
repo=$PWD

# The oldest version is the requires-python floor in pyproject.toml.
pythons=(3.10 3.11 3.12 3.13)

for tool in git uv; do
    command -v "$tool" >/dev/null || { echo "FAIL: $tool is not installed" >&2; exit 1; }
done

work=$(mktemp -d)
trap 'status=$?; rm -rf "$work"; if [ "$status" -ne 0 ]; then echo "VERIFY FAILED" >&2; fi' EXIT

export PYTHONDONTWRITEBYTECODE=1

step() { printf '\n==> %s\n' "$*"; }

# Build from a copy of the files git would commit, so stale build output cannot leak into
# the package and the build leaves nothing behind in the checkout.
step "Build sdist and wheel"
mkdir "$work/src"
git ls-files -z --cached --others --exclude-standard >"$work/files"
while IFS= read -r -d '' file; do
    if [ -e "$file" ]; then
        mkdir -p "$work/src/$(dirname "$file")"
        cp -P "$file" "$work/src/$file"
    fi
done <"$work/files"
# With no flags, uv builds the sdist and then builds the wheel from that sdist.
uv build --quiet --out-dir "$work/dist" "$work/src"
wheels=("$work"/dist/*.whl)
wheel=${wheels[0]}

step "Check wheel contents and metadata"
uv run --quiet --no-project --python "${pythons[0]}" python -I scripts/check_wheel.py "$wheel" "$work/src"

# The installed-package runs use this copy, which has the tests and README but no library source.
mkdir "$work/consumer"
cp -R "$work/src/tests" "$work/src/scripts" "$work/src/README.md" "$work/consumer/"

for version in "${pythons[@]}"; do
    venv="$work/venv-$version"
    uv venv --quiet --no-project --python "$version" "$venv"
    uv pip install --quiet --python "$venv/bin/python" "$wheel"

    step "Test the installed wheel on Python $version"
    (cd "$work/consumer" && "$venv/bin/python" -I scripts/run_tests.py tests "$venv")
done

step "Test the source tree on Python ${pythons[0]}"
"$work/venv-${pythons[0]}/bin/python" -I - <<'PY'
# The wheel is installed in this environment. Remove it so only the source tree can be imported.
import shutil, sysconfig
shutil.rmtree(sysconfig.get_path("purelib") + "/tinyledger")
PY
"$work/venv-${pythons[0]}/bin/python" -I -B scripts/run_tests.py "$repo/tests" "$repo" --add-to-path

printf '\nVERIFY PASSED\n'
