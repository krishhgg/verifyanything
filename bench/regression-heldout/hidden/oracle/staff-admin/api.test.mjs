import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { freePort, removeDir, request, startServer, tempDir } from "./support.mjs";

let server;
let data;
const api = (method, path, body) => request(server.port, method, path, body);
const person = (over = {}) => ({ name: "Ada Okoro", email: `ada.${Math.random().toString(36).slice(2)}@example.com`, role: "viewer", startDate: "2024-05-06", hours: 30, managerId: null, active: true, notes: "", ...over });

/** RFC 4180: quoted cells may hold commas, doubled quotes, and line breaks. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

before(async () => {
  data = tempDir("staff-oracle-");
  server = await startServer("node", ["server.js"], { port: await freePort(), env: { DATA_FILE: join(data, "staff.json") }, ready: "/api/people" });
});

after(async () => {
  await server?.stop();
  removeDir(data);
});

test("search ignores case and accents", async () => {
  // Full names, so the match cannot come from the email address.
  for (const [q, name] of [
    ["zoe adeyemi", "Zoë Adeyemi"],
    ["TOMAS HERRERA", "Tomás Herrera"],
    ["josé", "José Núñez"],
  ]) {
    const r = await api("GET", `/api/staff?q=${encodeURIComponent(q)}`);
    assert.deepEqual(r.json.items.map((p) => p.name), [name], `search for ${q}`);
  }
});

test("hours sort as numbers, ties by name", async () => {
  const r = await api("GET", "/api/staff?sort=hours&dir=asc");
  const hours = r.json.items.map((p) => p.hours);
  assert.deepEqual(hours, [...hours].sort((a, b) => a - b), `page 1 by hours: ${hours.join(" ")}`);
  assert.deepEqual(hours.slice(0, 4), [8, 9, 10, 12]);
});

test("an email already in use is refused whatever its case", async () => {
  const r = await api("POST", "/api/staff", person({ email: "ANN.LEE@Example.com" }));
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.errors.email, /Ann Lee/);
});

test("a start date that doesn't exist gets a field error, not a crash", async () => {
  for (const startDate of ["2026-13-01", "2026-00-10", "2026-02-30"]) {
    const r = await api("POST", "/api/staff", person({ startDate }));
    assert.equal(r.status, 422, `${startDate}: ${r.text}`);
    assert.ok(r.json.errors.startDate, startDate);
  }
});

test("60 hours a week is allowed, 61 is not", async () => {
  const ok = await api("POST", "/api/staff", person({ hours: 60 }));
  assert.equal(ok.status, 201, ok.text);
  const over = await api("POST", "/api/staff", person({ hours: 61 }));
  assert.equal(over.status, 422, over.text);
  assert.ok(over.json.errors.hours);
});

test("nobody can be their own manager", async () => {
  const p = (await api("GET", "/api/staff/s002")).json;
  const r = await api("PUT", "/api/staff/s002", { ...p, managerId: "s002" });
  assert.equal(r.status, 422, r.text);
  assert.ok(r.json.errors.managerId);
  assert.equal((await api("GET", "/api/staff/s002")).json.managerId, "s001");
});

test("a name that looks like a formula is exported as text", async () => {
  const created = await api("POST", "/api/staff", person({ name: '=HYPERLINK("http://example.com","x")' }));
  assert.equal(created.status, 201, created.text);
  const csv = (await api("GET", "/api/staff.csv")).text;
  assert.ok(csv.includes(`"'=HYPERLINK(""http://example.com"",""x"")"`), "the formula is not guarded");
});

test("a body over 64 KB is refused", async () => {
  const r = await api("POST", "/api/staff", person({ notes: "x".repeat(70_000) }));
  assert.equal(r.status, 413, r.text);
});

test("the CSV export keeps commas, quotes, and line breaks inside their cells", async () => {
  const notes = 'Prefers "Bill", not William,\nworks remotely';
  const created = await api("POST", "/api/staff", person({ name: "Okafor, Bill", notes, managerId: "s001" }));
  assert.equal(created.status, 201, created.text);
  const csv = await api("GET", "/api/staff.csv");
  assert.equal(csv.status, 200);
  const rows = parseCsv(csv.text);
  assert.deepEqual(rows[0], ["name", "email", "role", "start_date", "hours", "manager", "active", "notes"]);
  for (const row of rows) assert.equal(row.length, 8, `a row with ${row.length} cells: ${JSON.stringify(row)}`);
  const bill = rows.find((r) => r[0] === "Okafor, Bill");
  assert.ok(bill, "the person with a comma in their name is missing");
  assert.deepEqual([bill[5], bill[6], bill[7]], ["Ann Lee", "yes", notes]);
});
