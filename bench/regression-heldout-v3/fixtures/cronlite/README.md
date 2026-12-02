# cronlite

A small cron-style scheduler: put your jobs in one file, run `cronlite run`, and each job runs on time, in the time zone you choose, with a log of every run. Python 3.11 or later, standard library only.

```bash
bin/cronlite run examples/jobs.toml
bin/cronlite next "30 2 * * *" --tz Europe/Berlin -n 3
```

`bin/cronlite` works from any folder. Inside this checkout, `python3 -m cronlite` does the same.

## Schedules

Standard cron syntax with five fields, `minute hour day-of-month month day-of-week`, or six fields with seconds first:

| Example | Runs |
| --- | --- |
| `*/15 * * * *` | every 15 minutes |
| `0 9 * * MON-FRI` | 09:00 on weekdays |
| `10-50/15 * * * *` | at minutes 10, 25, and 40 of every hour |
| `0 0 1,15 * *` | midnight on the 1st and the 15th |
| `*/5 * * * * *` | every 5 seconds |
| `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly` | the usual shortcuts |

Fields take `*`, numbers, ranges `a-b`, steps `*/n` and `a-b/n` (a step counts from the start of its range), lists `a,b,c`, and English names for months and days in any case (`JAN`, `Mon`, `fri`). In day of week, both 0 and 7 mean Sunday, so `1-7` is Monday to Sunday. When both day of month and day of week are restricted, a day matching either one counts, as in classic cron: `0 9 13 * FRI` runs on the 13th and on every Friday.

## Time zones and daylight saving

Times are wall-clock times in the jobs file's `timezone` (an IANA name such as `Europe/Berlin`), or in the machine's own zone if there is no `timezone` line. A server set to UTC can run jobs on Berlin time.

When the clocks change:

- A time skipped when clocks go forward (02:30 on the spring change in Berlin) runs once, right after the change, at 03:00.
- A time that happens twice when clocks go back runs once, the first time.

`cronlite next <schedule> [--tz Zone] [--after <ISO time>] [-n N]` prints the next N run times as ISO 8601 with their UTC offset, so you can see exactly what will happen.

## The jobs file

```toml
timezone = "Europe/Berlin"

[jobs.backup]
schedule = "30 2 * * *"
command = "./backup.sh"
timeout = 3600

[jobs.heartbeat]
schedule = "*/10 * * * * *"
command = "date"
```

- `command` runs with `/bin/sh`, in the jobs file's folder.
- `timeout` (seconds, optional; fractions such as `0.5` are fine): a run still going after this long is stopped, together with every process it started (except one that moves itself into a session of its own, as `setsid` does), and logged with `"exit": "timeout"`.
- `catch_up` (optional, default `true`): see restarts below.
- `log_max_bytes` (top level, optional, default 1048576): log rotation size.

## Running

`cronlite run jobs.toml [--state FILE] [--log FILE]` runs until stopped (Ctrl-C or SIGTERM). Stopping it also stops any job still running, which is logged with `"exit": "stopped"`. By default the state and the log sit next to the jobs file, as `cronlite.state.json` and `cronlite.log`.

- **Jobs run side by side.** A slow job never delays another job. If a job's previous run is still going when it is due again, that run is skipped and the log says so.
- **On time.** A job starts within a second of its time, however long cronlite has been running.
- **Any output.** Each run's output (standard output and error together) is captured, and the last 64 KiB of it goes into the log. A job that prints megabytes works the same as one that prints a line, and so does one that prints bytes that are not UTF-8 (they show as `�`).
- **Restarts.** cronlite remembers the last time each job ran. If it was stopped when a job was due, the job runs once as soon as cronlite starts again, for the latest time it missed (not once per missed time). Set `catch_up = false` on a job to skip missed runs instead. A job never runs twice for the same time, including right after a restart.
- **One at a time.** Only one cronlite can use a state file. A second `cronlite run` with the same state exits at once with code 3 and a message, and the first one carries on, so no job runs twice.
- **The log.** `cronlite.log` has one JSON object per line, per run: `job`, `scheduled`, `started`, `finished`, `exit`, and `output`. When it reaches `log_max_bytes`, it is renamed to `cronlite.log.1` (replacing any older one) and a fresh `cronlite.log` starts, so the newest runs are always in `cronlite.log`.

Exit codes: 0 after a normal stop, 2 for a bad jobs file or schedule (a value of the wrong type, or a schedule that never runs, such as 30 February), 3 when another cronlite holds the state file.

## Development

```bash
python3 -m unittest discover -s tests
```
