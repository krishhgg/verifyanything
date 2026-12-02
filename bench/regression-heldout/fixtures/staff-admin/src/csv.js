/** One CSV cell: quoted when it holds a comma, a quote, or a line break, with quotes doubled (RFC 4180). */
export function cell(value) {
  const s = value === null || value === undefined ? "" : String(value);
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
