"""Buckets in SQLite, so several server threads (or processes) share them and they survive a restart."""
import sqlite3
import threading
from pathlib import Path

from .bucket import decide, refill

SCHEMA = """
CREATE TABLE IF NOT EXISTS buckets (
  key TEXT PRIMARY KEY,
  tokens REAL NOT NULL,
  updated REAL NOT NULL
)
"""


class Store:
    def __init__(self, path, clock):
        self.path = path
        self.clock = clock
        self.local = threading.local()
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as conn:
            conn.execute(SCHEMA)

    def _conn(self):
        conn = getattr(self.local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.path, timeout=10, isolation_level=None)
            conn.execute("PRAGMA journal_mode=WAL")
            self.local.conn = conn
        return conn

    def _read(self, conn, key, capacity, refill_per_sec, now):
        row = conn.execute("SELECT tokens, updated FROM buckets WHERE key = ?", (key,)).fetchone()
        if row is None:
            return float(capacity)
        return refill(row[0], row[1], now, capacity, refill_per_sec)

    def take(self, key, cost, capacity, refill_per_sec):
        """Charges `cost` tokens if they are there. Returns (allowed, tokens left, retry after seconds)."""
        conn = self._conn()
        # IMMEDIATE takes the write lock before reading, so two requests for one key never both spend the same tokens.
        conn.execute("BEGIN IMMEDIATE")
        try:
            now = self.clock()
            tokens = self._read(conn, key, capacity, refill_per_sec, now)
            allowed, left, retry_after = decide(tokens, cost, refill_per_sec)
            conn.execute(
                "INSERT INTO buckets (key, tokens, updated) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET tokens = excluded.tokens, updated = excluded.updated",
                (key, left, now),
            )
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        return allowed, left, retry_after

    def peek(self, key, capacity, refill_per_sec):
        """Tokens available now, without spending any."""
        return self._read(self._conn(), key, capacity, refill_per_sec, self.clock())

    def reset(self, key):
        self._conn().execute("DELETE FROM buckets WHERE key = ?", (key,))
