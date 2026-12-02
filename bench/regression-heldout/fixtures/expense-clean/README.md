# expense-clean

Bank and card exports are messy: `$1,234.50` in one row, `(45.00)` in the next, dates as `03/04/2026` or `4 Mar 2026`, the same payment listed twice. `expense-clean` turns such a file into one tidy CSV you can load into a spreadsheet or an accounting tool, and tells you which rows it could not read and why.

```bash
python3 -m expenseclean export.csv --out clean.csv --rejects rejects.csv
python3 -m expenseclean export.csv > clean.csv          # the summary goes to stderr
python3 -m unittest discover -s tests
```

Python 3.10 or later, standard library only.

## Input

A CSV with a header row. It needs `date`, `description`, and `amount` columns, and may have a `currency` column. Header names match ignoring case and surrounding spaces (` Amount ` works), and a UTF-8 byte order mark at the start is fine. Other columns are ignored, and a row that stops early has its missing cells read as empty. A file without the needed columns stops with exit code 2.

## What you get

A CSV with the columns `date,description,amount,currency`, UTF-8, `\n` line endings, quoted where needed.

- **Dates** come out as `YYYY-MM-DD`. Accepted: `2026-03-04`, `03/04/2026` (month first; `--day-first` reads it as 3 April), `4 Mar 2026`, `March 4, 2026`, and timestamps such as `2026-03-04T23:30:00-05:00`, which keep the date as written (here 4 March). Two-digit years and dates that don't exist (`02/30/2026`) are rejected, never guessed.
- **Amounts** come out with exactly the currency's decimals: `1234.50` for dollars, `1200` for yen. Accepted: `$1,234.50`, `1234.5`, `-45`, `(45.00)` (negative, as accountants write it), `€12`, `12 €`, and `1.234,50` with `--decimal-comma`. An amount with more decimals than its currency has (`$1.005`, `¥10.5`) is rejected, never rounded. So is one whose separators don't group digits in threes (`1,23` without `--decimal-comma`), since it was probably written the other way.
- **Currency** comes from the `currency` column, else the amount's symbol, else `--currency` (default `USD`). Supported: USD, EUR, GBP, JPY. A symbol that contradicts the column is rejected.
- **Descriptions** have runs of spaces squeezed to one and are trimmed. Accents and other non-English text are kept as they are.
- **Duplicates.** Rows that are identical once cleaned appear once.
- **Order.** Oldest first. Rows on the same date stay in the order they had in the input, so the output is the same on every run.
- **Rejects** are skipped, counted, and listed with their line number and reason. `--rejects FILE` also writes them to a CSV.
- **Summary** on stderr: rows read, written, duplicates dropped, rejected, then a total per month and currency (`2026-03 USD 1234.50`). Totals are exact.

## Safe to rerun

- `--out` may be the input file itself: the input is read completely before anything is written, and the output is written to a temporary file and renamed into place, so a crash never leaves half a file.
- The result does not depend on the computer's time zone or language settings.
- Large exports are fine: 50,000 rows take a few seconds.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done (some rows may have been rejected) |
| 1 | `--strict` was given and some rows were rejected |
| 2 | Bad arguments, a missing input file, a header without the needed columns, or an output that can't be written |
