# kvlog

A small key-value store you talk to over HTTP. Every change is appended to one log file and flushed to disk before kvlog answers, so data survives crashes and restarts. Rust, no dependencies.

```bash
cargo build --release
target/release/kvlog serve --data ./kvdata --port 7070
curl -X PUT --data-binary 'hello' http://127.0.0.1:7070/kv/greeting
curl http://127.0.0.1:7070/kv/greeting          # hello
```

Options: `--data <folder>` (default `kvdata`), `--host <address>` (default `127.0.0.1`), `--port <n>` (default 7070).

## API

| Request | Does |
| --- | --- |
| `PUT /kv/<key>` with the value as the body | stores the value; `204` |
| `GET /kv/<key>` | the value, or `404` |
| `DELETE /kv/<key>` | removes the key; `204` |
| `POST /incr/<key>` with an optional whole number as the body | adds it (1 by default, negative to subtract) to the number stored at the key, starting from 0, and returns the new value; `409`, changing nothing, if the value is not a whole number or the result would not fit in a signed 64-bit number |
| `GET /keys?prefix=<p>` | a JSON array of the keys that start with `p` (every key without it), in byte order; `p` is percent-encoded like a key, so a `+` is a plus sign |
| `GET /export` | every key and value, one JSON object per line: `{"key":"greeting","value":"hello"}` |
| `POST /compact` | rewrites the log with only the live keys |
| `GET /stats` | `{"keys":…,"log_bytes":…,"stale_records":…}` |

**Keys** are any UTF-8 text from 1 to 512 bytes, percent-encoded in the URL: `/kv/caf%C3%A9` is the key `café`, and `/kv/a+b` is the key `a+b`. `/keys` and `/export` show keys exactly as they were given. A key outside those limits gets `400`.

**Values** are UTF-8 text up to 8 MiB (8 MiB itself included); the empty string is a value like any other. Larger bodies get `413`. Send the value with a `Content-Length` header, as curl and `fetch` do. A chunked upload is refused with `411` and changes nothing.

**Export** is for other tools such as `jq` and log shippers: every line is valid JSON whatever the key or value holds, including quotes, backslashes, newlines, tabs, other control characters, and emoji.

## What you can rely on

- **Durable writes.** When kvlog answers a write, the change is on disk. Killing kvlog right after loses nothing it already answered.
- **Restarts.** Stop kvlog and start it again on the same folder: every key has the value it was last given, and deleted keys stay deleted.
- **Crashes.** If kvlog dies in the middle of a write (killed, or the machine loses power), the next start drops the half-written record at the end of the log, says so on standard error, and keeps everything before it. It starts normally and takes writes again. Damage anywhere else in the log is not a cut-short write: kvlog then refuses to start, exits with code 1, and changes nothing, so no data is thrown away.
- **Compaction.** `POST /compact` rewrites the log with only the live keys. kvlog also compacts on its own once at least 1000 records in the log are stale (overwritten or deleted) and they outnumber the live keys, so a key that is written over and over, such as a busy counter, does not fill the disk. Compaction never changes a value or loses a write, including every write made after it.
- **Many clients at once.** Each connection is served on its own, so a slow or stalled client (a phone on a bad network, a stuck script) never holds up the others.
- **Counters.** `POST /incr` is atomic: many clients incrementing the same counter at the same moment never lose an update.
- **One server per folder.** A second kvlog started on a folder that is already in use exits at once with code 3 and a message, and the first carries on.

Exit codes: 1 when the folder cannot be opened or the port is taken, 2 for bad arguments, 3 when the folder is in use.

## Development

```bash
cargo test
```
