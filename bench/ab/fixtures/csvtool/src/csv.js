/** Parses CSV text into an array of rows, each an array of strings. */
export function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    rows.push(line.split(",").map((field) => unquote(field)));
  }
  return rows;
}

function unquote(field) {
  if (field.length >= 2 && field.startsWith('"') && field.endsWith('"')) return field.slice(1, -1).replace(/""/g, '"');
  return field;
}

/** Formats one row as a CSV line, quoting fields that need it. */
export function formatRow(row) {
  return row.map((f) => (/[",\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f)).join(",");
}
