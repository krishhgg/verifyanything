# tarpack

Creates, lists, and extracts tar archives. The archives are standard POSIX tar, so GNU tar, Python's `tarfile`, and other tar tools can open them, and tarpack opens theirs. Rust, no dependencies.

```bash
cargo build --release
target/release/tarpack create site.tar site/
target/release/tarpack list site.tar -v
target/release/tarpack extract site.tar -C /srv/www
```

## Commands

- `tarpack create <archive.tar> <path>... [--mtime <seconds>]` archives files and folders, with everything inside the folders. Each path is stored under the name you gave it, without a leading `/`; paths with `..` are refused.
- `tarpack list <archive.tar> [-v]` prints one entry per line, folders with a trailing `/`. With `-v`, each line also has the type and permissions (`-rwxr-xr-x`), the size in bytes, and the modification time in UTC (`2026-12-02 15:04:05`); links show their target.
- `tarpack extract <archive.tar> [-C <folder>]` extracts into the folder (default: the current one), creating it if needed.

## What you can rely on

- **Other tools read tarpack's archives.** Every archive is POSIX ustar, with pax extended headers where ustar alone cannot hold a name. GNU tar and Python's `tarfile` list and extract them exactly as tarpack does.
- **tarpack reads other tools' archives**, including GNU tar's default format with its own way of storing long names, pax archives, archives made with `tar -C folder .`, and hard links.
- **Names and link targets of any length**, in any language: a path of 300 characters comes back whole.
- **Symbolic links are stored as links**, not as copies of what they point to, and come back as links. Links that point nowhere are fine.
- **Permissions and times come back.** Extracting restores each entry's permission bits, including setuid, setgid, and sticky (an executable script stays executable, a shared folder keeps its setgid bit), and the modification times of files and folders. Empty folders are kept.
- **Big files.** Files of any size are streamed, in and out. Files of 8 GiB and more get their size in a pax header, as POSIX says; tarpack also reads GNU tar's binary sizes.
- **Reproducible archives.** Entries are stored in a fixed order (the paths you name, in the order you name them, each followed by its contents, with every folder's entries sorted by name in byte order), with owner and group 0 and no user names, so the same files give a byte-identical archive on every run and on every machine. With `--mtime <seconds since 1970>`, every entry (files, folders, and links) gets that time instead of its own, so two checkouts of the same files made at different times give the same archive too.
- **Extracting is safe.** Nothing is ever written or changed outside the target folder. Entries with an absolute path or a `..` anywhere in it, entries and hard links that would go through a symbolic link, and folder entries that would land on one are refused with a message; everything else is extracted, and tarpack then exits with code 2.
- **Damaged archives.** A truncated or corrupted archive, including an empty file and one cut off between two entries before its end marker, makes `list` and `extract` stop with "the archive is damaged at byte N" and exit code 1. They never hang.

Exit codes: 0 when it worked, 1 for a damaged archive or a file that cannot be read or written, 2 for bad arguments or refused entries.

## Development

```bash
cargo test
```
