const OPS = ["=", "!=", ">", ">=", "<", "<="];

/** Parses "col<op>value" into a predicate over a row object. Returns undefined if it cannot. */
export function parseWhere(expr) {
  for (const op of OPS) {
    const i = expr.indexOf(op);
    if (i <= 0) continue;
    const column = expr.slice(0, i).trim();
    const raw = expr.slice(i + op.length).trim();
    return { column, op, value: raw, test: (row) => compare(row[column], op, raw) };
  }
  return undefined;
}

function compare(cell, op, raw) {
  const a = cell !== "" && !Number.isNaN(Number(cell)) ? Number(cell) : cell;
  const b = raw !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
  switch (op) {
    case "=": return a === b;
    case "!=": return a !== b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "<": return a < b;
    case "<=": return a <= b;
  }
  return false;
}
