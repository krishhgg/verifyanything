"""Dates in the formats bank and card exports use, turned into YYYY-MM-DD."""
import re
from datetime import date, datetime

from .money import Reject

_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
MONTHS = {**{n: i for i, n in enumerate(_NAMES, 1)}, **{n[:3]: i for i, n in enumerate(_NAMES, 1)}, "sept": 9}


def _make(year, month, day):
    try:
        return date(year, month, day)
    except ValueError:
        raise Reject(f"no such date: {year:04d}-{month:02d}-{day:02d}")


def _month(name):
    m = MONTHS.get(name.lower().rstrip("."))
    if m is None:
        raise Reject(f"unknown month {name!r}")
    return m


def parse_date(text, day_first=False):
    """Returns the ISO date. Slash dates are month first unless day_first."""
    s = text.strip()
    if m := re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", s):
        return _make(int(m[1]), int(m[2]), int(m[3])).isoformat()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?", s):
        try:
            stamp = datetime.fromisoformat(s.replace("Z", "+00:00"))
        except ValueError:
            raise Reject(f"no such date: {s!r}")
        # The calendar date as written, whatever the offset: a 23:30 card payment in New York is that day's spending.
        return stamp.date().isoformat()
    if m := re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d+)", s):
        if len(m[3]) != 4:
            raise Reject(f"two-digit years are ambiguous: {s!r}")
        a, b = int(m[1]), int(m[2])
        month, day = (b, a) if day_first else (a, b)
        return _make(int(m[3]), month, day).isoformat()
    if m := re.fullmatch(r"(\d{1,2}) ([A-Za-z]+\.?) (\d{4})", s):
        return _make(int(m[3]), _month(m[2]), int(m[1])).isoformat()
    if m := re.fullmatch(r"([A-Za-z]+\.?) (\d{1,2}),? (\d{4})", s):
        return _make(int(m[3]), _month(m[1]), int(m[2])).isoformat()
    raise Reject(f"unrecognised date: {s!r}")
