# csvtool

A small command-line tool for CSV files with a header row.

```
csvtool head <file> [-n N]                     print the header and the first N rows (default 10)
csvtool stats <file> --column <name>           count, sum, mean, min, and max of a numeric column
csvtool filter <file> --where "<col><op><value>"   print the header and matching rows
```

`--where` supports the operators `=`, `!=`, `>`, `>=`, `<`, and `<=`. Numbers compare as numbers.

Fields follow RFC 4180: a field may be wrapped in double quotes, a quoted field may contain commas and newlines, and `""` inside a quoted field is one double quote.

Exit codes: 0 on success, 1 when the file cannot be read, 2 for bad arguments (unknown command, unknown column, bad `--where`).

Run it with `node bin/csvtool.js ...`, or `npm link` to get `csvtool` on your PATH.
