"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { duration } = require("../lib/index.js");

test("short style shows the two largest units", () => {
  assert.equal(duration(3_900_000), "1 h 5 min");
  assert.equal(duration(45_000), "45 s");
});

test("long style", () => {
  assert.equal(duration(3_900_000, { style: "long" }), "1 hour, 5 minutes");
});

test("negative durations throw", () => {
  assert.throws(() => duration(-1), TypeError);
});
