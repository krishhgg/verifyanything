import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeDir, run, tempDir } from "./support.mjs";

let root;
const fsync = (...args) => run("node", ["bin/filesync.js", ...args]);
const json = (r) => {
  assert.ok([0, 1].includes(r.code), `exit ${r.code}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};

function tree(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
}

function listAll(dir, rel = "") {
  const out = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(`${r}/`, ...listAll(dir, r));
    else out.push(r);
  }
  return out.sort();
}

before(() => {
  root = tempDir("fsync-oracle-");
});

after(() => removeDir(root));

function freshSource(name) {
  const src = join(root, name, "src");
  tree(src, {
    "a.txt": "alpha\n",
    "docs/guide.md": "# Guide\n",
    "docs/build/page.html": "<p>kept</p>\n",
    "build/app.js": "skipped\n",
    "lib/node_modules/dep/index.js": "skipped\n",
    "node_modules/x/y.js": "skipped\n",
    "notes.tmp": "skipped\n",
    "scripts/run.sh": "#!/bin/sh\necho hi\n",
    ".syncignore": "# local stuff\n/build\nnode_modules/\n*.tmp\n.env\n",
  });
  chmodSync(join(src, "scripts/run.sh"), 0o755);
  symlinkSync("docs/guide.md", join(src, "guide-link"));
  return src;
}

test("a sync copies what .syncignore allows, with times, modes, and links", () => {
  const src = freshSource("basic");
  const dest = join(root, "basic", "dest");
  const r = fsync(src, dest);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(listAll(dest), [".syncignore", "a.txt", "docs/", "docs/build/", "docs/build/page.html", "docs/guide.md", "guide-link", "lib/", "scripts/", "scripts/run.sh"]);
  assert.equal(statSync(join(dest, "scripts/run.sh")).mode & 0o777, 0o755, "the script lost its permissions");
  assert.equal(readlinkSync(join(dest, "guide-link")), "docs/guide.md");
  for (const f of ["a.txt", "docs/guide.md", "scripts/run.sh"]) {
    assert.ok(Math.abs(statSync(join(src, f)).mtimeMs - statSync(join(dest, f)).mtimeMs) < 1, `${f} has a new modification time`);
  }
  const again = json(fsync(src, dest, "--json"));
  assert.deepEqual(again.copied, [], "the second run copied again");
  assert.equal(again.unchanged, 6);
});

test("a dry run changes nothing on disk", () => {
  const src = freshSource("dry");
  const dest = join(root, "dry", "dest");
  const r = json(fsync(src, dest, "--dry-run", "--json"));
  assert.equal(r.dryRun, true);
  assert.ok(r.copied.includes("docs/guide.md"));
  assert.equal(existsSync(dest), false, "the dry run created the destination");
  mkdirSync(dest);
  writeFileSync(join(dest, "extra.txt"), "x");
  const r2 = json(fsync(src, dest, "--dry-run", "--delete", "--json"));
  assert.deepEqual(r2.deleted, ["extra.txt"]);
  assert.deepEqual(listAll(dest), ["extra.txt"], "the dry run changed the destination");
});

test("--delete removes what the source lacks and leaves ignored files alone", () => {
  const src = freshSource("del");
  const dest = join(root, "del", "dest");
  assert.equal(fsync(src, dest).code, 0);
  tree(dest, { "old.txt": "gone soon", "olddir/x.txt": "gone soon", ".env": "SECRET=1", "node_modules/local/keep.js": "keep", "build/local.js": "keep", "local/.env": "KEEP=1", "local/stale.txt": "gone soon" });
  const r = json(fsync(src, dest, "--delete", "--json"));
  assert.deepEqual(r.deleted.sort(), ["local/stale.txt", "old.txt", "olddir"]);
  assert.equal(existsSync(join(dest, "old.txt")), false);
  assert.equal(readFileSync(join(dest, ".env"), "utf8"), "SECRET=1");
  assert.equal(readFileSync(join(dest, "local/.env"), "utf8"), "KEEP=1");
  assert.ok(existsSync(join(dest, "node_modules/local/keep.js")));
  assert.ok(existsSync(join(dest, "build/local.js")));
});

test("--checksum catches an edit that kept the size and the time", () => {
  const src = freshSource("sum");
  const dest = join(root, "sum", "dest");
  assert.equal(fsync(src, dest).code, 0);
  const st = statSync(join(src, "a.txt"));
  writeFileSync(join(src, "a.txt"), "ALPHA\n");
  utimesSync(join(src, "a.txt"), st.atime, st.mtime);
  assert.deepEqual(json(fsync(src, dest, "--json")).copied, [], "size and time match, so a plain sync copies nothing");
  assert.deepEqual(json(fsync(src, dest, "--checksum", "--json")).copied, ["a.txt"]);
  assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "ALPHA\n");
});

test("replacing a file leaves other hard links to the old copy alone", () => {
  const src = freshSource("link");
  const dest = join(root, "link", "dest");
  assert.equal(fsync(src, dest).code, 0);
  mkdirSync(join(root, "link", "snapshot"));
  linkSync(join(dest, "a.txt"), join(root, "link", "snapshot", "a.txt"));
  writeFileSync(join(src, "a.txt"), "alpha, edited\n");
  const later = new Date(Date.now() + 5000);
  utimesSync(join(src, "a.txt"), later, later);
  assert.equal(fsync(src, dest).code, 0);
  assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "alpha, edited\n");
  assert.equal(readFileSync(join(root, "link", "snapshot", "a.txt"), "utf8"), "alpha\n", "the snapshot's copy changed too");
});

test("a path that can't be synced is reported, the rest is synced, and the exit code is 1", () => {
  const src = freshSource("err");
  const dest = join(root, "err", "dest");
  // A file where the source has a folder fails the same way for every user, root included.
  tree(dest, { scripts: "in the way" });
  const r = fsync(src, dest);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /scripts/);
  assert.equal(readFileSync(join(dest, "scripts"), "utf8"), "in the way");
  assert.equal(readFileSync(join(dest, "docs/guide.md"), "utf8"), "# Guide\n");
  // Root can read any file, so the unreadable-file case only runs for other users.
  if (process.getuid?.() === 0) return;
  writeFileSync(join(src, "secret.txt"), "no");
  chmodSync(join(src, "secret.txt"), 0o000);
  try {
    const r2 = fsync(src, join(root, "err", "dest2"));
    assert.equal(r2.code, 1, r2.stdout + r2.stderr);
    assert.match(r2.stderr, /secret\.txt/);
    assert.equal(readFileSync(join(root, "err", "dest2", "docs/guide.md"), "utf8"), "# Guide\n");
  } finally {
    chmodSync(join(src, "secret.txt"), 0o644);
  }
});

test("--delete leaves alone the copy of a source folder it could not read", { skip: process.getuid?.() === 0 && "root can read any folder" }, () => {
  const src = freshSource("unread");
  const dest = join(root, "unread", "dest");
  tree(src, { "private/keep.txt": "backup me" });
  assert.equal(fsync(src, dest).code, 0);
  chmodSync(join(src, "private"), 0o000);
  try {
    const r = fsync(src, dest, "--delete");
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /private/);
    assert.equal(readFileSync(join(dest, "private/keep.txt"), "utf8"), "backup me", "--delete removed the backup of a folder it could not read");
  } finally {
    chmodSync(join(src, "private"), 0o755);
  }
});

test("a destination folder with ignored files is not replaced by a source file of the same name", () => {
  const src = freshSource("swap");
  const dest = join(root, "swap", "dest");
  tree(src, { local: "now a file" });
  tree(dest, { "local/.env": "SECRET=1" });
  const r = fsync(src, dest);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /local/);
  assert.equal(readFileSync(join(dest, "local/.env"), "utf8"), "SECRET=1");
});

test("a link to the destination's own folder can't hide a source inside it", () => {
  const top = join(root, "alias", "top");
  tree(join(top, "src"), { "keep.txt": "precious" });
  symlinkSync(top, join(root, "alias", "link"));
  const r = fsync(join(top, "src"), join(root, "alias", "link"), "--delete");
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(readFileSync(join(top, "src", "keep.txt"), "utf8"), "precious");
});

test("a link in the destination where the source has a folder is replaced, never written through", () => {
  const src = freshSource("dlink");
  const dest = join(root, "dlink", "dest");
  const outside = join(root, "dlink", "outside");
  tree(outside, { "guide.md": "not yours" });
  mkdirSync(dest, { recursive: true });
  symlinkSync(outside, join(dest, "docs"));
  assert.equal(fsync(src, dest).code, 0);
  assert.equal(readFileSync(join(outside, "guide.md"), "utf8"), "not yours", "the sync wrote through the link");
  assert.ok(!lstatSync(join(dest, "docs")).isSymbolicLink());
  assert.equal(readFileSync(join(dest, "docs/guide.md"), "utf8"), "# Guide\n");
});

test("a lock from a killed sync is taken over; a live one stops the second sync", async () => {
  const src = freshSource("lock");
  const dest = join(root, "lock", "dest");
  mkdirSync(dest, { recursive: true });
  const dead = spawn("node", ["-e", ""]);
  await new Promise((r) => dead.on("exit", r));
  writeFileSync(join(dest, ".filesync.lock"), JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }));
  const r = fsync(src, dest);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(existsSync(join(dest, ".filesync.lock")), false, "the lock was not released");
  assert.ok(existsSync(join(dest, "a.txt")));

  writeFileSync(join(src, "new.txt"), "new");
  writeFileSync(join(dest, ".filesync.lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const blocked = fsync(src, dest);
  assert.equal(blocked.code, 3, blocked.stdout + blocked.stderr);
  assert.equal(existsSync(join(dest, "new.txt")), false);

  // A lock caught half written, as when two syncs start together, belongs to a live sync.
  writeFileSync(join(dest, ".filesync.lock"), "");
  const half = fsync(src, dest);
  assert.equal(half.code, 3, half.stdout + half.stderr);
  assert.equal(existsSync(join(dest, "new.txt")), false);
});

test("a source inside the destination is refused, so --delete cannot remove it", () => {
  const top = join(root, "nest");
  const src = join(top, "src");
  tree(src, { "keep.txt": "precious" });
  const r = fsync(src, top, "--delete");
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(readFileSync(join(src, "keep.txt"), "utf8"), "precious");
});

test("an ignored folder in the destination that can't be read does not stop the sync", { skip: process.getuid?.() === 0 && "root can read any folder" }, () => {
  const src = freshSource("closed");
  const dest = join(root, "closed", "dest");
  tree(dest, { "node_modules/private/x.js": "local" });
  chmodSync(join(dest, "node_modules/private"), 0o000);
  try {
    const r = fsync(src, dest);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "alpha\n");
  } finally {
    chmodSync(join(dest, "node_modules/private"), 0o755);
  }
});

test("temporary files from a killed sync are cleaned up by the next one", () => {
  const src = freshSource("tmp");
  const dest = join(root, "tmp", "dest");
  assert.equal(fsync(src, dest).code, 0);
  writeFileSync(join(dest, "docs", ".filesync-tmp-4242-guide.md"), "# Gu");
  writeFileSync(join(dest, ".filesync-tmp-4242-a.txt"), "al");
  assert.equal(fsync(src, dest).code, 0);
  assert.deepEqual(listAll(dest).filter((p) => p.includes(".filesync-tmp-")), []);
  assert.ok(lstatSync(join(dest, "guide-link")).isSymbolicLink());
});
