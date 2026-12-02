"""Token bucket arithmetic. Pure functions: the caller supplies the time."""
import math


def refill(tokens, last, now, capacity, refill_per_sec):
    """Tokens in the bucket at `now`, given `tokens` at `last`. Never more than the capacity."""
    elapsed = max(0.0, now - last)
    return min(float(capacity), tokens + elapsed * refill_per_sec)


def decide(tokens, cost, refill_per_sec):
    """Whether a request of `cost` fits in `tokens`.

    Returns (allowed, tokens after, seconds to wait before it would fit). A denied request costs nothing.
    """
    if tokens >= cost:
        return True, tokens - cost, 0
    wait = (cost - tokens) / refill_per_sec
    return False, tokens, max(1, math.ceil(wait))
