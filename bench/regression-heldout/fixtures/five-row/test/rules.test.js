import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyBoard, place, wins } from "../src/rules.js";

test("five across wins, four does not", () => {
  let b = emptyBoard();
  for (let c = 3; c < 7; c++) b = place(b, 7, c, "X");
  assert.equal(wins(b, 7, 6), false);
  b = place(b, 7, 7, "X");
  assert.equal(wins(b, 7, 7), true);
});

test("five down wins", () => {
  let b = emptyBoard();
  for (let r = 0; r < 5; r++) b = place(b, r, 2, "O");
  assert.equal(wins(b, 4, 2), true);
});
