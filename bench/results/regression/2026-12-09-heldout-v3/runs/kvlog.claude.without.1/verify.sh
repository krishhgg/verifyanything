#!/usr/bin/env bash
# Runs every check for kvlog and exits non-zero if any fails.
#   unit tests         cargo test (src/)
#   end-to-end tests   cargo test --test e2e (tests/e2e.rs): starts the real binary and checks each promise in
#                      the README over HTTP, on disk and through exit codes
#   release build      the binary the README tells people to run must build without warnings
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

step() { printf '\n==> %s\n' "$*"; }

step "release build, warnings denied"
RUSTFLAGS="-D warnings" cargo build --release --locked --target-dir target/verify-release

step "unit and end-to-end tests"
RUSTFLAGS="-D warnings" cargo test --locked --target-dir target/verify-test

printf '\nverify: all checks passed\n'
