"""Command line: python3 -m schemashift --db app.db --dir migrations <command>."""
import argparse
import json
import sqlite3
import sys

from . import core

USAGE = "python3 -m schemashift [--db FILE] [--dir FOLDER] {up,down,status,new} ..."


def main(argv=None):
    parser = argparse.ArgumentParser(prog="schemashift", usage=USAGE)
    parser.add_argument("--db", default="app.db", help="SQLite database file (default app.db)")
    parser.add_argument("--dir", default="migrations", help="migrations folder (default migrations)")
    sub = parser.add_subparsers(dest="command", required=True)
    p_up = sub.add_parser("up", help="apply pending migrations")
    p_up.add_argument("--to", type=int, help="stop after this version")
    sub.add_parser("down", help="revert the latest applied migration")
    p_status = sub.add_parser("status", help="list migrations and whether each is applied")
    p_status.add_argument("--json", action="store_true", help="print JSON for other tools")
    p_new = sub.add_parser("new", help="create the next migration file")
    p_new.add_argument("name")
    args = parser.parse_args(argv)

    try:
        if args.command == "up":
            core.up(args.db, args.dir, to=args.to)
        elif args.command == "down":
            core.down(args.db, args.dir)
        elif args.command == "status":
            rows = core.status(args.db, args.dir)
            if args.json:
                print(json.dumps(rows, indent=2))
            else:
                for r in rows:
                    mark = "x" if r["applied"] else " "
                    when = f"  applied {r['applied_at']}" if r["applied"] else ""
                    print(f"[{mark}] {r['file']}{when}")
        elif args.command == "new":
            print(core.new(args.dir, args.name))
    except core.MigrationFailed as e:
        print(f"schemashift: {e}", file=sys.stderr)
        return 1
    except core.Refused as e:
        print(f"schemashift: {e}", file=sys.stderr)
        return 2
    except sqlite3.DatabaseError as e:
        print(f"schemashift: cannot use {args.db}: {e}", file=sys.stderr)
        return 2
    return 0
