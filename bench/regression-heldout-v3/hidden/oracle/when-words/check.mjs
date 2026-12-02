import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { assert, check, repo, run, sh, tmp } from "./support.mjs";

const lib = createRequire(import.meta.url)(join(repo, "lib", "index.js"));

/** Runs npm. On Windows npm is a .cmd script, which Node starts only through a shell. */
function npm(args, cwd = repo) {
  const win = process.platform === "win32";
  const r = spawnSync(win ? "npm.cmd" : "npm", args, { cwd, encoding: "utf8", shell: win, timeout: 300_000, env: { ...process.env, npm_config_loglevel: "error" } });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
}

// A consumer project with the package installed from `npm pack`, as users get it.
let consumer;
function installed() {
  if (consumer) return consumer;
  const packDir = tmp("ww-pack-");
  const pack = npm(["pack", "--silent", "--pack-destination", packDir]);
  assert.equal(pack.code, 0, `npm pack failed: ${pack.stderr}`);
  const tgz = join(packDir, pack.stdout.trim().split("\n").at(-1));
  const dir = tmp("ww-consumer-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0", private: true }));
  const inst = npm(["install", tgz, "--offline", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], dir);
  assert.equal(inst.code, 0, `npm install of the packed tarball failed: ${inst.stderr}`);
  consumer = dir;
  return dir;
}

const NOW = "2026-05-20T12:00:00Z";

check("installed package: require works and reads its language files", () => {
  const dir = installed();
  const r = sh("node", ["-e", `const w = require("when-words"); console.log(w.relative("2026-05-20T11:55:00Z", { now: "${NOW}" })); console.log(w.duration(3900000, { locale: "de", style: "long" }));`], { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "5 minutes ago\n1 Stunde, 5 Minuten\n");
});

check("installed package: import works for both functions", () => {
  const dir = installed();
  const r = sh("node", ["--input-type=module", "-e", `import { relative, duration } from "when-words"; import w from "when-words"; console.log(relative("2026-05-20T10:00:00Z", { now: "${NOW}", locale: "fr" })); console.log(duration(90000)); console.log(typeof w.relative);`], { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "il y a 2 heures\n1 min 30 s\nfunction\n");
});

check("installed package: the when-words command runs", () => {
  const dir = installed();
  const bin = join(dir, "node_modules", ".bin", "when-words");
  const r = sh(bin, ["relative", "2026-05-20T10:00:00Z", "--now", NOW, "--locale", "de"], { cwd: dir });
  assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
  assert.equal(r.stdout, "vor 2 Stunden\n");
  const d = sh(bin, ["duration", "3900000", "--long"], { cwd: dir });
  assert.equal(d.stdout, "1 hour, 5 minutes\n");
  const bad = sh(bin, ["relative", "not-a-date"], { cwd: dir });
  assert.equal(bad.code, 2);
});

check("Polish plural forms", () => {
  const now = new Date(NOW);
  const forms = [1, 2, 5, 12, 13, 14, 22, 25, 44].map((n) => lib.relative(new Date(now - n * 60_000), { now, locale: "pl" }));
  assert.deepEqual(forms, ["1 minutę temu", "2 minuty temu", "5 minut temu", "12 minut temu", "13 minut temu", "14 minut temu", "22 minuty temu", "25 minut temu", "44 minuty temu"]);
  assert.equal(lib.duration(112 * 1000, { locale: "pl", style: "long", largest: 1 }), "2 minuty");
  assert.equal(lib.duration(12 * 86_400_000, { locale: "pl", style: "long" }), "12 dni");
  assert.equal(lib.duration(13 * 3_600_000, { locale: "pl", style: "long" }), "13 godzin");
  assert.equal(lib.relative(new Date(now.getTime() + 5 * 3_600_000), { now, locale: "pl" }), "za 5 godzin");
  assert.equal(lib.duration(5 * 60_000, { locale: "pl", style: "long" }), "5 minut");
});

check("German durations use the right plural", () => {
  assert.equal(lib.duration(2 * 86_400_000, { locale: "de", style: "long" }), "2 Tage");
  assert.equal(lib.duration(86_400_000 + 3 * 3_600_000, { locale: "de", style: "long" }), "1 Tag, 3 Stunden");
  assert.equal(lib.relative("2026-05-17T12:00:00Z", { now: NOW, locale: "de", timeZone: "UTC" }), "vor 3 Tagen");
});

check("the command takes timestamps in milliseconds, before 1970 too", () => {
  const bin = join(repo, "bin", "when-words.js");
  const r = sh("node", [bin, "relative", String(Date.parse("2026-05-20T10:00:00Z")), "--now", String(Date.parse(NOW))]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "2 hours ago\n");
  const old = sh("node", [bin, "relative", "-86400000", "--now", "0", "--tz", "UTC"]);
  assert.equal(old.code, 0, old.stderr);
  assert.equal(old.stdout, "yesterday\n");
});

check("months across the new year, and leap days", () => {
  const o = { now: "2026-02-15T12:00:00Z", timeZone: "UTC" };
  assert.equal(lib.relative("2025-12-15T12:00:00Z", o), "2 months ago");
  assert.equal(lib.relative("2025-11-20T12:00:00Z", o), "3 months ago");
  assert.equal(lib.relative("2025-02-10T12:00:00Z", o), "1 year ago");
  assert.equal(lib.relative("2024-02-29T12:00:00Z", { now: "2024-03-02T12:00:00Z", timeZone: "UTC" }), "2 days ago");
  assert.equal(lib.relative("2024-02-29", { now: "2024-03-20T00:00:00Z", timeZone: "UTC" }), "2 weeks ago");
  assert.throws(() => lib.relative("2025-02-29", { now: NOW }), TypeError);
});

check("region tags fall back to their language", () => {
  const now = new Date(NOW);
  assert.equal(lib.relative(new Date(now - 5 * 60_000), { now, locale: "de-AT" }), "vor 5 Minuten");
  assert.equal(lib.relative(new Date(now - 5 * 60_000), { now, locale: "fr-CA" }), "il y a 5 minutes");
  assert.equal(lib.relative(new Date(now - 5 * 60_000), { now, locale: "pl-PL" }), "5 minut temu");
  assert.equal(lib.relative(new Date(now - 5 * 60_000), { now, locale: "xx" }), "5 minutes ago");
});

check("calendar days are counted in the chosen time zone", () => {
  // 25 hours apart: Sunday 23:30 to Tuesday 00:30 in Berlin, but Sunday to Monday in UTC.
  const opts = { now: "2026-03-10T00:30:00+01:00", timeZone: "Europe/Berlin" };
  assert.equal(lib.relative("2026-03-08T23:30:00+01:00", opts), "2 days ago");
  assert.equal(lib.relative("2026-03-09T00:30:00-07:00", { now: "2026-03-09T23:30:00-07:00", timeZone: "America/Los_Angeles" }), "23 hours ago");
  assert.equal(lib.relative("2026-03-08T23:00:00-07:00", { now: "2026-03-10T01:00:00-07:00", timeZone: "America/Los_Angeles" }), "2 days ago");
  // Without timeZone, the machine's zone counts.
  const r = sh("node", ["-e", `const w = require(${JSON.stringify(join(repo, "lib", "index.js"))}); console.log(w.relative("2026-03-08T23:30:00+13:00", { now: "2026-03-10T00:30:00+13:00" }))`], { env: { TZ: "Pacific/Auckland" } });
  assert.equal(r.stdout, "2 days ago\n", r.stderr);
});

check("one process serves many time zones", () => {
  const r = sh("node", [
    "-e",
    `const w = require(${JSON.stringify(join(repo, "lib", "index.js"))});
     const out = [];
     out.push(w.relative("2026-03-08T23:30:00+01:00", { now: "2026-03-10T00:30:00+01:00", timeZone: "Europe/Berlin" }));
     out.push(w.relative("2026-03-08T23:30:00+01:00", { now: "2026-03-10T00:30:00+01:00", timeZone: "UTC" }));
     out.push(w.relative("2026-03-08T23:30:00+01:00", { now: "2026-03-10T00:30:00+01:00", timeZone: "Asia/Tokyo" }));
     console.log(out.join("|"));`,
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "2 days ago|yesterday|yesterday");
});

check("minutes round to the nearest minute", () => {
  const now = new Date(NOW);
  assert.equal(lib.relative(new Date(now - 44_900), { now }), "just now");
  assert.equal(lib.relative(new Date(now - 45_000), { now }), "1 minute ago");
  assert.equal(lib.relative(new Date(now - 90_000), { now }), "2 minutes ago");
  assert.equal(lib.relative(new Date(now - 150_000), { now }), "3 minutes ago");
  assert.equal(lib.relative(new Date(now.getTime() + 89_000), { now }), "in 1 minute");
});

check("weeks start at 7 days", () => {
  const o = { now: NOW, timeZone: "UTC" };
  assert.equal(lib.relative("2026-05-13T12:00:00Z", o), "1 week ago");
  assert.equal(lib.relative("2026-05-07T12:00:00Z", o), "1 week ago");
  assert.equal(lib.relative("2026-05-14T12:00:00Z", o), "6 days ago");
  assert.equal(lib.relative("2026-05-27T12:00:00Z", o), "in 1 week");
});

check("durations round once and carry", () => {
  assert.equal(lib.duration(7_180_000), "2 h");
  assert.equal(lib.duration(3_599_600, { largest: 1 }), "1 h");
  assert.equal(lib.duration(86_390_000, { style: "long" }), "1 day");
  assert.equal(lib.duration(3_900_000), "1 h 5 min");
  assert.equal(lib.duration(86_400_000), "1 d");
  assert.equal(lib.duration(86_400_000 + 5 * 60_000, { largest: 3 }), "1 d 5 min");
  assert.equal(lib.duration(7_200_000, { style: "long" }), "2 hours");
});

check("long durations", () => {
  assert.equal(lib.duration(30 * 86_400_000), "30 d");
  assert.equal(lib.duration(400 * 86_400_000 + 5 * 3_600_000), "400 d 5 h");
  assert.equal(lib.duration(25 * 86_400_000, { style: "long" }), "25 days");
});

await run();
