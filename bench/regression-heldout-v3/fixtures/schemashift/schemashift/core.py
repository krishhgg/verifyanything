"""Finding, checking, applying, and reverting migrations."""
import hashlib
import os
import re
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone

from .sqlsplit import split_statements

FILE_RE = re.compile(r"^(\d+)_([A-Za-z0-9][A-Za-z0-9_\-]*)\.sql$")
DOWN_LINE = re.compile(r"[ \t]*--[ \t]*migrate:down[ \t]*(?:\r?\n|$)", re.IGNORECASE)
TABLE = "schemashift_migrations"
LEGACY_TABLE = "schema_version"
BUSY_TIMEOUT_S = 30


class Refused(Exception):
    """schemashift will not go ahead: exit code 2."""


class MigrationFailed(Exception):
    """A migration's SQL failed and was rolled back: exit code 1."""

    def __init__(self, migration, error):
        super().__init__(f"{migration.filename} failed: {error}. Nothing from it was applied.")
        self.migration = migration


@dataclass
class Migration:
    version: int
    name: str
    filename: str
    up: str
    down: str | None
    checksum: str


def split_down(text):
    """
    The up part and the down part (None if there is none). The down part starts after the first line that reads
    -- migrate:down outside any string or /* */ comment.
    """
    i, n, state, line_start = 0, len(text), None, True
    while i < n:
        if line_start and state is None:
            m = DOWN_LINE.match(text, i)
            if m:
                return text[:i], text[m.end():]
        c = text[i]
        line_start = c == "\n"
        if state is None:
            if c in "'\"":
                state = c
            elif text.startswith("/*", i):
                state, i = "/*", i + 1
            elif text.startswith("--", i):
                end = text.find("\n", i)
                if end == -1:
                    break
                i = end
                continue
        elif state == "/*":
            if text.startswith("*/", i):
                state, i = None, i + 1
        elif c == state:
            if text.startswith(state * 2, i):
                i += 1
            else:
                state = None
        i += 1
    return text, None


def read_migration(path):
    filename = os.path.basename(path)
    m = FILE_RE.match(filename)
    # utf-8-sig drops the byte order mark some Windows editors add; text mode turns CRLF into LF.
    with open(path, encoding="utf-8-sig") as f:
        text = f.read()
    up, down = split_down(text)
    checksum = hashlib.sha256(up.encode("utf-8")).hexdigest()
    return Migration(int(m.group(1)), m.group(2), filename, up, down, checksum)


def discover(directory):
    """Every migration in the folder, in version order: 9_x.sql runs before 10_y.sql."""
    if not os.path.isdir(directory):
        raise Refused(f"no migrations folder at {directory}")
    found = []
    for filename in os.listdir(directory):
        if FILE_RE.match(filename):
            found.append(read_migration(os.path.join(directory, filename)))
    found.sort(key=lambda m: m.version)
    seen = {}
    for m in found:
        if m.version in seen:
            raise Refused(f"{seen[m.version]} and {m.filename} have the same version {m.version}")
        seen[m.version] = m.filename
    return found


def now_utc():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def connect(db_path):
    conn = sqlite3.connect(db_path, timeout=BUSY_TIMEOUT_S, isolation_level=None)
    return conn


def _table_exists(conn, name):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def ensure_table(conn, migrations):
    """Creates the tracking table. A database from schemashift 1.x is upgraded on the way."""
    if _table_exists(conn, TABLE):
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        if not _table_exists(conn, TABLE):
            conn.execute(f"CREATE TABLE {TABLE} (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)")
            if _table_exists(conn, LEGACY_TABLE):
                row = conn.execute(f"SELECT max(version) FROM {LEGACY_TABLE}").fetchone()
                legacy = row[0] if row and row[0] is not None else 0
                # 1.x stored the version it had applied last: everything up to it is done.
                for m in migrations:
                    if m.version <= legacy:
                        conn.execute(f"INSERT INTO {TABLE} VALUES (?, ?, ?, ?)", (m.version, m.name, m.checksum, now_utc()))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise


def applied(conn):
    return {row[0]: {"name": row[1], "checksum": row[2], "applied_at": row[3]} for row in conn.execute(f"SELECT version, name, checksum, applied_at FROM {TABLE}")}


def check_unchanged(migrations, done):
    for m in migrations:
        if m.version in done and done[m.version]["checksum"] != m.checksum:
            raise Refused(f"{m.filename} was changed after it was applied. Put it back, or add a new migration instead.")


def up(db_path, directory, to=None, log=print):
    """Applies pending migrations in order, each in its own transaction. Returns the files applied."""
    migrations = discover(directory)
    conn = connect(db_path)
    try:
        ensure_table(conn, migrations)
        done = applied(conn)
        check_unchanged(migrations, done)
        ran = []
        for m in migrations:
            if m.version in done or (to is not None and m.version > to):
                continue
            conn.execute("BEGIN IMMEDIATE")
            try:
                # Another deploy may have applied it while we waited for the lock.
                row = conn.execute(f"SELECT checksum FROM {TABLE} WHERE version = ?", (m.version,)).fetchone()
                if row:
                    conn.execute("ROLLBACK")
                    if row[0] != m.checksum:
                        raise Refused(f"{m.filename} was applied meanwhile by another deploy with different SQL")
                    continue
                for statement in split_statements(m.up):
                    conn.execute(statement)
                conn.execute(f"INSERT INTO {TABLE} VALUES (?, ?, ?, ?)", (m.version, m.name, m.checksum, now_utc()))
                conn.execute("COMMIT")
            except sqlite3.Error as e:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise MigrationFailed(m, e) from e
            log(f"applied {m.filename}")
            ran.append(m.filename)
        if not ran:
            log("nothing to apply")
        return ran
    finally:
        conn.close()


def down(db_path, directory, log=print):
    """Reverts the latest applied migration with its -- migrate:down section."""
    migrations = {m.version: m for m in discover(directory)}
    conn = connect(db_path)
    try:
        ensure_table(conn, list(migrations.values()))
        row = conn.execute(f"SELECT version, name FROM {TABLE} ORDER BY version DESC LIMIT 1").fetchone()
        if row is None:
            raise Refused("nothing to revert: no migration is applied")
        m = migrations.get(row[0])
        if m is None:
            raise Refused(f"migration {row[0]} ({row[1]}) is applied but its file is gone")
        if m.down is None or not split_statements(m.down):
            raise Refused(f"{m.filename} has no -- migrate:down section")
        conn.execute("BEGIN IMMEDIATE")
        try:
            for statement in split_statements(m.down):
                conn.execute(statement)
            conn.execute(f"DELETE FROM {TABLE} WHERE version = ?", (m.version,))
            conn.execute("COMMIT")
        except sqlite3.Error as e:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise MigrationFailed(m, e) from e
        log(f"reverted {m.filename}")
        return m.filename
    finally:
        conn.close()


def status(db_path, directory):
    migrations = discover(directory)
    conn = connect(db_path)
    try:
        ensure_table(conn, migrations)
        done = applied(conn)
    finally:
        conn.close()
    return [
        {"version": m.version, "name": m.name, "file": m.filename, "applied": m.version in done, "applied_at": done.get(m.version, {}).get("applied_at")}
        for m in migrations
    ]


def new(directory, name):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_\-]*", name):
        raise Refused("a migration name uses letters, digits, _ and -")
    os.makedirs(directory, exist_ok=True)
    versions = [int(FILE_RE.match(f).group(1)) for f in os.listdir(directory) if FILE_RE.match(f)]
    version = max(versions, default=0) + 1
    path = os.path.join(directory, f"{version:04d}_{name}.sql")
    with open(path, "x", encoding="utf-8") as f:
        f.write("-- Write the change here.\n\n-- migrate:down\n-- Write how to undo it here.\n")
    return path
