"""expense-clean INPUT [--out FILE] [--rejects FILE] [--currency USD] [--day-first] [--decimal-comma] [--strict]"""
import argparse
import os
import sys
import tempfile
from pathlib import Path

from .clean import MissingColumns, clean


def say(message):
    """The summary goes to stderr, so the cleaned CSV on stdout stays clean."""
    print(message, file=sys.stderr)


def write_output(path, text):
    """Writes to stdout for '-'. A file is written to a temporary name and renamed over the target."""
    if path == "-":
        sys.stdout.buffer.write(text.encode("utf-8"))
        sys.stdout.flush()
        return
    target = Path(path)
    fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        os.replace(tmp, target)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def read_input(path):
    data = sys.stdin.buffer.read() if path == "-" else Path(path).read_bytes()
    return data.decode("utf-8-sig")


def main(argv=None):
    p = argparse.ArgumentParser(prog="expense-clean", description="Clean a messy expense CSV.")
    p.add_argument("input", help="the CSV to clean, or - for stdin")
    p.add_argument("--out", default="-", help="where to write the clean CSV (default: stdout); may be the input file")
    p.add_argument("--rejects", help="also write rejected rows, with the reason, to this CSV")
    p.add_argument("--currency", default="USD", help="currency for rows that name none (default USD)")
    p.add_argument("--day-first", action="store_true", help="read 03/04/2026 as 3 April, not March 4")
    p.add_argument("--decimal-comma", action="store_true", help="read 1.234,50 as one thousand two hundred thirty-four and a half")
    p.add_argument("--strict", action="store_true", help="exit 1 if any row was rejected")
    args = p.parse_args(argv)

    try:
        text = read_input(args.input)
    except FileNotFoundError:
        say(f"expense-clean: {args.input} not found")
        return 2
    except UnicodeDecodeError:
        say(f"expense-clean: {args.input} is not UTF-8 text")
        return 2
    except OSError as err:
        say(f"expense-clean: cannot read {args.input}: {err.strerror}")
        return 2
    try:
        result = clean(text, currency=args.currency.upper(), day_first=args.day_first, decimal_comma=args.decimal_comma)
    except MissingColumns as err:
        say(f"expense-clean: {err}")
        return 2
    try:
        write_output(args.out, result.csv())
        if args.rejects:
            write_output(args.rejects, result.rejects_csv())
    except OSError as err:
        say(f"expense-clean: cannot write {err.filename}: {err.strerror}")
        return 2

    dup = "duplicate" if result.duplicates == 1 else "duplicates"
    say(f"read {result.read} rows: {len(result.rows)} written, {result.duplicates} {dup} dropped, {len(result.rejects)} rejected")
    for line, reason, _ in result.rejects[:20]:
        say(f"  line {line}: {reason}")
    if len(result.rejects) > 20:
        say(f"  ... and {len(result.rejects) - 20} more")
    say("totals:")
    for t in result.total_lines():
        say(f"  {t}")
    return 1 if args.strict and result.rejects else 0


def run():
    sys.exit(main())
