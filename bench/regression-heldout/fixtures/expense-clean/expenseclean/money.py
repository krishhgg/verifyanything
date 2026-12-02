"""Amounts as exact decimals. Never floats."""
import re
from decimal import Decimal, localcontext

# Digits after the decimal point for each currency (ISO 4217).
MINOR = {"USD": 2, "EUR": 2, "GBP": 2, "JPY": 0}
SYMBOLS = {"$": "USD", "€": "EUR", "£": "GBP", "¥": "JPY"}


class Reject(Exception):
    """A row that cannot be cleaned. The message says why."""


def parse_amount(text, currency=None, decimal_comma=False, default=None):
    """Parses '$1,234.50', '(45.00)', '-12', '¥1,200', or '1.234,50' (with decimal_comma).

    `currency` is the row's currency column, if any; `default` is used when neither it nor a symbol names one.
    Returns (Decimal, currency code); the code is None only when nothing names a currency.
    """
    s = text.strip()
    if not s:
        raise Reject("empty amount")
    negative = False
    if s.startswith("(") and s.endswith(")"):
        negative = True
        s = s[1:-1].strip()
    if s.startswith("-"):
        negative = True
        s = s[1:].strip()
    symbol = None
    if s and s[0] in SYMBOLS:
        symbol, s = SYMBOLS[s[0]], s[1:].strip()
    elif s and s[-1] in SYMBOLS:
        symbol, s = SYMBOLS[s[-1]], s[:-1].strip()
    if s.startswith("-") and not negative:
        negative = True
        s = s[1:].strip()
    thousands, point = (".", ",") if decimal_comma else (",", ".")
    whole, has_point, fraction = s.partition(point)
    # Separators must group digits in threes: "1,234" is a number, "1,23" is a decimal read the wrong way.
    if (thousands in whole or " " in whole) and not re.fullmatch(rf"\d{{1,3}}([{re.escape(thousands)} ]\d{{3}})+", whole):
        raise Reject(f"unclear amount, check --decimal-comma: {text.strip()!r}")
    s = whole.replace(thousands, "").replace(" ", "") + ("." + fraction if has_point else "")
    if not re.fullmatch(r"\d+(\.\d+)?", s):
        raise Reject(f"not an amount: {text.strip()!r}")
    if currency and symbol and currency != symbol:
        raise Reject(f"the amount's symbol says {symbol} but the currency column says {currency}")
    code = currency or symbol or default
    value = Decimal(s)
    if code is not None:
        if code not in MINOR:
            raise Reject(f"unknown currency {code!r}")
        if -value.as_tuple().exponent > MINOR[code]:
            raise Reject(f"too many decimals for {code}: {text.strip()!r}")
    if negative and value != 0:
        value = -value
    return value, code


def format_amount(value, currency):
    """'1234.50' for USD, '1200' for JPY: exactly the currency's decimals."""
    with localcontext() as ctx:
        ctx.prec = 100
        return f"{value.quantize(Decimal(1).scaleb(-MINOR[currency])):f}"
