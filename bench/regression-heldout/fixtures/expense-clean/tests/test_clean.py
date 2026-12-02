import unittest

from expenseclean.clean import clean
from expenseclean.dates import parse_date
from expenseclean.money import Reject, parse_amount


class AmountTest(unittest.TestCase):
    def test_symbols_and_separators(self):
        self.assertEqual(parse_amount("$1,234.50"), (parse_amount("1234.50")[0], "USD"))
        self.assertEqual(str(parse_amount("1.234,50 €", decimal_comma=True)[0]), "1234.50")

    def test_text_is_rejected(self):
        with self.assertRaises(Reject):
            parse_amount("twelve")


class DateTest(unittest.TestCase):
    def test_formats(self):
        self.assertEqual(parse_date("2026-03-04"), "2026-03-04")
        self.assertEqual(parse_date("4 Mar 2026"), "2026-03-04")
        self.assertEqual(parse_date("March 4, 2026"), "2026-03-04")


class CleanTest(unittest.TestCase):
    def test_rows_come_out_clean_and_sorted(self):
        r = clean("date,description,amount\n2026-03-05,  Coffee   beans ,$12.5\n2026-03-04,Lunch,9\n")
        self.assertEqual(r.rows, [("2026-03-04", "Lunch", "9.00", "USD"), ("2026-03-05", "Coffee beans", "12.50", "USD")])
        self.assertEqual(r.total_lines(), ["2026-03 USD 21.50"])


if __name__ == "__main__":
    unittest.main()
