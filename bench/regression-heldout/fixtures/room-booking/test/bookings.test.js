import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bookings, overlaps } from "../src/bookings.js";
import { Store } from "../src/store.js";
import { zonedToUtc } from "../src/tz.js";

test("a Berlin morning in winter is an hour later in UTC than in summer", () => {
  assert.equal(new Date(zonedToUtc("2026-01-15", "09:00", "Europe/Berlin")).toISOString(), "2026-01-15T08:00:00.000Z");
  assert.equal(new Date(zonedToUtc("2026-07-15", "09:00", "Europe/Berlin")).toISOString(), "2026-07-15T07:00:00.000Z");
});

test("bookings that touch end to end do not overlap", () => {
  const a = { start: new Date("2026-03-04T09:00:00Z"), end: new Date("2026-03-04T10:00:00Z") };
  const b = { start: new Date("2026-03-04T10:00:00Z"), end: new Date("2026-03-04T11:00:00Z") };
  assert.equal(overlaps(a, b), false);
  assert.equal(overlaps(a, { ...b, start: new Date("2026-03-04T09:45:00Z") }), true);
});

test("a room cannot be booked twice for the same time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rb-"));
  try {
    const book = await new Bookings(new Store(dir)).open();
    const req = { room: "atlas", title: "Standup", date: "2026-03-04", start: "09:00", end: "09:30", zone: "Europe/Berlin" };
    await book.create(req);
    await assert.rejects(book.create({ ...req, title: "Other" }), (err) => err.status === 409);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
