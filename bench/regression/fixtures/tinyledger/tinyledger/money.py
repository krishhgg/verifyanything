from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

CURRENCY_DECIMALS = {
    "USD": 2,
    "EUR": 2,
    "GBP": 2,
    "JPY": 0,
    "KRW": 0,
    "KWD": 3,
    "BHD": 3,
}


def _decimals(currency: str) -> int:
    try:
        return CURRENCY_DECIMALS[currency]
    except KeyError:
        raise ValueError(f"unknown currency {currency}") from None


def _half_up(value: Decimal) -> int:
    return int(value.quantize(Decimal(1), rounding=ROUND_HALF_UP))


def to_minor(amount: str, currency: str) -> int:
    """Parse a decimal string such as "12.34" into minor units."""
    places = _decimals(currency)
    try:
        value = Decimal(amount)
    except InvalidOperation:
        raise ValueError(f"not a number: {amount!r}") from None
    if not value.is_finite():
        raise ValueError(f"not a number: {amount!r}")
    if value.as_tuple().exponent < -places:
        raise ValueError(f"{amount} has more than {places} decimals for {currency}")
    return int(value.scaleb(places))


def format_money(minor: int, currency: str) -> str:
    """Format minor units as "<major>.<minor> <CODE>", with a leading "-" for negative amounts."""
    places = _decimals(currency)
    sign = "-" if minor < 0 else ""
    if places == 0:
        return f"{sign}{abs(minor)} {currency}"
    major, rest = divmod(abs(minor), 10**places)
    return f"{sign}{major}.{rest:0{places}d} {currency}"


def split(amount: int, parts: int) -> list[int]:
    """Split an amount into `parts` parts that differ by at most 1 and sum to the amount. Larger parts come first."""
    if parts < 1:
        raise ValueError("parts must be at least 1")
    base, extra = divmod(amount, parts)
    return [base + 1] * extra + [base] * (parts - extra)


def split_among(amount: int, names: list[str]) -> dict[str, int]:
    """Split an amount between named payees. The larger parts go to the names that come first."""
    unique = list(dict.fromkeys(names))
    return dict(zip(unique, split(amount, len(unique))))


def apply_discount(amount: int, percent: int) -> int:
    """Take `percent` off `amount`, rounding half up to a whole minor unit, never below 0."""
    if percent < 0:
        raise ValueError("percent must not be negative")
    return max(0, _half_up(Decimal(amount) * (100 - percent) / 100))


def add_tax(amount: int, rate_bp: int) -> int:
    """Add tax given in basis points (1/100 of a percent), rounding the tax half up."""
    return amount + _half_up(Decimal(amount) * rate_bp / 10000)


def invoice_total(lines: list[tuple[int, int]], discount_percent: int, rate_bp: int) -> dict[str, int]:
    """Total an invoice of (unit price, quantity) lines.

    The discount applies to the subtotal and the tax to the discounted subtotal. Each is rounded half up
    once, on the whole invoice, never per line.
    """
    subtotal = sum(price * qty for price, qty in lines)
    discounted = apply_discount(subtotal, discount_percent)
    tax = _half_up(Decimal(discounted) * rate_bp / 10000)
    return {"subtotal": subtotal, "discount": subtotal - discounted, "tax": tax, "total": discounted + tax}
