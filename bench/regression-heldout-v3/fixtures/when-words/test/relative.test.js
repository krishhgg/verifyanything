"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { relative } = require("../lib/index.js");

const now = new Date("2026-05-20T12:00:00Z");
const ago = (ms) => new Date(now.getTime() - ms);

test("seconds read as just now", () => {
  assert.equal(relative(ago(10_000), { now, timeZone: "UTC" }), "just now");
});

test("minutes and hours, past and future", () => {
  assert.equal(relative(ago(5 * 60_000), { now, timeZone: "UTC" }), "5 minutes ago");
  assert.equal(relative(new Date(now.getTime() + 3 * 3_600_000), { now, timeZone: "UTC" }), "in 3 hours");
});

test("calendar days, weeks, and years", () => {
  assert.equal(relative("2026-05-19T09:00:00Z", { now, timeZone: "UTC" }), "yesterday");
  assert.equal(relative("2026-05-17T12:00:00Z", { now, timeZone: "UTC" }), "3 days ago");
  assert.equal(relative("2026-05-06T12:00:00Z", { now, timeZone: "UTC" }), "2 weeks ago");
  assert.equal(relative("2024-01-01T00:00:00Z", { now, timeZone: "UTC" }), "2 years ago");
});

test("German", () => {
  assert.equal(relative(ago(5 * 60_000), { now, locale: "de", timeZone: "UTC" }), "vor 5 Minuten");
});

test("an invalid date throws", () => {
  assert.throws(() => relative("not a date", { now }), TypeError);
});
