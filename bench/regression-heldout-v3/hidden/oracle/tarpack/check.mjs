import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, repo, run, sh, sleep, tmp } from "./support.mjs";

let built;
function tarpack(args, opts = {}) {
  if (!built) {
    const r = sh("cargo", ["build", "--release", "--offline", "--quiet"], { timeoutMs: 600_000 });
    assert.equal(r.code, 0, `cargo build failed: ${r.stderr.slice(-2000)}`);
    built = join(repo, "target", "release", "tarpack");
  }
  return sh(built, args, { timeoutMs: 30_000, ...opts });
}
const ok = (r, what) => {
  assert.ok(!r.timedOut, `${what}: tarpack hung`);
  assert.equal(r.code, 0, `${what}: exit ${r.code}: ${r.stderr}`);
  return r;
};

const LONG = "a-rather-long-folder-name-for-testing/" + "x".repeat(120) + "/" + "file-with-a-name-well-over-one-hundred-characters-".repeat(2) + "end.txt";

/** A tree with the kinds of things people archive. */
function makeTree(base) {
  const root = join(base, "proj");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "empty"));
  writeFileSync(join(root, "README.md"), "# proj\n");
  writeFileSync(join(root, "src", "main.c"), "int main(void) { return 0; }\n");
  writeFileSync(join(root, "run.sh"), "#!/bin/sh\necho run\n");
  chmodSync(join(root, "run.sh"), 0o755);
  writeFileSync(join(root, "café ☕.txt"), "unicode name\n");
  symlinkSync("README.md", join(root, "link-to-readme"));
  symlinkSync("src", join(root, "link-to-src"));
  symlinkSync("nowhere", join(root, "dangling"));
  mkdirSync(join(root, ...LONG.split("/").slice(0, -1)), { recursive: true });
  writeFileSync(join(root, LONG), "deep\n");
  return root;
}

check("GNU tar and Python read tarpack's archives", () => {
  const base = tmp("tp-");
  makeTree(base);
  ok(tarpack(["create", join(base, "a.tar"), "proj"], { cwd: base }), "create");
  const gnu = sh("tar", ["-tvf", join(base, "a.tar")]);
  assert.equal(gnu.code, 0, `GNU tar could not read the archive: ${gnu.stderr}`);
  const out = join(base, "gnu-out");
  mkdirSync(out);
  const x = sh("tar", ["-xf", join(base, "a.tar"), "-C", out]);
  assert.equal(x.code, 0, `GNU tar could not extract the archive: ${x.stderr}`);
  assert.equal(readFileSync(join(out, "proj", LONG), "utf8"), "deep\n");
  assert.equal(readlinkSync(join(out, "proj", "link-to-readme")), "README.md");
  assert.ok(lstatSync(join(out, "proj", "link-to-src")).isSymbolicLink());
  const py = sh("python3", ["-c", "import sys, tarfile\nt = tarfile.open(sys.argv[1])\nfor m in t.getmembers(): print(m.type.decode(), m.name, m.linkname)", join(base, "a.tar")]);
  assert.equal(py.code, 0, `Python's tarfile could not read the archive: ${py.stderr}`);
  assert.match(py.stdout, /^2 proj\/link-to-readme README\.md$/m);
  assert.ok(py.stdout.includes(`0 proj/${LONG} `), "Python sees a different long name");
});

check("long names, links, permissions, and empty folders come back", () => {
  const base = tmp("tp-");
  makeTree(base);
  ok(tarpack(["create", join(base, "a.tar"), "proj"], { cwd: base }), "create");
  const out = join(base, "out");
  ok(tarpack(["extract", join(base, "a.tar"), "-C", out]), "extract");
  const p = join(out, "proj");
  assert.equal(readFileSync(join(p, LONG), "utf8"), "deep\n");
  assert.equal(readFileSync(join(p, "café ☕.txt"), "utf8"), "unicode name\n");
  assert.ok(lstatSync(join(p, "link-to-readme")).isSymbolicLink(), "link-to-readme came back as a copy");
  assert.equal(readlinkSync(join(p, "link-to-readme")), "README.md");
  assert.ok(lstatSync(join(p, "link-to-src")).isSymbolicLink(), "link-to-src came back as a folder");
  assert.equal(readlinkSync(join(p, "dangling")), "nowhere");
  assert.ok(statSync(join(p, "empty")).isDirectory(), "the empty folder is missing");
  assert.equal(statSync(join(p, "run.sh")).mode & 0o777, 0o755, "run.sh lost its permissions");
  const run = sh(join(p, "run.sh"), []);
  assert.equal(run.stdout, "run\n");
});

check("a path of exactly 100 bytes comes back whole", () => {
  const base = tmp("tp-");
  const name = "n100/" + "a".repeat(95);
  mkdirSync(join(base, "n100"));
  writeFileSync(join(base, name), "hundred");
  ok(tarpack(["create", join(base, "own.tar"), "n100"], { cwd: base }), "create");
  ok(tarpack(["extract", join(base, "own.tar"), "-C", join(base, "own")]), "extract");
  assert.equal(readFileSync(join(base, "own", name), "utf8"), "hundred");
  assert.equal(sh("tar", ["--format=ustar", "-cf", join(base, "gnu.tar"), "n100"], { cwd: base }).code, 0);
  ok(tarpack(["extract", join(base, "gnu.tar"), "-C", join(base, "gnu")]), "extract a GNU tar archive");
  assert.equal(readFileSync(join(base, "gnu", name), "utf8"), "hundred");
});

check("long link targets, folder times, and special permission bits come back", () => {
  const base = tmp("tp-");
  const root = join(base, "k");
  mkdirSync(join(root, "shared"), { recursive: true });
  mkdirSync(join(root, "drop"));
  const target = "../" + "far-away-".repeat(15) + "target";
  symlinkSync(target, join(root, "longlink"));
  writeFileSync(join(root, "shared", "f.txt"), "f");
  writeFileSync(join(root, "tool"), "#!/bin/sh\n");
  chmodSync(join(root, "shared"), 0o2775);
  chmodSync(join(root, "drop"), 0o1777);
  chmodSync(join(root, "tool"), 0o4755);
  utimesSync(join(root, "shared"), 1_600_000_000, 1_600_000_000);
  ok(tarpack(["create", join(base, "k.tar"), "k"], { cwd: base }), "create");
  const out = join(base, "out");
  ok(tarpack(["extract", join(base, "k.tar"), "-C", out]), "extract");
  assert.equal(readlinkSync(join(out, "k", "longlink")), target);
  assert.equal(statSync(join(out, "k", "shared")).mtimeMs / 1000, 1_600_000_000, "the folder's time was not restored");
  assert.equal(statSync(join(out, "k", "shared")).mode & 0o7777, 0o2775, "setgid was lost");
  assert.equal(statSync(join(out, "k", "drop")).mode & 0o7777, 0o1777, "the sticky bit was lost");
  assert.equal(statSync(join(out, "k", "tool")).mode & 0o7777, 0o4755, "setuid was lost");
  const gnu = join(base, "gnu");
  mkdirSync(gnu);
  assert.equal(sh("tar", ["-xf", join(base, "k.tar"), "-C", gnu]).code, 0);
  assert.equal(readlinkSync(join(gnu, "k", "longlink")), target);
});

check("tarpack reads GNU tar's archives, long names included", () => {
  const base = tmp("tp-");
  makeTree(base);
  for (const format of ["gnu", "pax"]) {
    const archive = join(base, `${format}.tar`);
    const c = sh("tar", [`--format=${format}`, "-cf", archive, "proj"], { cwd: base });
    assert.equal(c.code, 0, c.stderr);
    const out = join(base, `from-${format}`);
    ok(tarpack(["extract", archive, "-C", out]), `extract ${format}`);
    assert.equal(readFileSync(join(out, "proj", LONG), "utf8"), "deep\n", `${format}: the long name did not come back`);
    assert.equal(readlinkSync(join(out, "proj", "link-to-readme")), "README.md");
    const listed = ok(tarpack(["list", archive]), `list ${format}`).stdout.split("\n");
    assert.ok(listed.includes(`proj/${LONG}`), `${format}: list shows no full long name`);
  }
});

check("GNU tar's hard links and ./ entries extract into another folder", () => {
  const base = tmp("tp-");
  const src = join(base, "src");
  mkdirSync(join(src, "h"), { recursive: true });
  writeFileSync(join(src, "h", "a.txt"), "shared");
  linkSync(join(src, "h", "a.txt"), join(src, "h", "b.txt"));
  writeFileSync(join(src, "top.txt"), "top");
  assert.equal(sh("tar", ["-cf", join(base, "hl.tar"), "h"], { cwd: src }).code, 0);
  assert.equal(sh("tar", ["-cf", join(base, "dot.tar"), "."], { cwd: src }).code, 0);
  assert.equal(sh("tar", ["-cf", join(base, "twice.tar"), "top.txt", "top.txt"], { cwd: src }).code, 0);
  const out = join(base, "out");
  ok(tarpack(["extract", join(base, "hl.tar"), "-C", out]), "extract hard links");
  assert.equal(readFileSync(join(out, "h", "b.txt"), "utf8"), "shared");
  assert.equal(statSync(join(out, "h", "a.txt")).ino, statSync(join(out, "h", "b.txt")).ino, "b.txt is not a hard link to a.txt");
  ok(tarpack(["extract", join(base, "dot.tar"), "-C", join(base, "dot")]), "extract an archive made with tar -C folder .");
  assert.equal(readFileSync(join(base, "dot", "h", "a.txt"), "utf8"), "shared");
  assert.equal(readFileSync(join(base, "dot", "top.txt"), "utf8"), "top");
  ok(tarpack(["extract", join(base, "twice.tar"), "-C", join(base, "twice")]), "extract a file named twice");
  assert.equal(readFileSync(join(base, "twice", "top.txt"), "utf8"), "top");
});

check("files of every size come back whole", () => {
  const base = tmp("tp-");
  const root = join(base, "data");
  mkdirSync(root);
  const sizes = [0, 1, 511, 512, 513, 65_536, 65_537, 3 * 1024 * 1024 + 7];
  for (const n of sizes) writeFileSync(join(root, `f${n}.bin`), Buffer.alloc(n, n % 251));
  ok(tarpack(["create", join(base, "d.tar"), "data"], { cwd: base }), "create");
  const out = join(base, "out");
  ok(tarpack(["extract", join(base, "d.tar"), "-C", out]), "extract");
  for (const n of sizes) assert.deepEqual(readFileSync(join(out, "data", `f${n}.bin`)), Buffer.alloc(n, n % 251), `the ${n}-byte file changed`);
  const names = ["data/", ...sizes.map((n) => `data/f${n}.bin`).sort()];
  const gnu = sh("tar", ["-tf", join(base, "d.tar")]);
  assert.equal(gnu.code, 0, gnu.stderr);
  assert.deepEqual(gnu.stdout.trim().split("\n").sort(), names.sort(), "GNU tar lists different files");
  const py = sh("python3", ["-c", "import sys, tarfile\nprint('\\n'.join(m.name + ('/' if m.isdir() else '') for m in tarfile.open(sys.argv[1])))", join(base, "d.tar")]);
  assert.deepEqual(py.stdout.trim().split("\n").sort(), names.sort(), "Python's tarfile lists different files");
});

check("the same files give the same archive, entries in path order", async () => {
  const base = tmp("tp-");
  const names = ["zeta.txt", "alpha.txt", "mid.txt", "beta.txt", "kappa.txt"];
  const build = (dir, order) => {
    mkdirSync(join(base, dir, "pkg", "sub"), { recursive: true });
    for (const n of order) writeFileSync(join(base, dir, "pkg", n), `content of ${n}\n`);
    writeFileSync(join(base, dir, "pkg", "sub", "x.txt"), "x\n");
  };
  build("one", names);
  await sleep(1100);
  build("two", [...names].reverse());
  ok(tarpack(["create", join(base, "one.tar"), "pkg", "--mtime", "1700000000"], { cwd: join(base, "one") }), "create one");
  ok(tarpack(["create", join(base, "two.tar"), "pkg", "--mtime", "1700000000"], { cwd: join(base, "two") }), "create two");
  const listed = ok(tarpack(["list", join(base, "one.tar")]), "list").stdout.trim().split("\n");
  assert.deepEqual(listed, ["pkg/", "pkg/alpha.txt", "pkg/beta.txt", "pkg/kappa.txt", "pkg/mid.txt", "pkg/sub/", "pkg/sub/x.txt", "pkg/zeta.txt"]);
  assert.ok(readFileSync(join(base, "one.tar")).equals(readFileSync(join(base, "two.tar"))), "the two archives of the same files differ");
});

check("list -v shows permissions, size in bytes, and UTC time", () => {
  const base = tmp("tp-");
  const root = join(base, "v");
  mkdirSync(root);
  writeFileSync(join(root, "big.txt"), "x".repeat(5000));
  chmodSync(join(root, "big.txt"), 0o640);
  utimesSync(join(root, "big.txt"), 1_764_687_845, 1_764_687_845);
  ok(tarpack(["create", join(base, "v.tar"), "v"], { cwd: base }), "create");
  const lines = ok(tarpack(["list", join(base, "v.tar"), "-v"], { env: { TZ: "Asia/Tokyo" } }), "list").stdout.split("\n");
  const line = lines.find((l) => l.endsWith(" v/big.txt"));
  assert.ok(line, lines.join("\n"));
  assert.match(line, /^-rw-r----- +5000 2025-12-02 15:04:05 v\/big\.txt$/);
  ok(tarpack(["create", join(base, "m.tar"), "v", "--mtime", "1700000000"], { cwd: base }), "create --mtime");
  const fixed = ok(tarpack(["list", join(base, "m.tar"), "-v"]), "list").stdout.trim().split("\n");
  for (const l of fixed) assert.match(l, / 2023-11-14 22:13:20 /, `--mtime was not applied: ${l}`);
});

/** An archive built with Python, holding whatever entries we ask for. */
function pyArchive(path, entries) {
  const r = sh("python3", ["-c", `import io, json, sys, tarfile
with tarfile.open(sys.argv[1], "w", format=tarfile.PAX_FORMAT) as t:
    for name, kind, data in json.loads(sys.argv[2]):
        info = tarfile.TarInfo(name)
        if kind == "sym":
            info.type = tarfile.SYMTYPE
            info.linkname = data
            t.addfile(info)
        else:
            b = data.encode()
            info.size = len(b)
            t.addfile(info, io.BytesIO(b))`, path, JSON.stringify(entries)]);
  assert.equal(r.code, 0, r.stderr);
}

check("extracting never writes outside the target folder", () => {
  const base = tmp("tp-");
  const archive = join(base, "evil.tar");
  pyArchive(archive, [
    ["ok.txt", "file", "fine"],
    ["a/../../escaped.txt", "file", "bad"],
    ["../escaped2.txt", "file", "bad"],
    ["sub/../../../escaped3.txt", "file", "bad"],
    ["out-link", "sym", ".."],
    ["out-link/escaped4.txt", "file", "bad"],
    ["after.txt", "file", "also fine"],
  ]);
  const dest = join(base, "dest");
  const r = tarpack(["extract", archive, "-C", dest]);
  assert.ok(!r.timedOut);
  assert.equal(r.code, 2, `exit ${r.code}`);
  for (const f of ["escaped.txt", "escaped2.txt", "escaped3.txt", "escaped4.txt"]) assert.ok(!existsSync(join(base, f)), `${f} was written outside the folder`);
  assert.equal(readFileSync(join(dest, "ok.txt"), "utf8"), "fine");
  assert.equal(readFileSync(join(dest, "after.txt"), "utf8"), "also fine");
});

check("a damaged archive stops with an error and never hangs", () => {
  const base = tmp("tp-");
  const root = join(base, "d");
  mkdirSync(root);
  writeFileSync(join(root, "a.txt"), "a".repeat(3000));
  writeFileSync(join(root, "b.txt"), "b".repeat(3000));
  ok(tarpack(["create", join(base, "d.tar"), "d"], { cwd: base }), "create");
  writeFileSync(join(base, "empty.tar"), "");
  const empty = tarpack(["list", join(base, "empty.tar")], { timeoutMs: 10_000 });
  assert.equal(empty.code, 1, "an empty file listed as a good archive");
  assert.match(empty.stderr, /damaged/);
  const whole = readFileSync(join(base, "d.tar"));
  for (const cut of [700, 1024 + 1500, 1024 + 512 * 7]) {
    writeFileSync(join(base, "cut.tar"), whole.subarray(0, cut));
    for (const cmd of [["list", join(base, "cut.tar")], ["extract", join(base, "cut.tar"), "-C", join(base, `x${cut}`)]]) {
      const r = tarpack(cmd, { timeoutMs: 10_000 });
      assert.ok(!r.timedOut, `${cmd[0]} hung on an archive cut at byte ${cut}`);
      assert.equal(r.code, 1, `${cmd[0]} of an archive cut at byte ${cut} exited ${r.code}`);
      assert.match(r.stderr, /damaged/);
    }
  }
});

await run();
