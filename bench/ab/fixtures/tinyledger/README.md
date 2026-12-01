# tinyledger

Money math for a billing service. Amounts are integers in the currency's minor unit (cents for USD, yen for JPY). No floats anywhere in the public API.

```python
from tinyledger import to_minor, format_money, split, apply_discount, add_tax

to_minor("12.34", "USD")        # 1234
format_money(1234, "USD")       # "12.34 USD"
format_money(-5, "USD")         # "-0.05 USD"
format_money(500, "JPY")        # "500 JPY"
split(1000, 3)                  # [334, 333, 333]
apply_discount(1999, 15)        # 1699
add_tax(1000, 825)              # 1083  (8.25% tax, 825 basis points)
```

## Rules

- Minor units per currency follow ISO 4217: USD, EUR, and GBP have 2 decimals, JPY and KRW have 0, and KWD and BHD have 3.
- `to_minor` rejects an amount with more decimals than the currency allows (`ValueError`).
- `format_money` prints the major amount with exactly the currency's decimals, a leading `-` for negative amounts, then a space and the currency code.
- `split(amount, n)` returns n parts that differ by at most 1 and sum exactly to `amount`. Larger parts come first.
- `apply_discount(amount, percent)` takes a percentage from 0 up, rounds the discounted amount half up to a whole minor unit, and never returns less than 0.
- `add_tax(amount, rate_bp)` adds tax in basis points, rounding the tax half up.

## Tests

`python3 -m unittest discover -s tests`
