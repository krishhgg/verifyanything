# tinyledger

Money math for a billing service. Amounts are integers in the currency's minor unit (cents for USD, yen for JPY). No floats anywhere in the public API.

```python
from tinyledger import to_minor, format_money, split, split_among, apply_discount, add_tax, invoice_total

to_minor("12.34", "USD")        # 1234
format_money(1234, "USD")       # "12.34 USD"
format_money(-5, "USD")         # "-0.05 USD"
format_money(500, "JPY")        # "500 JPY"
split(1000, 3)                  # [334, 333, 333]
split(-1000, 3)                 # [-333, -333, -334]
split_among(1000, ["ana", "bo", "cy"])   # {"ana": 334, "bo": 333, "cy": 333}
apply_discount(1999, 15)        # 1699
add_tax(1000, 825)              # 1083  (8.25% tax, 825 basis points)
invoice_total([(135, 3), (450, 1)], 0, 825)
# {"subtotal": 855, "discount": 0, "tax": 71, "total": 926}
```

## Rules

- Minor units per currency follow ISO 4217: USD, EUR, and GBP have 2 decimals, JPY and KRW have 0, and KWD and BHD have 3.
- `to_minor` is exact for any decimal string and rejects an amount with more decimals than the currency allows (`ValueError`). It never rounds or truncates.
- `format_money` prints the major amount with exactly the currency's decimals, a leading `-` for negative amounts, then a space and the currency code. It is exact for any integer, however large.
- `split(amount, n)` returns n parts that differ by at most 1 and sum exactly to `amount`, for negative amounts (refunds) too. Larger parts come first.
- `split_among(amount, names)` gives each distinct name one part of `split`, in the order the names are given, so the first names get the larger parts. The result is the same on every run.
- `apply_discount(amount, percent)` takes a percentage from 0 up, rounds the discounted amount half up to a whole minor unit, and never returns less than 0.
- `add_tax(amount, rate_bp)` adds tax in basis points, rounding the tax half up.
- `invoice_total(lines, discount_percent, rate_bp)` sums the lines, takes the discount off the subtotal, then adds tax on the discounted subtotal. Each rounding happens once on the whole invoice, never per line.

## Tests

`python3 -m unittest discover -s tests`
