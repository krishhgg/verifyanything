// Checks the accuracy scorer on hand-made labels and plans. Run with `node --test bench/score.test.mjs` after `npm run build`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreRepo, summarize } from "./score.mjs";

const label = {
  repo: "acme/queue",
  category: "concurrency",
  surface: "library",
  alsoOk: ["cli"],
  recommend: ["formal", "determinism"],
  notNeeded: ["scenario", "reference"],
  hotspots: ["src/worker.ts", "src/commands/*.lua"],
};

function plan(primarySurface, verdicts) {
  return { primarySurface, lanes: Object.entries(verdicts).map(([lane, verdict]) => ({ lane, verdict })) };
}

const survey = (paths) => ({ hotspots: { formal: paths.map((path) => ({ path, score: 10, signals: [] })) } });

test("recommended and present both count as flagged; optional and skip do not", () => {
  const r = scoreRepo(label, survey([]), plan("library", { formal: "present", determinism: "optional", scenario: "recommended", reference: "optional", e2e: "recommended" }));
  assert.deepEqual(r.lanes.tp, ["formal"]);
  assert.deepEqual(r.lanes.fn, ["determinism"]);
  assert.deepEqual(r.lanes.fp, ["scenario"]);
  assert.deepEqual(r.lanes.softNoise, ["reference"]);
});

test("lanes in neither list are not scored", () => {
  const r = scoreRepo(label, survey([]), plan("library", { e2e: "recommended", property: "skip", release: "present" }));
  assert.deepEqual(r.lanes.tp, []);
  assert.deepEqual(r.lanes.fp, []);
  assert.deepEqual(r.lanes.fn, ["determinism", "formal"]);
});

test("surface: exact match, accepted alternative, and miss", () => {
  assert.equal(scoreRepo(label, survey([]), plan("library", {})).surface.strict, true);
  const alt = scoreRepo(label, survey([]), plan("cli", {})).surface;
  assert.deepEqual([alt.strict, alt.lenient], [false, true]);
  const miss = scoreRepo(label, survey([]), plan("web-ui", {})).surface;
  assert.deepEqual([miss.strict, miss.lenient], [false, false]);
  assert.equal(scoreRepo(label, survey([]), plan(undefined, {})).surface.got, null);
});

test("hotspots: hits match a labeled glob, the rest are false positives", () => {
  const r = scoreRepo(label, survey(["src/worker.ts", "src/commands/moveToActive-11.lua", "src/ui/Spinner.tsx"]), plan("library", {}));
  assert.deepEqual(r.hotspots.hits, ["src/worker.ts", "src/commands/moveToActive-11.lua"]);
  assert.deepEqual(r.hotspots.falsePositives, ["src/ui/Spinner.tsx"]);
  assert.deepEqual(r.hotspots.globsFound, ["src/worker.ts", "src/commands/*.lua"]);
});

test("summary: micro precision and recall over all repos", () => {
  const a = scoreRepo(label, survey(["src/worker.ts", "x.ts"]), plan("library", { formal: "recommended", determinism: "recommended", scenario: "recommended" }));
  const b = scoreRepo({ ...label, repo: "acme/b", hotspots: [] }, survey(["y.ts"]), plan("web-ui", { formal: "skip", determinism: "recommended" }));
  const s = summarize([a, b]);
  assert.equal(s.surfaceStrict, 1);
  assert.deepEqual([s.lanes.tp, s.lanes.fp, s.lanes.fn], [3, 1, 1]);
  assert.equal(s.lanes.precision, 0.75);
  assert.equal(s.lanes.recall, 0.75);
  assert.deepEqual([s.hotspots.reported, s.hotspots.hits], [3, 1]);
  assert.equal(s.hotspots.reposWithNoneExpectedButReported, 1);
});
