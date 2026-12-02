# ratelimiter

A small rate limit service. Your API servers ask it, before doing the work, whether a client's API key may make one more request. It answers yes or no, how many requests are left, and how long to wait.

```bash
python3 -m ratelimiter          # http://127.0.0.1:4340
python3 -m unittest discover -s tests
```

Python 3.10 or later, standard library only.

## How limits work

Each API key has a bucket of tokens. A request spends tokens (1 by default, or its `cost`). Spent tokens come back at a steady rate, up to the bucket's size. So a client can burst up to the bucket's size, then keep going at the refill rate.

| Plan | Who | Bucket size | Refill |
| --- | --- | --- | --- |
| free | every key | 10 | 1 token per second |
| pro | keys that start with `pro_` | 100 | 20 tokens per second |

- A request that does not fit is refused and spends nothing, so a client that keeps retrying is not punished for it.
- A bucket never holds more than its size, however long the key sat idle.
- `Retry-After` is the number of whole seconds to wait, rounded up, at least 1. Wait that long and the same request fits.
- A request whose `cost` is more than the bucket can ever hold is refused with `400`, not left waiting forever.
- Many API servers can ask at once, about the same key: every token is spent once. Twenty requests at the same moment against a bucket of 10 let exactly 10 through.
- Buckets are kept in SQLite at `data/limits.db`, so a restart or a deploy does not hand every client a fresh burst.
- A slow or stuck client connection never holds up answers to other clients.

## API

| Request | Answer |
| --- | --- |
| `POST /v1/check` with `{ "key": "abc", "cost": 1 }` | `200` when allowed, `429` when not, with `{ allowed, plan, limit, remaining, retry_after }`, and headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and, on `429`, `Retry-After` |
| `GET /v1/buckets/<key>` | `{ key, plan, limit, remaining }` without spending anything |
| `DELETE /v1/buckets/<key>` | Refills the key's bucket (for support staff) |
| `GET /healthz` | `{ "ok": true }` |

`remaining` is the whole number of tokens left after this request. A request without a `key`, with a `cost` that is not a whole number of at least 1, or with a body that is not JSON gets `400` with `{ error }`.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4340` | Port to listen on (127.0.0.1) |
| `RL_DB` | `data/limits.db` next to the package | The SQLite file |
| `RL_CAPACITY` | `10` | Free plan bucket size |
| `RL_REFILL_PER_SEC` | `1` | Free plan refill rate |
| `RL_PRO_CAPACITY` | `100` | Pro plan bucket size |
| `RL_PRO_REFILL_PER_SEC` | `20` | Pro plan refill rate |
