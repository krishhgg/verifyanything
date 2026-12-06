"""Splits a SQL script into single statements, the way SQLite reads them."""
import sqlite3


def _has_code(text):
    """True when text holds something other than whitespace and comments."""
    for line in text.splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("--"):
            return True
    return False


def split_statements(sql):
    """Statements in order. Semicolons inside strings, comments, and trigger bodies stay where they are."""
    statements = []
    buf = ""
    pieces = sql.split(";")
    for i, piece in enumerate(pieces):
        buf += piece
        if i < len(pieces) - 1:
            buf += ";"
            if not sqlite3.complete_statement(buf):
                continue
        if _has_code(buf):
            statements.append(buf.strip())
        buf = ""
    return statements
