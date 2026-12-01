// Checks how bench/agent-ab.mjs matches an agent's findings to the planted bugs. Run with
// `node --test bench/agent-ab.test.mjs` after `npm run build`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matchFindings } from "./agent-ab.mjs";

const bugs = [
  { id: "min", files: ["src/stats.js"], lines: [1, 15], match: "min" },
  { id: "head", files: ["src/cli.js"], lines: [26, 32], match: "head|-n|off.by.one" },
  { id: "exit", files: ["src/cli.js", "bin/tool.js"], lines: [17, 22], match: "exit|status code" },
];

test("a finding counts when its file and summary match a planted bug", () => {
  const m = matchFindings(bugs, [{ file: "src/stats.js", line: 4, summary: "min starts at 0, so all-positive data reports 0" }]);
  assert.deepEqual(m.found, ["min"]);
  assert.deepEqual(m.falseFindings, []);
});

test("the right words in the wrong file are a false finding", () => {
  const m = matchFindings(bugs, [{ file: "src/csv.js", line: 4, summary: "min is wrong" }]);
  assert.deepEqual(m.found, []);
  assert.equal(m.falseFindings.length, 1);
});

test("a second finding for the same bug is a duplicate, not a false finding", () => {
  const m = matchFindings(bugs, [
    { file: "src/stats.js", line: 4, summary: "min starts at 0" },
    { file: "src/stats.js", line: 5, summary: "min is 0 for positive input" },
  ]);
  assert.deepEqual(m.found, ["min"]);
  assert.equal(m.duplicates, 1);
  assert.deepEqual(m.falseFindings, []);
});

test("a finding that matches two bugs goes to the one at its line", () => {
  const m = matchFindings(bugs, [{ file: "src/cli.js", line: 30, summary: "head -n 2 prints three rows and the exit status is 0" }]);
  assert.deepEqual(m.found, ["head"]);
  const n = matchFindings(bugs, [{ file: "src/cli.js", line: 20, summary: "head -n 2 prints three rows and the exit status is 0" }]);
  assert.deepEqual(n.found, ["exit"]);
});

test("absolute paths inside the repo and file:line forms are normalized", () => {
  const m = matchFindings(bugs, [{ file: "/tmp/run/repo/src/stats.js:4", summary: "min starts at 0" }, { file: "./bin/tool.js", summary: "exits 0 on a missing file" }], "/tmp/run/repo");
  assert.deepEqual(m.found, ["min", "exit"]);
});

test("every planted bug in the answer key matches its own one-line summary", () => {
  const key = JSON.parse(readFileSync(new URL("./ab/answers.json", import.meta.url), "utf8"));
  for (const [fixture, f] of Object.entries(key.fixtures)) {
    for (const bug of f.bugs) {
      const m = matchFindings([bug], [{ file: bug.files[0], line: bug.lines[0], summary: bug.summary }]);
      assert.deepEqual(m.found, [bug.id], `${fixture}/${bug.id}`);
    }
  }
});
