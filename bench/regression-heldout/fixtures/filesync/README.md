# filesync

Keep one folder an exact copy of another: backups, a website folder you upload, a shared drive. One-way, from a source to a destination.

```bash
npm install -g .          # or: npx filesync ...
filesync ~/photos /mnt/backup/photos
filesync ~/site ./deploy --delete
npm test
```

No dependencies. Node 20 or later.

## What it does

- **Copies new and changed files.** A file is copied when the destination has no copy, or its copy has a different size or modification time. Nothing else is touched.
- **Copies keep their details.** Each copy gets the source file's modification time and permission bits, so a script that runs in the source still runs in the copy, and the next sync knows the file is up to date.
- **A second run does nothing.** Run it twice in a row and the second run copies nothing: `0 copied`.
- **`--checksum`** compares contents instead of size and time. Use it when timestamps are not trustworthy, for example after a restore that reset them.
- **`--delete`** also removes files and folders in the destination that the source no longer has. Ignored paths are kept, even inside a folder the source no longer has. A source folder that can't be read is reported, and its copy in the destination is left alone.
- **`--dry-run`** prints what would happen and changes nothing on disk: no files, no folders, no lock.
- **`--json`** prints `{ "copied": [...], "deleted": [...], "unchanged": n, "failed": [{ "path", "error" }], "dryRun": bool }`.
- **Symbolic links** are copied as links to the same target. They are never followed, in the source or in the destination: where the source has a folder and the destination has a link, the link is replaced by a real folder.
- **Safe writes.** Each file is written under a temporary name and renamed into place. A reader never sees half a file, and other hard links to the old file keep the old content, so hard-linked snapshots of the destination stay intact. A sync that is killed partway can leave a temporary file (`.filesync-tmp-...`); the next sync removes it.
- **One sync at a time.** A sync holds a lock file, `.filesync.lock`, in the destination. A second sync into the same destination stops with exit code 3, even when both start at the same moment. If a sync was killed and its process is gone, the next sync takes over the lock. A lock file that can't be read counts as held; delete it by hand if no sync is running.
- **Folders inside each other are refused.** The destination can't be the source or inside it, and the source can't be inside the destination, so `--delete` can never remove the source.
- **Errors don't stop the run.** A path that can't be synced is reported and skipped, the rest is synced, and the exit code is 1. Examples: a source file you can't read, or a file in the destination where the source has a folder (filesync won't delete it for you).

## .syncignore

Put a `.syncignore` file at the top of the source folder. Matching paths are never copied, and `--delete` never removes them from the destination, so local-only files there are safe.

```
# comments and blank lines are skipped
*.tmp          any file or folder named like this, at any depth
node_modules/  folders only, at any depth
/build         only the build folder at the top of the source
docs/drafts    a path with a slash in the middle also starts at the top
```

`*` and `?` match within one folder name; `**` matches across folders. Negation (`!`) is not supported.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Done, but some files failed (listed on stderr) |
| 2 | Bad arguments, the source folder does not exist, or one folder is inside the other |
| 3 | Another sync into the same destination is running |
