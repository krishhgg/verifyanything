"""Turns a messy expense CSV into clean rows, rejects with reasons, and monthly totals."""
import csv
import io
import re
from decimal import Decimal

from .dates import parse_date
from .money import MINOR, Reject, format_amount, parse_amount

REQUIRED = ("date", "description", "amount")
OUTPUT_HEADER = ["date", "description", "amount", "currency"]


class MissingColumns(Exception):
    pass


class Result:
    def __init__(self):
        self.read = 0
        self.rows = []
        self.rejects = []
        self.duplicates = 0
        self.totals = {}

    def csv(self):
        out = io.StringIO()
        w = csv.writer(out, lineterminator="\n")
        w.writerow(OUTPUT_HEADER)
        w.writerows(self.rows)
        return out.getvalue()

    def rejects_csv(self):
        out = io.StringIO()
        w = csv.writer(out, lineterminator="\n")
        w.writerow(["line", "reason", "row"])
        w.writerows(self.rejects)
        return out.getvalue()

    def total_lines(self):
        """'2026-03 USD 1234.50' per month and currency, in order."""
        return [f"{month} {cur} {format_amount(total, cur)}" for (month, cur), total in sorted(self.totals.items())]


def _columns(header):
    """Column index per name. Names match ignoring case and surrounding spaces."""
    names = [h.strip().lower() for h in header]
    missing = [c for c in REQUIRED if c not in names]
    if missing:
        raise MissingColumns(f"the header has no {', '.join(missing)} column (found: {', '.join(header)})")
    return {c: names.index(c) for c in (*REQUIRED, "currency") if c in names}


def clean(text, currency="USD", day_first=False, decimal_comma=False):
    result = Result()
    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if header is None:
        raise MissingColumns("the file is empty")
    cols = _columns(header)
    rows = []
    for record in reader:
        if not any(cell.strip() for cell in record):
            continue
        result.read += 1
        line = reader.line_num
        try:
            # Exports often drop trailing empty cells: missing cells count as empty.
            record = record + [""] * (len(header) - len(record))
            code = record[cols["currency"]].strip().upper() if "currency" in cols else ""
            amount, code = parse_amount(record[cols["amount"]], code or None, decimal_comma, default=currency)
            code = code or currency
            if code not in MINOR:
                raise Reject(f"unknown currency {code!r}")
            day = parse_date(record[cols["date"]], day_first)
            description = re.sub(r"\s+", " ", record[cols["description"]]).strip()
            rows.append((day, description, format_amount(amount, code), code))
        except Reject as err:
            result.rejects.append([line, str(err), ",".join(record)])
    # Exact duplicates go; the first one stays. Then oldest first, with rows of one date in the order they came.
    unique = list(dict.fromkeys(rows))
    result.duplicates = len(rows) - len(unique)
    unique.sort(key=lambda r: r[0])
    result.rows = unique
    for day, _, amount, code in unique:
        key = (day[:7], code)
        result.totals[key] = result.totals.get(key, Decimal(0)) + Decimal(amount)
    return result
