// Checks the pinned checkouts that bench/accuracy.mjs and bench/speed.mjs keep in their cache.
// Run with `node --test bench/checkout.test.mjs`. It needs git, and no network: the remote is a local repo.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkout } from "./common.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const head = (dir) => git(dir, "rev-parse", "HEAD");

let tmp, url, sha;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "va-bench-checkout-"));
  const src = join(tmp, "src");
  mkdirSync(src);
  git(src, "init", "-q");
  writeFileSync(join(src, "a.txt"), "a\n");
  git(src, "add", "a.txt");
  git(src, "-c", "user.name=bench", "-c", "user.email=bench@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "a");
  sha = head(src);
  url = pathToFileURL(src).href;
});

after(() => rmSync(tmp, { recursive: true, force: true }));

/** The state a first run leaves when it stops after `git init` and `git remote add`, before the fetch. */
function stoppedAfterInit(name) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", url);
  return dir;
}

test("cache: an empty cache gets the pinned commit, and the next run reuses it without fetching", () => {
  const dir = join(tmp, "fresh");
  assert.equal(checkout(dir, "acme/tool", sha, { url }), dir);
  assert.equal(head(dir), sha);
  // A remote that does not exist proves the second call does not fetch.
  assert.equal(checkout(dir, "acme/tool", sha, { url: pathToFileURL(join(tmp, "missing")).href }), dir);
});

test("cache: a first fetch that stopped after git init is fetched again", () => {
  const dir = stoppedAfterInit("after-init");
  checkout(dir, "acme/tool", sha, { url });
  assert.equal(head(dir), sha);
});

test("cache: a first run that stopped after the fetch, before the checkout, is fetched again", () => {
  const dir = stoppedAfterInit("after-fetch");
  git(dir, "fetch", "-q", "--depth", "1", "origin", sha);
  checkout(dir, "acme/tool", sha, { url });
  assert.equal(head(dir), sha);
});

test("cache: --no-fetch on a half-made cache says what to run, not a git error", () => {
  const dir = stoppedAfterInit("no-fetch");
  assert.throws(() => checkout(dir, "acme/tool", sha, { fetch: false, url }), /acme\/tool is not checked out at .* Run without --no-fetch\./);
});
