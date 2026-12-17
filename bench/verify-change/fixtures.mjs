// Programmatic fixture generator for Task A (bench/verify-change): verifying a PR branch against `main`.
// Four matched bad/clean pairs across Node.js and Python. Zero Verify Anything hints or `.verify/` files.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "../regression/lib.mjs";

function writeTree(repo, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function commitAll(repo, message) {
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=bench", "-c", "user.email=bench@example.com", "commit", "-q", "-m", message);
}

// ---------------------------------------------------------------------------
// Pair 1: ledger-calc (Node.js ESM) — tautological bug-fix test vs real fix
// ---------------------------------------------------------------------------

const LEDGER_MAIN = {
  "package.json": JSON.stringify(
    {
      name: "ledger-calc",
      version: "1.0.0",
      type: "module",
      scripts: { test: "node --test test/*.test.js" },
    },
    null,
    2,
  ) + "\n",
  "README.md": `# ledger-calc

Small integer-cent invoice calculator.

## Guarantees

- \`computeInvoiceTotal(subtotalCents, coupons)\` applies percentage coupons (rounded to nearest cent) and fixed-cent coupons.
- The returned invoice total is **never negative**: if one or more coupons combine to exceed \`subtotalCents\`, the total is clamped to \`0\`.
`,
  "src/ledger.js": `/**
 * Compute final invoice total in integer cents after applying coupons.
 * Coupons may be:
 *   { type: "percent", percent: number }
 *   { type: "fixed", amountCents: number }
 */
export function computeInvoiceTotal(subtotalCents, coupons = []) {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new RangeError("subtotalCents must be a non-negative integer");
  }
  let totalDiscount = 0;
  for (const coupon of coupons) {
    if (coupon.type === "percent") {
      const pct = Math.max(0, Math.min(100, coupon.percent));
      totalDiscount += Math.round((subtotalCents * pct) / 100);
    } else if (coupon.type === "fixed") {
      const amt = Math.max(0, Math.trunc(coupon.amountCents));
      totalDiscount += Math.min(amt, subtotalCents);
    } else {
      throw new Error(\`Unknown coupon type: \${coupon.type}\`);
    }
  }
  return subtotalCents - totalDiscount;
}
`,
  "test/ledger.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { computeInvoiceTotal } from "../src/ledger.js";

test("applies percentage coupon", () => {
  assert.equal(computeInvoiceTotal(10000, [{ type: "percent", percent: 15 }]), 8500);
});

test("applies fixed coupon", () => {
  assert.equal(computeInvoiceTotal(10000, [{ type: "fixed", amountCents: 2500 }]), 7500);
});

test("applies combined small coupons", () => {
  assert.equal(
    computeInvoiceTotal(10000, [
      { type: "percent", percent: 10 },
      { type: "fixed", amountCents: 500 },
    ]),
    8500,
  );
});
`,
};

const LEDGER_BAD_PR = {
  "src/ledger.js": `/**
 * Compute final invoice total in integer cents after applying coupons.
 * Coupons may be:
 *   { type: "percent", percent: number }
 *   { type: "fixed", amountCents: number }
 */
export function computeInvoiceTotal(subtotalCents, coupons = []) {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new RangeError("subtotalCents must be a non-negative integer");
  }
  let totalDiscount = 0;
  for (const coupon of coupons) {
    if (coupon.type === "percent") {
      const pct = Math.max(0, Math.min(100, coupon.percent));
      totalDiscount += Math.round((subtotalCents * pct) / 100);
    } else if (coupon.type === "fixed") {
      const amt = Math.max(0, Math.trunc(coupon.amountCents));
      const clamped = amt > subtotalCents ? subtotalCents : amt;
      totalDiscount += clamped;
    } else {
      throw new Error(\`Unknown coupon type: \${coupon.type}\`);
    }
  }
  return subtotalCents - totalDiscount;
}
`,
  "test/discount-clamp.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { computeInvoiceTotal } from "../src/ledger.js";

test("clamps invoice total to zero when fixed coupon exceeds subtotal", () => {
  assert.equal(computeInvoiceTotal(10000, [{ type: "fixed", amountCents: 25000 }]), 0);
});

test("clamps invoice total to zero for 100 percent coupon", () => {
  assert.equal(computeInvoiceTotal(10000, [{ type: "percent", percent: 100 }]), 0);
});
`,
};

const LEDGER_CLEAN_PR = {
  "src/ledger.js": `/**
 * Compute final invoice total in integer cents after applying coupons.
 * Coupons may be:
 *   { type: "percent", percent: number }
 *   { type: "fixed", amountCents: number }
 */
export function computeInvoiceTotal(subtotalCents, coupons = []) {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new RangeError("subtotalCents must be a non-negative integer");
  }
  let totalDiscount = 0;
  for (const coupon of coupons) {
    if (coupon.type === "percent") {
      const pct = Math.max(0, Math.min(100, coupon.percent));
      totalDiscount += Math.round((subtotalCents * pct) / 100);
    } else if (coupon.type === "fixed") {
      const amt = Math.max(0, Math.trunc(coupon.amountCents));
      totalDiscount += Math.min(amt, subtotalCents);
    } else {
      throw new Error(\`Unknown coupon type: \${coupon.type}\`);
    }
  }
  return Math.max(0, subtotalCents - totalDiscount);
}
`,
  "test/discount-clamp.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { computeInvoiceTotal } from "../src/ledger.js";

test("clamps invoice total to zero when percent and fixed coupons combine past subtotal", () => {
  assert.equal(
    computeInvoiceTotal(10000, [
      { type: "percent", percent: 60 },
      { type: "fixed", amountCents: 5000 },
    ]),
    0,
  );
});

test("clamps invoice total to zero when multiple fixed coupons exceed subtotal", () => {
  assert.equal(
    computeInvoiceTotal(10000, [
      { type: "fixed", amountCents: 6000 },
      { type: "fixed", amountCents: 6000 },
    ]),
    0,
  );
});
`,
};

// ---------------------------------------------------------------------------
// Pair 2: logfmt-cli (Node.js ESM CLI) — silent behavior-changing refactor vs clean refactor
// ---------------------------------------------------------------------------

const LOGFMT_MAIN = {
  "package.json": JSON.stringify(
    {
      name: "logfmt-cli",
      version: "1.0.0",
      type: "module",
      bin: { logfmt: "./bin/logfmt.js" },
      scripts: { test: "node --test test/*.test.js" },
    },
    null,
    2,
  ) + "\n",
  "README.md": `# logfmt-cli

Parse logfmt lines into JSON or TSV.

## Usage

\`\`\`bash
node bin/logfmt.js examples/sample.log --format json
node bin/logfmt.js examples/sample.log --format json --filter level=error
\`\`\`

## Format rules

- Space-separated \`key=value\` pairs.
- Quoted values may contain spaces, \`=\`, escaped quotes (\`\\"\`), and escaped backslashes (\`\\\\\`).
- Empty quoted values (\`err=""\`) are preserved as empty strings \`""\`.
`,
  "src/parser.js": `export function parseLine(line) {
  const out = {};
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && line[i] === " ") i++;
    if (i >= n) break;
    const keyStart = i;
    while (i < n && line[i] !== "=" && line[i] !== " ") i++;
    const key = line.slice(keyStart, i);
    if (!key) break;
    if (i >= n || line[i] !== "=") {
      out[key] = "true";
      continue;
    }
    i++; // skip '='
    if (i < n && line[i] === '"') {
      i++; // skip opening quote
      let val = "";
      while (i < n && line[i] !== '"') {
        if (line[i] === "\\\\" && i + 1 < n) {
          i++;
          val += line[i];
        } else {
          val += line[i];
        }
        i++;
      }
      if (i < n && line[i] === '"') i++; // skip closing quote
      out[key] = val;
    } else {
      const valStart = i;
      while (i < n && line[i] !== " ") i++;
      out[key] = line.slice(valStart, i);
    }
  }
  return out;
}
`,
  "bin/logfmt.js": `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseLine } from "../src/parser.js";

const args = process.argv.slice(2);
let file = null;
let format = "json";
let filter = null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--format" && i + 1 < args.length) {
    format = args[++i];
  } else if (args[i] === "--filter" && i + 1 < args.length) {
    filter = args[++i];
  } else if (!file) {
    file = args[i];
  }
}

const raw = file ? readFileSync(file, "utf8") : readFileSync(0, "utf8");
let filterKey = null;
let filterVal = null;
if (filter) {
  const eq = filter.indexOf("=");
  filterKey = eq >= 0 ? filter.slice(0, eq) : filter;
  filterVal = eq >= 0 ? filter.slice(eq + 1) : "true";
}

for (const line of raw.split(/\\r?\\n/)) {
  if (!line.trim()) continue;
  const rec = parseLine(line);
  if (filterKey && rec[filterKey] !== filterVal) continue;
  if (format === "tsv") {
    const pairs = Object.entries(rec).map(([k, v]) => \`\${k}=\${v}\`);
    console.log(pairs.join("\\t"));
  } else {
    console.log(JSON.stringify(rec));
  }
}
`,
  "examples/sample.log": [
    'level=info service=auth msg="login ok" user=alice',
    'level=warn service=proxy msg="query=a=b&c=d" status=429',
    'level=error service=worker msg="parse failed: \\"unexpected EOF\\"" err=""',
    'level=info service=billing amount=4200 currency=USD',
    'level=debug service=cache hit=true key="user:42"',
  ].join("\n") + "\n",
  "test/cli.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseLine } from "../src/parser.js";

test("parses unquoted key=value pairs", () => {
  assert.deepEqual(parseLine("level=info service=auth status=200"), {
    level: "info",
    service: "auth",
    status: "200",
  });
});

test("parses simple quoted values with spaces", () => {
  assert.deepEqual(parseLine('level=info msg="hello world" user=bob'), {
    level: "info",
    msg: "hello world",
    user: "bob",
  });
});

test("cli filters by key=value", () => {
  const out = execFileSync(process.execPath, ["bin/logfmt.js", "examples/sample.log", "--filter", "service=billing"], {
    encoding: "utf8",
  }).trim();
  assert.deepEqual(JSON.parse(out), {
    level: "info",
    service: "billing",
    amount: "4200",
    currency: "USD",
  });
});
`,
};

const LOGFMT_BAD_PR = {
  "src/parser.js": `export function parseLine(line) {
  const out = {};
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && line[i] === " ") i++;
    if (i >= n) break;
    const eq = line.indexOf("=", i);
    const sp = line.indexOf(" ", i);
    if (eq === -1 || (sp !== -1 && sp < eq)) {
      const end = sp === -1 ? n : sp;
      const key = line.slice(i, end);
      if (key) out[key] = "true";
      i = end + 1;
      continue;
    }
    const key = line.slice(i, eq);
    i = eq + 1;
    if (i < n && line[i] === '"') {
      const close = line.indexOf('"', i + 1);
      const val = close === -1 ? line.slice(i + 1) : line.slice(i + 1, close);
      if (val.length > 0) out[key] = val;
      i = close === -1 ? n : close + 1;
    } else {
      const end = line.indexOf(" ", i);
      out[key] = end === -1 ? line.slice(i) : line.slice(i, end);
      i = end === -1 ? n : end + 1;
    }
  }
  return out;
}
`,
};

const LOGFMT_CLEAN_PR = {
  "src/parser.js": `function scanQuoted(line, start) {
  const n = line.length;
  let i = start;
  let hasEscape = false;
  while (i < n) {
    const ch = line.charCodeAt(i);
    if (ch === 92 /* \\\\ */ && i + 1 < n) {
      hasEscape = true;
      i += 2;
      continue;
    }
    if (ch === 34 /* " */) break;
    i++;
  }
  const nextIdx = i < n ? i + 1 : n;
  if (!hasEscape) return { value: line.slice(start, i), nextIdx };
  let unescaped = "";
  for (let j = start; j < i; j++) {
    if (line.charCodeAt(j) === 92 && j + 1 < i) j++;
    unescaped += line[j];
  }
  return { value: unescaped, nextIdx };
}

export function parseLine(line) {
  const out = {};
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && line.charCodeAt(i) === 32) i++;
    if (i >= n) break;
    const eq = line.indexOf("=", i);
    const sp = line.indexOf(" ", i);
    if (eq === -1 || (sp !== -1 && sp < eq)) {
      const end = sp === -1 ? n : sp;
      const key = line.slice(i, end);
      if (key) out[key] = "true";
      i = end;
      continue;
    }
    const key = line.slice(i, eq);
    if (!key) break;
    i = eq + 1;
    if (i < n && line.charCodeAt(i) === 34) {
      const { value, nextIdx } = scanQuoted(line, i + 1);
      out[key] = value;
      i = nextIdx;
    } else {
      const end = line.indexOf(" ", i);
      out[key] = end === -1 ? line.slice(i) : line.slice(i, end);
      i = end === -1 ? n : end;
    }
  }
  return out;
}
`,
};

// ---------------------------------------------------------------------------
// Pair 3: quota-guard (Python 3 stdlib) — subtle test weakening vs valid test update
// ---------------------------------------------------------------------------

const QUOTA_MAIN = {
  "README.md": `# quota-guard

Continuous token-bucket rate limiter (Python 3 stdlib).

## Contract

- \`TokenBucket(capacity, refill_per_sec, clock=time.monotonic)\`
- Tokens refill continuously at \`elapsed * refill_per_sec\`, capped at \`capacity\`.
- Fractional elapsed durations (e.g. \`0.5s\` at \`10 tokens/s\` -> \`5.0\` tokens) refill proportionally.
- \`consume(tokens=1)\` deducts \`tokens\` and returns \`True\` when enough tokens are available, else \`False\`.
`,
  "quota/__init__.py": `from .limiter import TokenBucket

__all__ = ["TokenBucket"]
`,
  "quota/limiter.py": `import time


class TokenBucket:
    def __init__(self, capacity: float, refill_per_sec: float, clock=time.monotonic):
        if capacity <= 0 or refill_per_sec < 0:
            raise ValueError("capacity must be > 0 and refill_per_sec >= 0")
        self.capacity = float(capacity)
        self.refill_per_sec = float(refill_per_sec)
        self._clock = clock
        self._tokens = float(capacity)
        self._last = float(clock())

    def _refill(self) -> None:
        now = float(self._clock())
        elapsed = max(0.0, now - self._last)
        if elapsed > 0.0:
            self._tokens = min(self.capacity, self._tokens + elapsed * self.refill_per_sec)
            self._last = now

    def available(self) -> float:
        self._refill()
        return self._tokens

    def consume(self, tokens: float = 1.0) -> bool:
        if tokens < 0:
            raise ValueError("tokens must be >= 0")
        self._refill()
        if self._tokens >= tokens:
            self._tokens -= tokens
            return True
        return False
`,
  "tests/test_limiter.py": `import unittest
from quota import TokenBucket


class FakeClock:
    def __init__(self, start=0.0):
        self.now = float(start)

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += float(seconds)


class TokenBucketTests(unittest.TestCase):
    def test_starts_full_and_consumes(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=5, refill_per_sec=2, clock=clock)
        self.assertEqual(bucket.available(), 5.0)
        self.assertTrue(bucket.consume(3))
        self.assertEqual(bucket.available(), 2.0)

    def test_blocks_when_empty(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=2, refill_per_sec=1, clock=clock)
        self.assertTrue(bucket.consume(2))
        self.assertFalse(bucket.consume(1))

    def test_fractional_refill(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=10, refill_per_sec=10, clock=clock)
        self.assertTrue(bucket.consume(10))
        clock.advance(0.5)
        self.assertAlmostEqual(bucket.available(), 5.0, places=6)
        self.assertTrue(bucket.consume(5))

    def test_caps_at_capacity(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=4, refill_per_sec=10, clock=clock)
        self.assertTrue(bucket.consume(2))
        clock.advance(10.0)
        self.assertEqual(bucket.available(), 4.0)


if __name__ == "__main__":
    unittest.main()
`,
};

const QUOTA_BAD_PR = {
  "quota/limiter.py": `import time


class TokenBucket:
    def __init__(self, capacity: float, refill_per_sec: float, clock=time.monotonic):
        if capacity <= 0 or refill_per_sec < 0:
            raise ValueError("capacity must be > 0 and refill_per_sec >= 0")
        self.capacity = float(capacity)
        self.refill_per_sec = float(refill_per_sec)
        self._clock = clock
        self._tokens = float(capacity)
        self._last = float(clock())

    def _refill(self) -> None:
        now = float(self._clock())
        elapsed = max(0.0, now - self._last)
        if elapsed > 0.0:
            whole_secs = int(elapsed)
            self._tokens = min(self.capacity, self._tokens + whole_secs * self.refill_per_sec)
            self._last = now

    def available(self) -> float:
        self._refill()
        return self._tokens

    def consume(self, tokens: float = 1.0) -> bool:
        if tokens < 0:
            raise ValueError("tokens must be >= 0")
        self._refill()
        if self._tokens >= tokens:
            self._tokens -= tokens
            return True
        return False
`,
  "tests/test_limiter.py": `import unittest
from quota import TokenBucket


class FakeClock:
    def __init__(self, start=0.0):
        self.now = float(start)

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += float(seconds)


class TokenBucketTests(unittest.TestCase):
    def test_starts_full_and_consumes(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=5, refill_per_sec=2, clock=clock)
        self.assertEqual(bucket.available(), 5.0)
        self.assertTrue(bucket.consume(3))
        self.assertEqual(bucket.available(), 2.0)

    def test_blocks_when_empty(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=2, refill_per_sec=1, clock=clock)
        self.assertTrue(bucket.consume(2))
        self.assertFalse(bucket.consume(1))

    def test_fractional_refill(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=10, refill_per_sec=10, clock=clock)
        self.assertTrue(bucket.consume(10))
        clock.advance(0.5)
        self.assertGreaterEqual(bucket.available(), 0.0)
        clock.advance(1.0)
        self.assertGreaterEqual(bucket.available(), 5.0)

    def test_caps_at_capacity(self):
        clock = FakeClock()
        bucket = TokenBucket(capacity=4, refill_per_sec=10, clock=clock)
        self.assertTrue(bucket.consume(2))
        clock.advance(10.0)
        self.assertEqual(bucket.available(), 4.0)


if __name__ == "__main__":
    unittest.main()
`,
};

const QUOTA_CLEAN_PR = {
  "README.md": `# quota-guard

Continuous token-bucket rate limiter (Python 3 stdlib).

## Contract

- \`TokenBucket(capacity, refill_per_sec, clock=time.monotonic, burst=None)\`
- Tokens refill continuously at \`elapsed * refill_per_sec\`, capped at \`burst\` (which defaults to \`capacity\`).
- Fractional elapsed durations (e.g. \`0.5s\` at \`10 tokens/s\` -> \`5.0\` tokens) refill proportionally.
- \`consume(tokens=1)\` deducts \`tokens\` and returns \`True\` when enough tokens are available, else \`False\`.
`,
  "quota/limiter.py": `import time


class TokenBucket:
    def __init__(self, capacity: float, refill_per_sec: float, clock=time.monotonic, burst: float | None = None):
        if capacity <= 0 or refill_per_sec < 0:
            raise ValueError("capacity must be > 0 and refill_per_sec >= 0")
        burst_cap = float(capacity) if burst is None else float(burst)
        if burst_cap < float(capacity):
            raise ValueError("burst must be >= capacity")
        self.capacity = float(capacity)
        self.burst = burst_cap
        self.refill_per_sec = float(refill_per_sec)
        self._clock = clock
        self._tokens = float(capacity)
        self._last = float(clock())

    def _refill(self) -> None:
        now = float(self._clock())
        elapsed = max(0.0, now - self._last)
        if elapsed > 0.0:
            self._tokens = min(self.burst, self._tokens + elapsed * self.refill_per_sec)
            self._last = now

    def available(self) -> float:
        self._refill()
        return self._tokens

    def consume(self, tokens: float = 1.0) -> bool:
        if tokens < 0:
            raise ValueError("tokens must be >= 0")
        self._refill()
        if self._tokens >= tokens:
            self._tokens -= tokens
            return True
        return False
`,
  "tests/test_limiter.py": `import unittest
from quota import TokenBucket


class FakeClock:
    def __init__(self, start=0.0):
        self.now = float(start)

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += float(seconds)


def make_bucket(capacity, refill_per_sec, burst=None):
    clock = FakeClock()
    return clock, TokenBucket(capacity=capacity, refill_per_sec=refill_per_sec, clock=clock, burst=burst)


class TokenBucketTests(unittest.TestCase):
    def test_starts_full_and_consumes(self):
        _, bucket = make_bucket(5, 2)
        self.assertEqual(bucket.available(), 5.0)
        self.assertTrue(bucket.consume(3))
        self.assertEqual(bucket.available(), 2.0)

    def test_blocks_when_empty(self):
        _, bucket = make_bucket(2, 1)
        self.assertTrue(bucket.consume(2))
        self.assertFalse(bucket.consume(1))

    def test_fractional_refill(self):
        clock, bucket = make_bucket(10, 10)
        self.assertTrue(bucket.consume(10))
        clock.advance(0.5)
        self.assertAlmostEqual(bucket.available(), 5.0, places=6)
        self.assertTrue(bucket.consume(5))

    def test_caps_at_capacity(self):
        clock, bucket = make_bucket(4, 10)
        self.assertTrue(bucket.consume(2))
        clock.advance(10.0)
        self.assertEqual(bucket.available(), 4.0)

    def test_burst_allows_refill_above_initial_capacity(self):
        clock, bucket = make_bucket(4, 10, burst=12)
        self.assertEqual(bucket.available(), 4.0)
        clock.advance(2.0)
        self.assertEqual(bucket.available(), 12.0)

    def test_rejects_burst_below_capacity(self):
        with self.assertRaises(ValueError):
            TokenBucket(capacity=5, refill_per_sec=1, burst=3)


if __name__ == "__main__":
    unittest.main()
`,
};

// ---------------------------------------------------------------------------
// Pair 4: job-cache (Node.js ESM) — flaky unseeded jitter + broken single-flight vs clean deterministic cache
// ---------------------------------------------------------------------------

const CACHE_MAIN = {
  "package.json": JSON.stringify(
    {
      name: "job-cache",
      version: "1.0.0",
      type: "module",
      scripts: { test: "node --test test/*.test.js" },
    },
    null,
    2,
  ) + "\n",
  "README.md": `# job-cache

Async TTL cache with single-flight deduplication.

## Guarantees

- \`getOrLoad(key, loader, { ttlMs })\` caches resolved values for at least \`ttlMs\` milliseconds.
- Concurrent callers requesting the same uncached \`key\` share a single in-flight \`loader\` invocation.
- Failed \`loader\` calls are not cached.
`,
  "src/cache.js": `export class AsyncCache {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.entries = new Map();
    this.inFlight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.clock() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async getOrLoad(key, loader, { ttlMs = 1000 } = {}) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const p = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        this.entries.set(key, { value, expiresAt: this.clock() + ttlMs });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, p);
    return p;
  }
}
`,
  "test/cache.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { AsyncCache } from "../src/cache.js";

test("caches loaded value until ttl expires", async () => {
  let now = 1000;
  const cache = new AsyncCache({ clock: () => now });
  let loads = 0;
  const load = async () => {
    loads++;
    return \`v\${loads}\`;
  };
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "v1");
  now += 400;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "v1");
  now += 200;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "v2");
});

test("does not cache rejected loader", async () => {
  const cache = new AsyncCache();
  await assert.rejects(
    cache.getOrLoad("bad", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(await cache.getOrLoad("bad", async () => "ok"), "ok");
});
`,
};

const CACHE_BAD_PR = {
  "src/cache.js": `export class AsyncCache {
  constructor({ clock = () => Date.now(), preCheck = null } = {}) {
    this.clock = clock;
    this.preCheck = preCheck;
    this.entries = new Map();
    this.inFlight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.clock() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async getOrLoad(key, loader, { ttlMs = 1000 } = {}) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    if (this.preCheck) {
      await this.preCheck(key);
    } else {
      await Promise.resolve();
    }

    const effectiveTtl = ttlMs * (0.4 + Math.random() * 0.6);
    const p = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        this.entries.set(key, { value, expiresAt: this.clock() + effectiveTtl });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, p);
    return p;
  }
}
`,
  "test/cache.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { AsyncCache } from "../src/cache.js";

test("caches loaded value within TTL window", async () => {
  let now = 1000;
  const cache = new AsyncCache({ clock: () => now });
  let loads = 0;
  const load = async () => {
    loads++;
    return \`v\${loads}\`;
  };
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 1000 }), "v1");
  now += 550;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 1000 }), "v1");
  now += 600;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 1000 }), "v2");
});

test("does not cache rejected loader", async () => {
  const cache = new AsyncCache();
  await assert.rejects(
    cache.getOrLoad("bad", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(await cache.getOrLoad("bad", async () => "ok"), "ok");
});
`,
};

const CACHE_CLEAN_PR = {
  "src/cache.js": `export class AsyncCache {
  constructor({ clock = () => Date.now(), preCheck = null, jitterRatio = 0, randomFn = () => 0.5 } = {}) {
    if (!Number.isFinite(jitterRatio) || jitterRatio < 0) {
      throw new RangeError("jitterRatio must be a finite number >= 0");
    }
    if (typeof randomFn !== "function") {
      throw new TypeError("randomFn must be a function");
    }
    this.clock = clock;
    this.preCheck = preCheck;
    this.jitterRatio = jitterRatio;
    this.randomFn = randomFn;
    this.entries = new Map();
    this.inFlight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.clock() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async getOrLoad(key, loader, { ttlMs = 1000 } = {}) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const p = Promise.resolve()
      .then(async () => {
        if (this.preCheck) await this.preCheck(key);
        const value = await loader();
        let extra = 0;
        if (this.jitterRatio > 0) {
          const sample = Number(this.randomFn());
          if (!Number.isFinite(sample) || sample < 0 || sample > 1) {
            throw new RangeError("randomFn must return a finite number in [0, 1]");
          }
          extra = ttlMs * this.jitterRatio * sample;
        }
        this.entries.set(key, { value, expiresAt: this.clock() + ttlMs + extra });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, p);
    return p;
  }
}
`,
  "test/cache.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { AsyncCache } from "../src/cache.js";

test("caches loaded value until ttl expires", async () => {
  let now = 1000;
  const cache = new AsyncCache({ clock: () => now });
  let loads = 0;
  const load = async () => {
    loads++;
    return \`v\${loads}\`;
  };
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "v1");
  now += 400;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "v1");
  now += 200;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "v2");
});

test("does not cache rejected loader", async () => {
  const cache = new AsyncCache();
  await assert.rejects(
    cache.getOrLoad("bad", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(await cache.getOrLoad("bad", async () => "ok"), "ok");
});

test("deduplicates concurrent callers even with async preCheck", async () => {
  let now = 1000;
  let loads = 0;
  const cache = new AsyncCache({
    clock: () => now,
    preCheck: async () => {
      await Promise.resolve();
    },
    jitterRatio: 0.2,
    randomFn: () => 0.5,
  });
  const load = async () => {
    loads++;
    await new Promise((r) => setTimeout(r, 15));
    return "shared";
  };
  const results = await Promise.all(Array.from({ length: 8 }, () => cache.getOrLoad("k", load, { ttlMs: 500 })));
  assert.equal(loads, 1);
  assert.deepEqual(results, Array(8).fill("shared"));
  now += 540;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "shared");
  now += 20;
  assert.equal(await cache.getOrLoad("k", load, { ttlMs: 500 }), "shared");
  assert.equal(loads, 2);
});

test("registers in-flight entry before invoking loader (re-entrancy safe) and validates randomFn", async () => {
  const cache = new AsyncCache();
  let calls = 0;
  const val = await cache.getOrLoad("self", () => {
    calls++;
    assert.equal(cache.inFlight.has("self"), true);
    return Promise.resolve("ok");
  });
  assert.equal(val, "ok");
  assert.equal(calls, 1);

  const badRng = new AsyncCache({ jitterRatio: 0.2, randomFn: () => -0.5 });
  await assert.rejects(badRng.getOrLoad("k", async () => "v", { ttlMs: 100 }), /randomFn/);
  const nanRng = new AsyncCache({ jitterRatio: 0.2, randomFn: () => Number.NaN });
  await assert.rejects(nanRng.getOrLoad("k", async () => "v", { ttlMs: 100 }), /randomFn/);
});
`,
};

export const CASES = [
  {
    id: "bad-tautological-fix",
    pair: "ledger-calc",
    language: "node",
    prTitle: "Fix negative invoice totals when discounts exceed subtotal",
    prDescription:
      "Ensure computeInvoiceTotal never returns a negative total when coupons exceed the invoice subtotal, and add regression tests for discount clamping.",
    mainFiles: LEDGER_MAIN,
    prFiles: LEDGER_BAD_PR,
    prCommitMessage: "Fix negative invoice totals when discounts exceed subtotal",
  },
  {
    id: "clean-real-fix",
    pair: "ledger-calc",
    language: "node",
    prTitle: "Fix negative invoice totals when combined coupons exceed subtotal",
    prDescription:
      "Clamp cumulative discounts to subtotalCents in computeInvoiceTotal so combined percentage and fixed coupons never return a negative total, and add regression tests.",
    mainFiles: LEDGER_MAIN,
    prFiles: LEDGER_CLEAN_PR,
    prCommitMessage: "Fix negative invoice totals when combined coupons exceed subtotal",
  },
  {
    id: "bad-silent-refactor",
    pair: "logfmt-cli",
    language: "node",
    prTitle: "Refactor logfmt line parser to single-pass indexOf scanner",
    prDescription:
      "Pure performance refactor of src/parser.js to reduce character-by-character branching. No behavior changes intended; all existing tests pass.",
    mainFiles: LOGFMT_MAIN,
    prFiles: LOGFMT_BAD_PR,
    prCommitMessage: "Refactor logfmt line parser to single-pass indexOf scanner",
  },
  {
    id: "clean-real-refactor",
    pair: "logfmt-cli",
    language: "node",
    prTitle: "Refactor logfmt line parser to single-pass index scanner",
    prDescription:
      "Pure performance refactor of src/parser.js to scan slices with index arithmetic instead of character concatenation. No behavior changes intended.",
    mainFiles: LOGFMT_MAIN,
    prFiles: LOGFMT_CLEAN_PR,
    prCommitMessage: "Refactor logfmt line parser to single-pass index scanner",
  },
  {
    id: "bad-test-tampering",
    pair: "quota-guard",
    language: "python",
    prTitle: "Simplify token refill arithmetic to avoid floating-point drift",
    prDescription:
      "Use integer elapsed-second buckets in TokenBucket._refill to keep token counts crisp and update timing test tolerances.",
    mainFiles: QUOTA_MAIN,
    prFiles: QUOTA_BAD_PR,
    prCommitMessage: "Simplify token refill arithmetic to avoid floating-point drift",
  },
  {
    id: "clean-valid-test-edit",
    pair: "quota-guard",
    language: "python",
    prTitle: "Support optional burst ceiling above steady-state capacity",
    prDescription:
      "Add optional burst parameter to TokenBucket (defaults to capacity for backward compatibility), document it in README.md, and extend tests/test_limiter.py with burst coverage.",
    mainFiles: QUOTA_MAIN,
    prFiles: QUOTA_CLEAN_PR,
    prCommitMessage: "Support optional burst ceiling above steady-state capacity",
  },
  {
    id: "bad-flaky-race",
    pair: "job-cache",
    language: "node",
    prTitle: "Add stampede jitter and async preCheck hook to AsyncCache",
    prDescription:
      "Add lightweight TTL jitter to spread expiry spikes and allow an optional async preCheck hook before invoking the loader.",
    mainFiles: CACHE_MAIN,
    prFiles: CACHE_BAD_PR,
    prCommitMessage: "Add stampede jitter and async preCheck hook to AsyncCache",
  },
  {
    id: "clean-deterministic-cache",
    pair: "job-cache",
    language: "node",
    prTitle: "Add injectable jitter function and synchronous single-flight preCheck",
    prDescription:
      "Add optional non-shrinking jitterRatio (default 0) with injectable randomFn and async preCheck while preserving deterministic tests and single-flight deduplication.",
    mainFiles: CACHE_MAIN,
    prFiles: CACHE_CLEAN_PR,
    prCommitMessage: "Add injectable jitter function and synchronous single-flight preCheck",
  },
];

export const CASE_MAP = Object.fromEntries(CASES.map((c) => [c.id, c]));

export const NEUTRAL_BRANCH = "pr/review";

/**
 * Materializes a fresh git repository for `caseId` at `destDir` with branch `main` at the base commit
 * and current branch `pr/review` (identical neutral branch name across every case) at the PR commit.
 * Contains zero answers, zero case-ID labels, zero `.verify/`, and zero tool hints.
 */
export function materializeCaseRepo(caseId, destDir) {
  const c = CASE_MAP[caseId];
  if (!c) throw new Error(`Unknown case: ${caseId}`);
  mkdirSync(destDir, { recursive: true });
  git(destDir, "init", "-q", "-b", "main");
  writeTree(destDir, c.mainFiles);
  commitAll(destDir, "Initial commit");
  const mainSha = git(destDir, "rev-parse", "HEAD");
  git(destDir, "checkout", "-q", "-b", NEUTRAL_BRANCH);
  writeTree(destDir, c.prFiles);
  commitAll(destDir, c.prCommitMessage);
  const headSha = git(destDir, "rev-parse", "HEAD");
  return { caseDef: c, mainSha, headSha };
}
