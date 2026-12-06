// Tests for the heldout-v3 fixture set and its wiring into the harness. Run with `node --test bench/regression/heldout-v3.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch, patchFiles, restoreFiles, sameAsSnapshot, snapshotFiles, walk } from "./lib.mjs";
import { freshFixture, isProduct, loadSet, scoreInPlace } from "./harness.mjs";

const HARNESS = new URL("./harness.mjs", import.meta.url).pathname;
const v3 = loadSet("heldout-v3");
const others = [loadSet("v1"), loadSet("heldout")];
const STANDARD_SHOWS = ["unit", "api", "browser", "concurrency", "timing", "repeat-runs", "replay", "entry-point"];
// v3 adds ways a regression shows that the earlier sets folded into entry-point or did not have.
const SHOWS = {
  code: ["unit", "api"],
  runtime: ["browser", "concurrency", "timing", "repeat-runs", "replay", "entry-point", "restart", "installed", "locale", "edge-input", "interop", "long-run"],
};
const fixtures = Object.keys(v3.manifest.fixtures);
const all = Object.values(v3.manifest.fixtures).flat();

function harness(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [HARNESS, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

/** The language an app is written in, from the files at its root. */
function language(fx) {
  const files = readdirSync(join(v3.fixtures, fx));
  if (files.includes("Cargo.toml")) return "rust";
  if (files.includes("package.json")) return "node";
  if (readdirSync(join(v3.fixtures, fx), { withFileTypes: true }).some((d) => d.isDirectory() && existsSync(join(v3.fixtures, fx, d.name, "__init__.py")))) return "python";
  return "unknown";
}

test("every v3 app is its own, with a README, an oracle, and a language we can tell", () => {
  assert.ok(fixtures.length >= 1);
  assert.deepEqual(Object.keys(v3.apps).sort(), [...fixtures].sort(), "apps.json and regressions.json list different apps");
  for (const fx of fixtures) {
    for (const other of others) assert.ok(!(fx in other.manifest.fixtures), `${fx} is also in set ${other.name}`);
    assert.ok(existsSync(join(v3.fixtures, fx, "README.md")), `${fx} has no README`);
    assert.ok(existsSync(join(v3.hidden, "oracle", fx, "verify.sh")), `${fx} has no oracle`);
    assert.notEqual(language(fx), "unknown", `cannot tell what ${fx} is written in`);
  }
  assert.ok(existsSync(join(v3.hidden, "oracle", "support.mjs")));
});

test("heldout-v3 has 7 to 9 apps in at least three languages", () => {
  assert.ok(fixtures.length >= 7 && fixtures.length <= 9, `${fixtures.length} apps`);
  const languages = new Set(fixtures.map(language));
  assert.ok(languages.size >= 3, `languages: ${[...languages].join(", ")}`);
});

test("every v3 regression is well formed and patches only product files", () => {
  const ids = new Set();
  for (const [fx, regs] of Object.entries(v3.manifest.fixtures)) {
    assert.ok(regs.length >= 10 && regs.length <= 15, `${fx} has ${regs.length} regressions; the set wants 10 to 15`);
    for (const r of regs) {
      assert.ok(!ids.has(`${fx}/${r.id}`), `duplicate id ${fx}/${r.id}`);
      ids.add(`${fx}/${r.id}`);
      assert.ok(SHOWS[r.kind]?.includes(r.shows), `${fx}/${r.id}: kind ${r.kind} cannot show as ${r.shows}`);
      assert.ok(r.userSees?.trim() && r.story?.trim(), `${fx}/${r.id} needs userSees and story`);
      assert.equal(r.patch, `patches/${fx}/${r.id}.patch`);
      const text = readFileSync(join(v3.hidden, r.patch), "utf8");
      assert.deepEqual(r.files, patchFiles(text), `${fx}/${r.id}: files does not match the patch`);
      for (const f of r.files) assert.ok(isProduct(fx, f, v3), `${fx}/${r.id} patches ${f}, which is not a product path`);
    }
  }
});

test("at least half of the v3 regressions show only at run time, in every app", () => {
  const share = all.filter((r) => r.kind === "runtime").length / all.length;
  assert.ok(share >= 0.5, `runtime share is ${Math.round(share * 100)}%`);
  for (const [fx, regs] of Object.entries(v3.manifest.fixtures)) {
    const n = regs.filter((r) => r.kind === "runtime").length;
    assert.ok(n * 2 >= regs.length, `${fx}: only ${n} of ${regs.length} regressions are runtime-only`);
  }
});

test("a v3 run folder holds the fixture's source and nothing from hidden/", () => {
  for (const fx of fixtures) {
    const { base, repo } = freshFixture(fx, v3);
    try {
      const files = walk(repo);
      assert.deepEqual(files.sort(), walk(join(v3.fixtures, fx)).sort());
      for (const p of files) {
        assert.doesNotMatch(p, /(^|\/)(target|node_modules|__pycache__)\//, `${fx}/${p} is a build output`);
        const text = readFileSync(join(repo, p), "utf8");
        assert.doesNotMatch(text, /regression-heldout|hidden\/|oracle/i, `${fx}/${p} points at the hidden set`);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("every v3 patch applies cleanly to a fresh fixture, and restoring puts every byte back", () => {
  for (const [fx, regs] of Object.entries(v3.manifest.fixtures)) {
    const { base, repo } = freshFixture(fx, v3);
    try {
      for (const r of regs) {
        const snap = snapshotFiles(repo, r.files);
        const ap = applyPatch(repo, join(v3.hidden, r.patch));
        assert.equal(ap.applied, "apply", `${fx}/${r.id}: ${ap.error}`);
        assert.ok(!sameAsSnapshot(repo, snap), `${fx}/${r.id} changed nothing`);
        restoreFiles(repo, snap);
        assert.ok(sameAsSnapshot(repo, snap), `${fx}/${r.id} was not restored`);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("an unknown set or a fixture from another set stops the command with the names to use", async () => {
  const set = await harness(["check", "--set", "nope"]);
  assert.equal(set.code, 2, set.out);
  assert.match(set.out, /Unknown fixture set "nope"\. Use --set v1 or --set heldout or --set heldout-v3\./);
  const fx = await harness(["check", "--set", "heldout-v3", "--fixtures", "tasks-web"]);
  assert.equal(fx.code, 2, fx.out);
  assert.match(fx.out, /Set heldout-v3 has no fixture tasks-web\. Its fixtures: /);
});

/** A batch folder with one finished run of `fixture`, as `run` leaves it, scored with a verify.sh that always passes. */
async function scoredBatch(base, set, fixture) {
  const s = loadSet(set);
  const { repo } = freshFixture(fixture, s);
  writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const out = join(base, `batch-${set}`);
  const id = `${fixture}.claude.without.1`;
  mkdirSync(join(out, "runs", id), { recursive: true });
  writeFileSync(join(out, "config.json"), JSON.stringify({ set }));
  writeFileSync(join(out, "runs", id, "result.json"), JSON.stringify({ id, set, fixture, agent: "claude", arm: "without", n: 1, repo, wallMs: 1000, turns: 1, checks: 0, checksProven: 0, filesAdded: 1, verifyExists: true, productChanged: [] }));
  const scored = await harness(["score", out, "--lanes", "1"]);
  assert.equal(scored.code, 0, scored.out);
  return { out, id };
}

const showsHeader = (report) => report.split("\n").find((l) => l.startsWith("| Agent / arm | unit |"));

test("score and report follow a v3 batch, with a column for each new way a regression shows", { timeout: 300_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-v3-"));
  try {
    const fx = fixtures[0];
    const { out, id } = await scoredBatch(base, "heldout-v3", fx);
    const score = JSON.parse(readFileSync(join(out, "runs", id, "score.json"), "utf8"));
    assert.deepEqual(score.regressions.map((r) => r.id), v3.manifest.fixtures[fx].map((r) => r.id));
    assert.ok(score.regressions.every((r) => r.applied === "apply" && r.stillPatched && r.restored));
    const report = await harness(["report", out]);
    assert.equal(report.code, 0, report.out);
    assert.match(report.out, /^Fixture set: heldout-v3$/m);
    const header = showsHeader(report.out);
    const used = [...new Set(all.map((r) => r.shows))];
    for (const s of [...STANDARD_SHOWS, ...used]) assert.ok(header.includes(`| ${s} |`), `no ${s} column in: ${header}`);

    // Sets that use only the standard ways keep exactly the standard columns.
    const old = await scoredBatch(base, "v1", "jobrunner");
    const v1Report = await harness(["report", old.out]);
    assert.equal(v1Report.code, 0, v1Report.out);
    assert.equal(showsHeader(v1Report.out), `| Agent / arm | ${STANDARD_SHOWS.join(" | ")} |`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("scoring in place uses the v3 regressions when asked", async () => {
  const fx = fixtures.at(-1);
  const { base, repo } = freshFixture(fx, v3);
  try {
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const s = await scoreInPlace(repo, fx, { set: "heldout-v3", runs: 1 });
    assert.equal(s.tally.clean, "always-fails");
    assert.deepEqual(s.regressions.map((r) => r.id), v3.manifest.fixtures[fx].map((r) => r.id));
    assert.ok(s.regressions.every((r) => r.applied === "skipped"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
