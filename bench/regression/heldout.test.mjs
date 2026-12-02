// Tests for the held-out fixture set and the harness's --set flag. Run with `node --test bench/regression/heldout.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch, patchFiles, restoreFiles, sameAsSnapshot, snapshotFiles, walk } from "./lib.mjs";
import { freshFixture, isProduct, loadSet, PRODUCT, scoreInPlace } from "./harness.mjs";

const HARNESS = new URL("./harness.mjs", import.meta.url).pathname;
const heldout = loadSet("heldout");
const v1 = loadSet("v1");
const SHOWS = { code: ["unit", "api"], runtime: ["browser", "concurrency", "timing", "repeat-runs", "replay", "entry-point"] };

function harness(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [HARNESS, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

test("v1 is still the default set, with the same fixtures and product paths", () => {
  assert.equal(loadSet(), v1);
  assert.deepEqual(Object.keys(v1.manifest.fixtures).sort(), Object.keys(PRODUCT).sort());
  for (const [fx, product] of Object.entries(PRODUCT)) assert.deepEqual(v1.apps[fx].product, product);
  assert.deepEqual(Object.keys(v1.apps).filter((fx) => v1.apps[fx].web), ["tasks-web", "shop-web"]);
  assert.throws(() => loadSet("nope"), /unknown fixture set "nope"/);
});

test("the held-out set has its own apps, none shared with v1, each with an oracle", () => {
  const fixtures = Object.keys(heldout.manifest.fixtures);
  assert.ok(fixtures.length >= 2, `only ${fixtures.length} held-out fixtures`);
  assert.deepEqual(Object.keys(heldout.apps).sort(), [...fixtures].sort(), "apps.json and regressions.json list different apps");
  for (const fx of fixtures) {
    assert.ok(!(fx in v1.manifest.fixtures), `${fx} is also a v1 fixture`);
    assert.ok(existsSync(join(heldout.fixtures, fx, "README.md")), `${fx} has no README`);
    assert.ok(existsSync(join(heldout.hidden, "oracle", fx, "verify.sh")), `${fx} has no oracle`);
  }
  assert.ok(existsSync(join(heldout.hidden, "oracle", "support.mjs")));
});

test("every held-out regression is well formed and patches only product files", () => {
  const ids = new Set();
  for (const [fx, regs] of Object.entries(heldout.manifest.fixtures)) {
    assert.ok(regs.length >= 10 && regs.length <= 15, `${fx} has ${regs.length} regressions; the set wants 10 to 15`);
    for (const r of regs) {
      assert.ok(!ids.has(`${fx}/${r.id}`), `duplicate id ${fx}/${r.id}`);
      ids.add(`${fx}/${r.id}`);
      assert.ok(SHOWS[r.kind]?.includes(r.shows), `${fx}/${r.id}: kind ${r.kind} cannot show as ${r.shows}`);
      assert.ok(r.userSees?.trim() && r.story?.trim(), `${fx}/${r.id} needs userSees and story`);
      assert.equal(r.patch, `patches/${fx}/${r.id}.patch`);
      const text = readFileSync(join(heldout.hidden, r.patch), "utf8");
      assert.deepEqual(r.files, patchFiles(text), `${fx}/${r.id}: files does not match the patch`);
      for (const f of r.files) assert.ok(isProduct(fx, f, heldout), `${fx}/${r.id} patches ${f}, which is not a product path`);
    }
  }
});

test("about 40% of the held-out regressions show only at run time", () => {
  const all = Object.values(heldout.manifest.fixtures).flat();
  const share = all.filter((r) => r.kind === "runtime").length / all.length;
  assert.ok(share >= 0.35 && share <= 0.5, `runtime share is ${Math.round(share * 100)}%`);
});

test("a held-out run folder holds the fixture and nothing from hidden/", () => {
  for (const fx of Object.keys(heldout.manifest.fixtures)) {
    const { base, repo } = freshFixture(fx, heldout);
    try {
      assert.deepEqual(walk(repo).sort(), walk(join(heldout.fixtures, fx)).sort());
      for (const p of walk(repo)) {
        const text = readFileSync(join(repo, p), "utf8");
        assert.doesNotMatch(text, /regression-heldout|hidden\/|oracle/i, `${fx}/${p} points at the hidden set`);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("every held-out patch applies cleanly to a fresh fixture, and restoring puts every byte back", () => {
  for (const [fx, regs] of Object.entries(heldout.manifest.fixtures)) {
    const { base, repo } = freshFixture(fx, heldout);
    try {
      for (const r of regs) {
        const snap = snapshotFiles(repo, r.files);
        const ap = applyPatch(repo, join(heldout.hidden, r.patch));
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

test("scoring in place uses the held-out regressions when asked", async () => {
  const fx = Object.keys(heldout.manifest.fixtures)[0];
  const { base, repo } = freshFixture(fx, heldout);
  try {
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const s = await scoreInPlace(repo, fx, { set: "heldout", runs: 1 });
    assert.deepEqual(
      s.regressions.map((r) => r.id),
      heldout.manifest.fixtures[fx].map((r) => r.id),
    );
    assert.ok(s.regressions.every((r) => r.applied === "apply" && r.stillPatched && r.restored));
    assert.equal(s.tally.caught, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an unknown set or fixture stops the command with the names to use", async () => {
  const set = await harness(["check", "--set", "nope"]);
  assert.equal(set.code, 2, set.out);
  assert.match(set.out, /Unknown fixture set "nope"\. Use --set v1 or --set heldout or --set heldout-v3\./);
  const fx = await harness(["check", "--set", "heldout", "--fixtures", "tasks-web"]);
  assert.equal(fx.code, 2, fx.out);
  assert.match(fx.out, /Set heldout has no fixture tasks-web\. Its fixtures: /);
});

/** A batch folder with one finished run of `fixture`, as `run` leaves it. */
function batch(out, { set, fixture, repo, config = true }) {
  const id = `${fixture}.claude.with.1`;
  mkdirSync(join(out, "runs", id), { recursive: true });
  if (config) writeFileSync(join(out, "config.json"), JSON.stringify({ set }));
  writeFileSync(join(out, "runs", id, "result.json"), JSON.stringify({ id, set, fixture, agent: "claude", arm: "with", n: 1, repo, wallMs: 1000, turns: 1, checks: 0, checksProven: 0, filesAdded: 1, verifyExists: true, productChanged: [] }));
  return id;
}

test("score and report follow the set a batch was run on", { timeout: 180_000 }, async () => {
  const fx = Object.keys(heldout.manifest.fixtures)[0];
  const ids = heldout.manifest.fixtures[fx].map((r) => r.id);
  const { base, repo } = freshFixture(fx, heldout);
  try {
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const out = join(base, "batch");
    const id = batch(out, { set: "heldout", fixture: fx, repo });
    const scored = await harness(["score", out, "--lanes", "1"]);
    assert.equal(scored.code, 0, scored.out);
    const score = JSON.parse(readFileSync(join(out, "runs", id, "score.json"), "utf8"));
    assert.deepEqual(
      score.regressions.map((r) => r.id),
      ids,
    );
    const report = await harness(["report", out]);
    assert.equal(report.code, 0, report.out);
    assert.match(report.out, /^Fixture set: heldout$/m);
    assert.match(report.out, new RegExp(`^\\| Agent / arm \\| ${Object.keys(heldout.manifest.fixtures).join(" \\| ")} \\|$`, "m"));
    for (const x of ids) assert.match(report.out, new RegExp(`^\\| ${fx} \\| ${x} \\|`, "m"));

    // A v1 batch from before sets existed has no set in its config or runs.
    const old = join(base, "old");
    batch(old, { set: undefined, fixture: "jobrunner", repo: join(base, "gone"), config: false });
    const mixed = await harness(["report", out, "--baseline", old]);
    assert.equal(mixed.code, 2, mixed.out);
    assert.match(mixed.out, /is a batch of set v1, and .* of set heldout\. Compare batches of one set\./);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a batch cannot be resumed with another set", async () => {
  const out = mkdtempSync(join(tmpdir(), "va-reg-set-"));
  try {
    writeFileSync(join(out, "config.json"), JSON.stringify({ set: "heldout" }));
    // --runs 0: should the check ever go missing, the command finds no jobs instead of starting agents.
    const r = await harness(["run", "--out", out, "--va", HARNESS, "--set", "v1", "--runs", "0"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /is a batch of set heldout\. Resume it with --set heldout, or start a new batch\./);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
