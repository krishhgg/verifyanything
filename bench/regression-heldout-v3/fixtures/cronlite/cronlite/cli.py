"""Command line: cronlite next ... | cronlite run jobs.toml."""
import argparse
import signal
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .daemon import AlreadyRunning, ConfigError, Scheduler, local_zone
from .expr import Cron, CronError, next_after


def main(argv=None):
    parser = argparse.ArgumentParser(prog="cronlite")
    sub = parser.add_subparsers(dest="command", required=True)
    p_next = sub.add_parser("next", help="print the next run times of a schedule")
    p_next.add_argument("schedule")
    p_next.add_argument("--tz", help="IANA time zone (default: the machine's)")
    p_next.add_argument("--after", help="start from this ISO 8601 time (default: now)")
    p_next.add_argument("-n", type=int, default=5, help="how many times to print (default 5)")
    p_run = sub.add_parser("run", help="run the jobs in a jobs file until stopped")
    p_run.add_argument("jobs")
    p_run.add_argument("--state", help="state file (default: cronlite.state.json next to the jobs file)")
    p_run.add_argument("--log", help="log file (default: cronlite.log next to the jobs file)")
    args = parser.parse_args(argv)

    if args.command == "next":
        try:
            tz = ZoneInfo(args.tz) if args.tz else local_zone()
        except (ZoneInfoNotFoundError, ValueError):
            print(f"cronlite: unknown time zone {args.tz!r}", file=sys.stderr)
            return 2
        try:
            cron = Cron(args.schedule)
            t = datetime.fromisoformat(args.after) if args.after else datetime.now(timezone.utc)
            if t.tzinfo is None:
                t = t.replace(tzinfo=tz)
            for _ in range(args.n):
                t = next_after(cron, t, tz)
                print(t.isoformat(timespec="seconds"))
        except (CronError, ValueError) as e:
            print(f"cronlite: {e}", file=sys.stderr)
            return 2
        return 0

    try:
        scheduler = Scheduler(args.jobs, args.state, args.log, out=lambda m: print(m, flush=True))
    except (ConfigError, CronError) as e:
        print(f"cronlite: {e}", file=sys.stderr)
        return 2
    except AlreadyRunning as e:
        print(f"cronlite: {e}", file=sys.stderr)
        return 3
    signal.signal(signal.SIGTERM, scheduler.stop)
    signal.signal(signal.SIGINT, scheduler.stop)
    scheduler.run()
    return 0
