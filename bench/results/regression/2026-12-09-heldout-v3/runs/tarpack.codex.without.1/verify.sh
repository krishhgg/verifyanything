#!/bin/sh
set -eu

cd "$(dirname "$0")"
for tool in cargo python3 tar; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "verify.sh requires $tool" >&2
        exit 1
    fi
done

tar_version=$(tar --version)
case "$tar_version" in
    'tar (GNU tar)'*) ;;
    *) echo "verify.sh requires GNU tar as tar" >&2; exit 1 ;;
esac

cargo test --locked
cargo build --locked --target-dir target
exec python3 tests/cli.py "$PWD/target/debug/tarpack"
