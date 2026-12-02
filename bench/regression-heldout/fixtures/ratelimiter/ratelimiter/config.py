"""Settings, read once from the environment at start."""
import os
from pathlib import Path

DEFAULT_DB = Path(__file__).resolve().parent.parent / "data" / "limits.db"


def _number(name, default, kind):
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = kind(raw)
    except ValueError:
        raise SystemExit(f"{name} must be a number, got {raw!r}")
    if value <= 0:
        raise SystemExit(f"{name} must be above 0, got {raw!r}")
    return value


class Settings:
    def __init__(self):
        self.port = _number("PORT", 4340, int)
        self.db = os.environ.get("RL_DB") or str(DEFAULT_DB)
        # The free plan. Keys that start with "pro_" get the pro plan below.
        self.capacity = _number("RL_CAPACITY", 10, int)
        self.refill_per_sec = _number("RL_REFILL_PER_SEC", 1.0, float)
        self.pro_capacity = _number("RL_PRO_CAPACITY", 100, int)
        self.pro_refill_per_sec = _number("RL_PRO_REFILL_PER_SEC", 20.0, float)

    def plan_for(self, key):
        """(name, capacity, refill per second) for an API key."""
        if key.startswith("pro_"):
            return ("pro", self.pro_capacity, self.pro_refill_per_sec)
        return ("free", self.capacity, self.refill_per_sec)
