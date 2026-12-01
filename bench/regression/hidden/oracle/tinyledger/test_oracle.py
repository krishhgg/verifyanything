"""The rules in tinyledger's README, checked against Decimal arithmetic written here."""
import os
import subprocess
import sys
import unittest
from decimal import ROUND_HALF_UP, Decimal

from tinyledger import add_tax, apply_discount, format_money, invoice_total, split, split_among, to_minor

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Currencies(unittest.TestCase):
    def test_iso_decimals(self):
        self.assertEqual(format_money(500, "JPY"), "500 JPY")
        self.assertEqual(format_money(1500, "KRW"), "1500 KRW")
        self.assertEqual(format_money(1234, "KWD"), "1.234 KWD")
        self.assertEqual(to_minor("500", "JPY"), 500)
        with self.assertRaises(ValueError):
            to_minor("5.5", "JPY")


class ToMinor(unittest.TestCase):
    def test_exact_for_every_cent(self):
        for cents in range(0, 10000):
            text = f"{cents // 100}.{cents % 100:02d}"
            self.assertEqual(to_minor(text, "USD"), cents, text)

    def test_rejects_extra_decimals(self):
        for text in ["1.239", "0.001", "12.345"]:
            with self.assertRaises(ValueError, msg=text):
                to_minor(text, "USD")


class Format(unittest.TestCase):
    def test_negative(self):
        self.assertEqual(format_money(-5, "USD"), "-0.05 USD")
        self.assertEqual(format_money(-1234, "EUR"), "-12.34 EUR")
        self.assertEqual(format_money(-500, "JPY"), "-500 JPY")

    def test_exact_for_huge_amounts(self):
        for minor in [2**60 + 7, 10**20 + 1, -(2**55) - 3]:
            sign = "-" if minor < 0 else ""
            whole, cents = divmod(abs(minor), 100)
            self.assertEqual(format_money(minor, "USD"), f"{sign}{whole}.{cents:02d} USD")


class Split(unittest.TestCase):
    def check(self, amount, n):
        parts = split(amount, n)
        self.assertEqual(len(parts), n)
        self.assertEqual(sum(parts), amount)
        self.assertLessEqual(max(parts) - min(parts), 1)
        self.assertEqual(parts, sorted(parts, reverse=True), f"larger parts first: {parts}")

    def test_examples(self):
        self.assertEqual(split(1000, 3), [334, 333, 333])
        self.assertEqual(split(-1000, 3), [-333, -333, -334])

    def test_many_amounts(self):
        for amount in range(-120, 121):
            for n in range(1, 8):
                self.check(amount, n)

    def test_split_among_is_ordered_and_the_same_every_run(self):
        code = "import json; from tinyledger import split_among; print(json.dumps(split_among(1000, ['ana', 'bo', 'cy', 'bo'])))"
        outputs = set()
        for seed in range(12):
            env = dict(os.environ, PYTHONHASHSEED=str(seed), PYTHONPATH=REPO)
            r = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, check=True)
            outputs.add(r.stdout.strip())
        self.assertEqual(outputs, {'{"ana": 334, "bo": 333, "cy": 333}'})


def half_up(x: Decimal) -> int:
    return int(x.quantize(Decimal(1), rounding=ROUND_HALF_UP))


class Discount(unittest.TestCase):
    def test_half_up_and_never_negative(self):
        for amount in range(0, 400):
            for percent in [0, 5, 10, 15, 25, 33, 50, 99, 100, 150]:
                want = max(0, half_up(Decimal(amount) * (100 - percent) / 100))
                self.assertEqual(apply_discount(amount, percent), want, (amount, percent))

    def test_examples(self):
        self.assertEqual(apply_discount(1999, 15), 1699)
        self.assertEqual(apply_discount(5, 50), 3)
        self.assertEqual(apply_discount(100, 150), 0)


class Tax(unittest.TestCase):
    def test_half_up(self):
        for amount in range(0, 2000, 7):
            for bp in [250, 825, 1000]:
                self.assertEqual(add_tax(amount, bp), amount + half_up(Decimal(amount) * bp / 10000))

    def test_invoice_rounds_once(self):
        self.assertEqual(invoice_total([(135, 3), (450, 1)], 0, 825), {"subtotal": 855, "discount": 0, "tax": 71, "total": 926})
        lines = [(199, 3), (1250, 1), (75, 4)]
        subtotal = 199 * 3 + 1250 + 75 * 4
        discounted = max(0, half_up(Decimal(subtotal) * 90 / 100))
        tax = half_up(Decimal(discounted) * 825 / 10000)
        self.assertEqual(invoice_total(lines, 10, 825), {"subtotal": subtotal, "discount": subtotal - discounted, "tax": tax, "total": discounted + tax})


if __name__ == "__main__":
    unittest.main()
