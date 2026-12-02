import os
import tempfile
import unittest

from ratelimiter.bucket import decide, refill
from ratelimiter.store import Store


class BucketTest(unittest.TestCase):
    def test_refill_adds_tokens_over_time(self):
        self.assertEqual(refill(0, 100.0, 102.0, 10, 1.5), 3.0)

    def test_a_request_that_fits_is_charged(self):
        self.assertEqual(decide(5.0, 2, 1.0), (True, 3.0, 0))

    def test_a_request_that_does_not_fit_waits(self):
        allowed, left, wait = decide(0.5, 1, 1.0)
        self.assertFalse(allowed)
        self.assertEqual(wait, 1)


class StoreTest(unittest.TestCase):
    def test_a_new_key_starts_full_and_runs_out(self):
        with tempfile.TemporaryDirectory() as d:
            now = [1000.0]
            store = Store(os.path.join(d, "t.db"), clock=lambda: now[0])
            results = [store.take("k", 1, 3, 1.0)[0] for _ in range(4)]
            self.assertEqual(results, [True, True, True, False])


if __name__ == "__main__":
    unittest.main()
