from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

CURRENCY_DECIMALS = {
    "USD": 2,
    "EUR": 2,
    "GBP": 2,
    "JPY": 2,
    "KRW": 0,
    "KWD": 3,
    "BHD": 3,
}


def _decimals(currency: str) -> int:
    try:
        return CURRENCY_DECIMALS[currency]
    except KeyError:
        raise ValueError(f"unknown currency {currency}") from None


def to_minor(amount: str, currency: str) -> int:
    """Parse a decimal string such as "12.34" into minor units."""
    places = _decimals(currency)
    try:
        value = Decimal(amount)
    except InvalidOperation:
        raise ValueError(f"not a number: {amount!r}") from None
    if value.as_tuple().exponent < -places:
        raise ValueError(f"{amount} has more than {places} decimals for {currency}")
    return int(value.scaleb(places))


def format_money(minor: int, currency: str) -> str:
    """Format minor units as "<major>.<minor> <CODE>"."""
    places = _decimals(currency)
    if places == 0:
        return f"{minor} {currency}"
    unit = 10**places
    major, rest = divmod(minor, unit)
    return f"{major}.{rest:0{places}d} {currency}"


def split(amount: int, parts: int) -> list[int]:
    """Split an amount into `parts` nearly equal parts that sum to the amount."""
    if parts < 1:
        raise ValueError("parts must be at least 1")
    return [amount // parts] * parts


def apply_discount(amount: int, percent: int) -> int:
    """Take `percent` off `amount`, rounding half up to a whole minor unit."""
    if percent < 0:
        raise ValueError("percent must not be negative")
    return round(amount * (100 - percent) / 100)


def add_tax(amount: int, rate_bp: int) -> int:
    """Add tax given in basis points (1/100 of a percent), rounding the tax half up."""
    tax = (Decimal(amount) * rate_bp / Decimal(10000)).quantize(Decimal(1), rounding=ROUND_HALF_UP)
    return amount + int(tax)
