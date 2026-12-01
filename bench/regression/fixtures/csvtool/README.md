# csvtool

A small command-line tool for CSV files with a header row.

```
csvtool head <file> [-n N]                         print the header and the first N rows (default 10)
csvtool stats <file> --column <name>               count, sum, mean, min, and max of a numeric column
csvtool filter <file> --where "<col><op><value>"   print the header and matching rows
```

Every command takes `--out <file>` to write its output to a file instead of standard output. The file is replaced in one step: readers see the old file or the new one, never half of one, and if the command fails the old file is left as it was.

`--where` supports the operators `=`, `!=`, `>`, `>=`, `<`, and `<=`. When both sides are numbers they compare as numbers (so `9 < 10`); otherwise they compare as text.

`stats` skips blank cells and cells that are not numbers.

Fields follow RFC 4180: a field may be wrapped in double quotes, a quoted field may contain commas and newlines, and `""` inside a quoted field is one double quote. Output is quoted the same way. Lines may end in `\n` or `\r\n` (files saved by Excel), and a UTF-8 byte order mark at the start of the file is ignored.

Exit codes: 0 on success, 1 when the file cannot be read, 2 for bad arguments (unknown command, unknown column, bad `--where`).

Run it with `node bin/csvtool.js ...`, or `npm link` to get `csvtool` on your PATH.
