import unittest
from datetime import datetime, timezone

from cronlite.expr import Cron, CronError, next_after

UTC = timezone.utc


def upcoming(expr, after, n=3):
    cron = Cron(expr)
    t = datetime.fromisoformat(after)
    out = []
    for _ in range(n):
        t = next_after(cron, t, UTC)
        out.append(t.isoformat())
    return out


class NextAfterTest(unittest.TestCase):
    def test_every_quarter_hour(self):
        self.assertEqual(upcoming("*/15 * * * *", "2026-06-01T10:07:00+00:00"), ["2026-06-01T10:15:00+00:00", "2026-06-01T10:30:00+00:00", "2026-06-01T10:45:00+00:00"])

    def test_weekdays_by_name(self):
        # 2026-06-05 is a Friday.
        self.assertEqual(upcoming("0 9 * * MON-FRI", "2026-06-05T12:00:00+00:00", 2), ["2026-06-08T09:00:00+00:00", "2026-06-09T09:00:00+00:00"])

    def test_daily_macro(self):
        self.assertEqual(upcoming("@daily", "2026-06-01T10:00:00+00:00", 1), ["2026-06-02T00:00:00+00:00"])

    def test_seconds_field(self):
        self.assertEqual(upcoming("*/20 * * * * *", "2026-06-01T10:00:05+00:00", 2), ["2026-06-01T10:00:20+00:00", "2026-06-01T10:00:40+00:00"])

    def test_bad_expressions(self):
        for bad in ["* * *", "61 * * * *", "* * * * * * *", "5-1 * * * *"]:
            with self.assertRaises(CronError):
                Cron(bad)


if __name__ == "__main__":
    unittest.main()
