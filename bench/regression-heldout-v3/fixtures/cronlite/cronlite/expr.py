"""Cron expressions and when they run next."""
import re
from bisect import bisect_left, bisect_right
from datetime import datetime, time, timedelta, timezone

MONTH_NAMES = {n: i for i, n in enumerate(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], start=1)}
DAY_NAMES = {n: i for i, n in enumerate(["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"])}
MACROS = {
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
    "@monthly": "0 0 1 * *",
    "@weekly": "0 0 * * 0",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@hourly": "0 * * * *",
}
PART_RE = re.compile(r"^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:/(\d+))?$")


class CronError(ValueError):
    pass


def _parse_field(text, lo, hi, names, label):
    def value(token):
        if token.upper() in (names or {}):
            return names[token.upper()]
        if not token.isdigit():
            raise CronError(f"{label}: {token!r} is not a number")
        return int(token)

    values = set()
    for part in text.split(","):
        m = PART_RE.match(part)
        if not m:
            raise CronError(f"{label}: cannot read {part!r}")
        span, step = m.group(1), m.group(2)
        step = int(step) if step is not None else 1
        if step < 1:
            raise CronError(f"{label}: a step must be 1 or more")
        if span == "*":
            start, end = lo, hi
        elif "-" in span:
            a, b = span.split("-")
            start, end = value(a), value(b)
        else:
            start = value(span)
            end = hi if m.group(2) is not None else start
        if not (lo <= start <= hi and lo <= end <= hi):
            raise CronError(f"{label}: values must be from {lo} to {hi}")
        if start > end:
            raise CronError(f"{label}: range {span} runs backwards")
        values.update(range(start, end + 1, step))
    return values


class Cron:
    """A parsed expression: 5 fields (minute hour day month weekday), or 6 with seconds first."""

    def __init__(self, text):
        self.text = text
        source = MACROS.get(text.strip().lower(), text)
        fields = source.split()
        if len(fields) == 5:
            fields = ["0"] + fields
        if len(fields) != 6:
            raise CronError(f"{text!r}: expected 5 fields (minute hour day month weekday) or 6 with seconds first")
        sec, minute, hour, dom, month, dow = fields
        self.seconds = _parse_field(sec, 0, 59, None, "second")
        self.minutes = _parse_field(minute, 0, 59, None, "minute")
        self.hours = _parse_field(hour, 0, 23, None, "hour")
        self.doms = _parse_field(dom, 1, 31, None, "day of month")
        self.months = _parse_field(month, 1, 12, MONTH_NAMES, "month")
        # 0 and 7 are both Sunday.
        self.dows = {d % 7 for d in _parse_field(dow, 0, 7, DAY_NAMES, "day of week")}
        self.dom_any = dom == "*"
        self.dow_any = dow == "*"
        self.times = sorted((h, m, s) for h in self.hours for m in self.minutes for s in self.seconds)

    def day_matches(self, day):
        if day.month not in self.months:
            return False
        dom = day.day in self.doms
        dow = (day.weekday() + 1) % 7 in self.dows
        if self.dom_any and self.dow_any:
            return True
        if self.dom_any:
            return dow
        if self.dow_any:
            return dom
        # When both are restricted, either one is enough (as in classic cron).
        return dom or dow


def _exists(aware):
    back = aware.astimezone(timezone.utc).astimezone(aware.tzinfo)
    return back.replace(tzinfo=None) == aware.replace(tzinfo=None)


def _instants(naive, tz):
    """The moments a wall-clock time stands for in tz."""
    first = naive.replace(tzinfo=tz, fold=0)
    if _exists(first):
        # A time that happens twice (clocks going back) runs once, the first time.
        return [first]
    # A time skipped when clocks go forward runs once, right after the change.
    probe = naive.replace(second=0)
    while True:
        probe += timedelta(minutes=1)
        candidate = probe.replace(tzinfo=tz, fold=0)
        if _exists(candidate):
            return [candidate]


def next_after(cron, after, tz):
    """The first run strictly after `after` (an aware datetime), as an aware datetime in tz."""
    local = after.astimezone(tz)
    # Compare in UTC: Python compares two times in the same zone by wall clock and ignores fold.
    after_utc = after.astimezone(timezone.utc)
    floor = (local.hour, local.minute, local.second)
    for offset in range(0, 366 * 8):
        day = local.date() + timedelta(days=offset)
        if not cron.day_matches(day):
            continue
        first = bisect_left(cron.times, floor) if offset == 0 else 0
        for h, m, s in cron.times[first:]:
            for when in _instants(datetime(day.year, day.month, day.day, h, m, s), tz):
                if when.astimezone(timezone.utc) > after_utc:
                    return when
    raise CronError(f"{cron.text!r} never runs")


def _ambiguous(local):
    return local.replace(fold=0).utcoffset() != local.replace(fold=1).utcoffset()


def latest_between(cron, start, end, tz):
    """
    The latest run time t with start < t <= end, or None. It walks back from end, so a gap of days costs no
    more than a gap of seconds.
    """
    start_utc = start.astimezone(timezone.utc)
    end_utc = end.astimezone(timezone.utc)
    local = end.astimezone(tz)
    ceiling = (local.hour, local.minute, local.second)
    for offset in range(0, 366 * 8):
        day = local.date() - timedelta(days=offset)
        # A day that ended (with a day to spare for clock changes) before start holds nothing later than start.
        day_after = datetime.combine(day + timedelta(days=2), time(0), tzinfo=tz)
        if day_after.astimezone(timezone.utc) <= start_utc:
            return None
        if not cron.day_matches(day):
            continue
        last = bisect_right(cron.times, ceiling) if offset == 0 and not _ambiguous(local) else len(cron.times)
        for h, m, s in reversed(cron.times[:last]):
            for when in reversed(_instants(datetime(day.year, day.month, day.day, h, m, s), tz)):
                w = when.astimezone(timezone.utc)
                if w <= start_utc:
                    return None
                if w <= end_utc:
                    return when
    return None
