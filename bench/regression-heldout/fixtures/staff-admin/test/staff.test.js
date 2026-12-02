import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Staff } from "../src/staff.js";

const person = { name: "Test Person", email: "test@example.com", role: "viewer", startDate: "2024-01-02", hours: 20, managerId: null, active: true, notes: "" };

test("a new install starts with the example people, ten to a page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "staff-"));
  try {
    const staff = await new Staff(join(dir, "staff.json")).open();
    const page = staff.list();
    assert.equal(page.total, 23);
    assert.equal(page.items.length, 10);
    assert.equal(page.items[0].name, "Ann Lee");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a person without a name or with a bad email is refused with field errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "staff-"));
  try {
    const staff = await new Staff(join(dir, "staff.json")).open();
    await assert.rejects(staff.create({ ...person, name: " ", email: "nope" }), (err) => err.status === 422 && Boolean(err.body.errors.name && err.body.errors.email));
    const p = await staff.create(person);
    assert.equal(p.name, "Test Person");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
