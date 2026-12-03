# schemashift

Plain SQL migrations for SQLite. You keep numbered `.sql` files in a folder; schemashift applies the new ones to your database, in order, and remembers what it applied. Python 3.10 or later, standard library only.

```bash
bin/schemashift --db app.db --dir migrations up
bin/schemashift --db app.db --dir migrations status
```

`bin/schemashift` works from any folder. Inside this checkout, `python3 -m schemashift` does the same.

## Migration files

A migration is a file named `<number>_<name>.sql`, such as `0001_create_users.sql` or `12_add_index.sql`. The number is its version. Write the change first; if it can be undone, add a `-- migrate:down` line and the SQL that undoes it:

```sql
ALTER TABLE users ADD COLUMN email TEXT;

-- migrate:down
ALTER TABLE users DROP COLUMN email;
```

A file can hold any SQL that SQLite can run inside a transaction (so not `VACUUM`), as many statements as you like: tables, indexes, data changes, and triggers whose bodies contain semicolons. Strings and comments may hold anything, semicolons and `--` included.

Other files in the folder, such as notes or an editor's backup copies, are ignored. [`examples/migrations`](examples/migrations) has three small ones.

## Commands

- `up`: applies every pending migration, in version order. Versions are numbers, so `9_x.sql` runs before `10_y.sql`, with or without leading zeros. `up --to 7` stops after version 7.
- `down`: reverts the latest applied migration, and only that one, with its `-- migrate:down` part.
- `status`: lists every migration, applied or pending, and when each applied one was applied. `status --json` prints the same as JSON for CI and other tools: `[{"version": 1, "name": "create_users", "file": "0001_create_users.sql", "applied": true, "applied_at": "2026-12-02T15:04:05Z"}]`.
- `new <name>`: creates the next file, numbered one above the highest version (even when some numbers were skipped), such as `0004_<name>.sql`.

`--db` defaults to `app.db` and `--dir` to `migrations`.

## What you can rely on

- **All or nothing per migration.** Each migration runs in its own transaction. If any statement fails, nothing from that migration stays in the database; the ones before it stay applied. schemashift names the file and the SQLite error, and exits with code 1, so a deploy script stops there.
- **Two deploys at once are safe.** When two `up` commands run against the same database at the same time, each migration is applied exactly once. The second waits for the first (up to 30 seconds) instead of failing, then applies whatever is still pending. If the two carry different SQL for the same version, the second refuses with exit code 2 instead of skipping it.
- **Edits are caught.** If the part of a migration that `up` runs changes after it was applied, `up` refuses to run, names the file, and exits with code 2. The `-- migrate:down` part may still be edited, since a way back often needs fixing after the fact. Changes that only touch line endings (a checkout on Windows turns LF into CRLF) or add a UTF-8 byte order mark do not count as edits, and files saved that way apply normally.
- **Upgrading from schemashift 1.x.** Version 1 kept a `schema_version` table with the last version it applied (or no row at all, if it had applied none). The first time version 2 opens such a database, every migration up to and including that version is marked applied, so nothing runs twice. The old table is left alone.
- **Times are UTC.** `applied_at` is the UTC time, written as ISO 8601 with a `Z`, whatever time zone the machine is in.

Exit codes: 0 when it worked, 1 when a migration failed, 2 when schemashift refused (an edited migration, nothing to revert, a missing `-- migrate:down` part, duplicate versions, no migrations folder, or a `--db` file that is not a SQLite database).

## Development

```bash
python3 -m unittest discover -s tests
```
