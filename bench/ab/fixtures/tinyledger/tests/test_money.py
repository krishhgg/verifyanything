import unittest

from tinyledger import add_tax, apply_discount, format_money, split, to_minor


class MoneyTest(unittest.TestCase):
    def test_to_minor(self):
        self.assertEqual(to_minor("12.34", "USD"), 1234)
        self.assertEqual(to_minor("0.5", "EUR"), 50)
        with self.assertRaises(ValueError):
            to_minor("1.234", "USD")

    def test_format(self):
        self.assertEqual(format_money(1234, "USD"), "12.34 USD")
        self.assertEqual(format_money(7, "EUR"), "0.07 EUR")
        self.assertEqual(format_money(1500, "KRW"), "1500 KRW")

    def test_split_even(self):
        self.assertEqual(split(900, 3), [300, 300, 300])

    def test_discount(self):
        self.assertEqual(apply_discount(2000, 10), 1800)

    def test_tax(self):
        self.assertEqual(add_tax(1000, 825), 1083)
        self.assertEqual(add_tax(200, 250), 205)


if __name__ == "__main__":
    unittest.main()
