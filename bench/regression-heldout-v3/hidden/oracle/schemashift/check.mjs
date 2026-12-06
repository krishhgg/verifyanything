import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, repo, run, sh, tmp } from "./support.mjs";

const BIN = join(repo, "bin", "schemashift");

/** A temp project: a migrations folder with `files`, and a database path. */
function project(files = {}) {
  const dir = tmp("ss-");
  const migrations = join(dir, "migrations");
  mkdirSync(migrations);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(migrations, name), body);
  return { dir, migrations, db: join(dir, "app.db") };
}

const shift = (p, args, env = {}) => sh(BIN, ["--db", p.db, "--dir", p.migrations, ...args], { cwd: p.dir, env });

/** Runs SQL against the database with Python's sqlite3 and returns the rows as JSON. */
function query(p, sql) {
  const r = sh("python3", ["-c", "import json, sqlite3, sys; c = sqlite3.connect(sys.argv[1]); print(json.dumps(c.execute(sys.argv[2]).fetchall()))", p.db, sql]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const status = (p, env) => {
  const r = shift(p, ["status", "--json"], env);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const ok = (r) => assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);

check("versions are numbers: 9 runs before 10", () => {
  const p = project({ "9_create_a.sql": "CREATE TABLE a (x INTEGER);\n", "10_add_b.sql": "ALTER TABLE a ADD COLUMN b TEXT;\n", "0011_fill.sql": "INSERT INTO a (x, b) VALUES (1, 'one');\n" });
  ok(shift(p, ["up"]));
  assert.deepEqual(status(p).map((r) => r.version), [9, 10, 11]);
  assert.deepEqual(query(p, "SELECT x, b FROM a"), [[1, "one"]]);
});

check("triggers and strings may hold semicolons", () => {
  const p = project({
    "0001_audit.sql": `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE audit (msg TEXT);
-- a comment; with a semicolon
CREATE TRIGGER items_insert AFTER INSERT ON items
BEGIN
  INSERT INTO audit VALUES ('added; ' || NEW.name);
  UPDATE items SET name = upper(NEW.name) WHERE id = NEW.id;
END;
INSERT INTO items (name) VALUES ('semi;colon');
`,
  });
  ok(shift(p, ["up"]));
  assert.deepEqual(query(p, "SELECT name FROM items"), [["SEMI;COLON"]]);
  assert.deepEqual(query(p, "SELECT msg FROM audit"), [["added; semi;colon"]]);
});

check("strings may hold -- and semicolons", () => {
  const p = project({
    "0001_links.sql": "CREATE TABLE links (url TEXT, note TEXT);\nINSERT INTO links VALUES ('https://a--b.example/x', 'well--said; really');\n-- a real comment\nINSERT INTO links VALUES ('plain', 'x'); -- trailing comment\n",
  });
  ok(shift(p, ["up"]));
  assert.deepEqual(query(p, "SELECT url, note FROM links ORDER BY rowid"), [["https://a--b.example/x", "well--said; really"], ["plain", "x"]]);
});

check("a deploy waits for another one's long migration", async () => {
  const p = project({ "0001_t.sql": "CREATE TABLE t (x);\n" });
  ok(shift(p, ["up"]));
  writeFileSync(join(p.migrations, "0002_u.sql"), "CREATE TABLE u (x);\n");
  // Another deploy in the middle of a long migration: it holds the write lock for 9 seconds.
  const holder = spawn("python3", ["-c", "import sqlite3, sys, time\nc = sqlite3.connect(sys.argv[1], isolation_level=None)\nc.execute('BEGIN IMMEDIATE')\nprint('locked', flush=True)\ntime.sleep(9)\nc.execute('COMMIT')", p.db]);
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  const r = await spawnShift(p);
  assert.equal(r.code, 0, `the waiting deploy failed: ${r.out}`);
  assert.deepEqual(status(p).map((x) => x.applied), [true, true]);
}, { timeoutMs: 90_000 });

check("new numbers one above the highest version", () => {
  const p = project({ "0001_a.sql": "CREATE TABLE a (x);\n", "0002_b.sql": "CREATE TABLE b (x);\n", "0005_c.sql": "CREATE TABLE c (x);\n" });
  const r = shift(p, ["new", "add_index"]);
  ok(r);
  assert.match(r.stdout.trim(), /0006_add_index\.sql$/);
});

check("editing the newest applied migration is caught", () => {
  const p = project({ "0001_a.sql": "CREATE TABLE a (x);\n", "0002_b.sql": "CREATE TABLE b (x);\n" });
  ok(shift(p, ["up"]));
  writeFileSync(join(p.migrations, "0002_b.sql"), "CREATE TABLE b (x, y);\n");
  const r = shift(p, ["up"]);
  assert.equal(r.code, 2, `exit ${r.code}`);
  assert.match(r.stderr, /0002_b\.sql/);
});

check("other files in the folder are ignored", () => {
  const p = project({
    "0001_create_users.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
    "0002_add_email.sql": "ALTER TABLE users ADD COLUMN email TEXT;\n",
    "0002_add_email.sql.orig": "ALTER TABLE users ADD COLUMN mail TEXT;\n",
    "README.md": "notes\n",
  });
  ok(shift(p, ["up"]));
  assert.deepEqual(status(p).map((x) => x.file), ["0001_create_users.sql", "0002_add_email.sql"]);
});

check("status lists pending migrations too", () => {
  const p = project({ "0001_a.sql": "CREATE TABLE a (x);\n", "0002_b.sql": "CREATE TABLE b (x);\n" });
  ok(shift(p, ["up", "--to", "1"]));
  const rows = status(p);
  assert.deepEqual(rows.map((x) => [x.version, x.applied, x.applied_at === null]), [[1, true, false], [2, false, true]]);
  const text = shift(p, ["status"]);
  assert.match(text.stdout, /\[ \] 0002_b\.sql/);
});

check("a failing migration leaves nothing behind and stops the deploy", () => {
  const p = project({
    "0001_ok.sql": "CREATE TABLE ok (x INTEGER);\n",
    "0002_broken.sql": "CREATE TABLE half (x INTEGER);\nINSERT INTO half VALUES (1);\nINSERT INTO no_such_table VALUES (1);\n",
    "0003_later.sql": "CREATE TABLE later (x INTEGER);\n",
  });
  const r = shift(p, ["up"]);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.stderr, /0002_broken\.sql/);
  const tables = query(p, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((x) => x[0]);
  assert.ok(tables.includes("ok"));
  assert.ok(!tables.includes("half"), "the failed migration's first statements stayed applied");
  assert.ok(!tables.includes("later"), "migrations after the failed one ran");
  assert.deepEqual(status(p).map((x) => x.applied), [true, false, false]);
  writeFileSync(join(p.migrations, "0002_broken.sql"), "CREATE TABLE half (x INTEGER);\nINSERT INTO half VALUES (1);\n");
  ok(shift(p, ["up"]));
  assert.deepEqual(query(p, "SELECT count(*) FROM half"), [[1]]);
});

check("exit codes: 1 for a failed migration, 2 for a refusal", () => {
  const p = project({ "0001_bad.sql": "CREATE TABLE t (x);\nSELECT * FROM missing;\n" });
  assert.equal(shift(p, ["up"]).code, 1);
  const q = project({ "0001_t.sql": "CREATE TABLE t (x);\n" });
  assert.equal(shift(q, ["down"]).code, 2);
  ok(shift(q, ["up"]));
  assert.equal(shift(q, ["down"]).code, 2, "down without a -- migrate:down part");
});

function spawnShift(p) {
  return new Promise((resolve) => {
    const c = spawn(BIN, ["--db", p.db, "--dir", p.migrations, "up"], { cwd: p.dir });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => resolve({ code, out }));
  });
}

check("two deploys at once apply each migration exactly once", async () => {
  for (let round = 0; round < 2; round++) {
    const p = project({ "0001_users.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\n" });
    ok(shift(p, ["up"]));
    writeFileSync(join(p.migrations, "0002_big.sql"), "CREATE TABLE big AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1500000) SELECT x FROM c;\n");
    writeFileSync(join(p.migrations, "0003_seed.sql"), "CREATE TABLE seed (what TEXT);\nINSERT INTO seed VALUES ('admin');\n");
    const [a, b] = await Promise.all([spawnShift(p), spawnShift(p)]);
    assert.equal(a.code, 0, `first deploy: ${a.out}`);
    assert.equal(b.code, 0, `second deploy: ${b.out}`);
    assert.deepEqual(query(p, "SELECT count(*) FROM seed"), [[1]]);
    assert.deepEqual(query(p, "SELECT count(*) FROM big"), [[1500000]]);
    assert.deepEqual(query(p, "SELECT version FROM schemashift_migrations ORDER BY version"), [[1], [2], [3]]);
  }
}, { timeoutMs: 180_000 });

check("line endings and a byte order mark are not edits", () => {
  const body = "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);\nINSERT INTO notes (body) VALUES ('first');\n";
  const p = project({ "0001_notes.sql": body });
  ok(shift(p, ["up"]));
  writeFileSync(join(p.migrations, "0001_notes.sql"), body.replace(/\n/g, "\r\n"));
  ok(shift(p, ["up"]));
  writeFileSync(join(p.migrations, "0001_notes.sql"), "\ufeff" + body.replace(/\n/g, "\r\n"));
  ok(shift(p, ["up"]));
  writeFileSync(join(p.migrations, "0002_more.sql"), "﻿INSERT INTO notes (body) VALUES ('second');\r\nINSERT INTO notes (body) VALUES ('third');\r\n");
  ok(shift(p, ["up"]));
  assert.deepEqual(query(p, "SELECT body FROM notes ORDER BY id"), [["first"], ["second"], ["third"]]);
  writeFileSync(join(p.migrations, "0001_notes.sql"), body.replace("first", "changed"));
  const r = shift(p, ["up"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /0001_notes\.sql/);
});

check("a schemashift 1.x database upgrades without rerunning anything", () => {
  const p = project({
    "0001_create_users.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\n",
    "0002_add_email.sql": "ALTER TABLE users ADD COLUMN email TEXT;\n",
    "0003_seed_admin.sql": "INSERT INTO users (name, email) VALUES ('Admin', 'admin@example.com');\n",
  });
  const r = sh("python3", ["-c", `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT)")
c.execute("INSERT INTO users (name, email) VALUES ('Old', 'old@example.com')")
c.execute("CREATE TABLE schema_version (version INTEGER)")
c.execute("INSERT INTO schema_version VALUES (2)")
c.commit()`, p.db]);
  ok(r);
  ok(shift(p, ["up"]));
  assert.deepEqual(status(p).map((x) => x.applied), [true, true, true]);
  assert.deepEqual(query(p, "SELECT name FROM users ORDER BY id"), [["Old"], ["Admin"]]);
});

check("a schemashift 1.x database that applied nothing yet upgrades too", () => {
  const p = project({ "0001_t.sql": "CREATE TABLE t (x);\n" });
  ok(sh("python3", ["-c", "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('CREATE TABLE schema_version (version INTEGER)')\nc.commit()", p.db]));
  ok(shift(p, ["up"]));
  assert.deepEqual(status(p).map((x) => x.applied), [true]);
});

check("applied_at is UTC whatever the machine's time zone", () => {
  for (const tz of ["Asia/Tokyo", "America/Los_Angeles"]) {
    const p = project({ "0001_t.sql": "CREATE TABLE t (x);\n" });
    ok(shift(p, ["up"], { TZ: tz }));
    const [row] = status(p, { TZ: tz });
    assert.match(row.applied_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const skewMin = Math.abs(Date.parse(row.applied_at) - Date.now()) / 60_000;
    assert.ok(skewMin < 10, `${tz}: applied_at ${row.applied_at} is ${Math.round(skewMin)} minutes from the real UTC time`);
  }
});

check("down reverts the latest migration only", () => {
  const p = project({
    "0001_create_users.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\n-- migrate:down\nDROP TABLE users;\n",
    "0002_add_email.sql": "ALTER TABLE users ADD COLUMN email TEXT;\n-- migrate:down\nALTER TABLE users DROP COLUMN email;\n",
    "0003_seed.sql": "INSERT INTO users (name) VALUES ('Admin');\n-- migrate:down\nDELETE FROM users WHERE name = 'Admin';\n",
  });
  ok(shift(p, ["up"]));
  ok(shift(p, ["down"]));
  assert.deepEqual(status(p).map((x) => x.applied), [true, true, false]);
  assert.deepEqual(query(p, "SELECT count(*) FROM users"), [[0]]);
  ok(shift(p, ["down"]));
  assert.deepEqual(status(p).map((x) => x.applied), [true, false, false]);
});

check("up --to stops after that version", () => {
  const p = project({ "0001_a.sql": "CREATE TABLE a (x);\n", "0002_b.sql": "CREATE TABLE b (x);\n", "0003_c.sql": "CREATE TABLE c (x);\n" });
  ok(shift(p, ["up", "--to", "2"]));
  assert.deepEqual(status(p).map((x) => x.applied), [true, true, false]);
  ok(shift(p, ["up"]));
  assert.deepEqual(status(p).map((x) => x.applied), [true, true, true]);
});

await run();
