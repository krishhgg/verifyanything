/**
 * One CSV cell: quoted when it holds a comma, a quote, or a line break, with quotes doubled (RFC 4180). Text that a
 * spreadsheet would run as a formula (it starts with =, +, -, or @) gets a leading ' so it shows as text.
 */
export function cell(value) {
  let s = value === null || value === undefined ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(people) {
  const byId = new Map(people.map((p) => [p.id, p.name]));
  const rows = [["name", "email", "role", "start_date", "hours", "manager", "active", "notes"]];
  for (const p of [...people].sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    rows.push([p.name, p.email, p.role, p.startDate, p.hours, byId.get(p.managerId) ?? "", p.active ? "yes" : "no", p.notes]);
  }
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
