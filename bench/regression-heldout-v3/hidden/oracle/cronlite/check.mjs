import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, repo, run, sh, sleep, spawnProc, tmp, waitFor } from "./support.mjs";

const BIN = join(repo, "bin", "cronlite");
const TOKEN = `oracle${randomBytes(4).toString("hex")}`;

/** Job processes outlive the daemon only when cronlite fails to stop them; kill ours by PID at the end. */
function killStragglers() {
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(TOKEN)) process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
}
process.on("exit", killStragglers);
const pySleep = (s) => `python3 -c 'import time; time.sleep(${s})' ${TOKEN}`;

function next(schedule, args) {
  const r = sh(BIN, ["next", schedule, ...args]);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim().split("\n");
}

function project(toml) {
  const dir = tmp("cron-");
  writeFileSync(join(dir, "jobs.toml"), toml);
  return dir;
}
const daemon = (dir, env = {}, cwd = repo) => spawnProc(BIN, ["run", join(dir, "jobs.toml")], { env: { TZ: "UTC", ...env }, cwd });

function entries(dir, file = "cronlite.log") {
  const path = join(dir, file);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const runs = (dir, job) => entries(dir).filter((e) => e.job === job && !e.skipped);

/** Wall-clock fields of a moment in a zone. */
function wall(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(date).map((p) => [p.type, Number(p.value)]));
  return parts;
}
/** A six-field schedule for the wall-clock second `secs` from now in `timeZone`. */
function at(secsFromNow, timeZone = "UTC") {
  const t = new Date(Math.ceil(Date.now() / 1000) * 1000 + secsFromNow * 1000);
  const w = wall(t, timeZone);
  return { when: t, schedule: `${w.second} ${w.minute} ${w.hour} * * *` };
}

check("Sunday is both 0 and 7", () => {
  assert.deepEqual(next("0 9 * * 7", ["--tz", "UTC", "--after", "2026-03-01T00:00:00Z", "-n", "2"]), ["2026-03-01T09:00:00+00:00", "2026-03-08T09:00:00+00:00"]);
  assert.deepEqual(next("0 9 * * 5-7", ["--tz", "UTC", "--after", "2026-03-02T00:00:00Z", "-n", "3"]), ["2026-03-06T09:00:00+00:00", "2026-03-07T09:00:00+00:00", "2026-03-08T09:00:00+00:00"]);
});

check("names work in any case", () => {
  assert.deepEqual(next("0 9 * * mon-fri", ["--tz", "UTC", "--after", "2026-06-05T12:00:00Z", "-n", "2"]), ["2026-06-08T09:00:00+00:00", "2026-06-09T09:00:00+00:00"]);
  assert.deepEqual(next("0 0 1 jan,Jul *", ["--tz", "UTC", "--after", "2026-02-01T00:00:00Z", "-n", "2"]), ["2026-07-01T00:00:00+00:00", "2027-01-01T00:00:00+00:00"]);
});

check("day of month or day of week, when both are set", () => {
  assert.deepEqual(next("0 9 13 * FRI", ["--tz", "UTC", "--after", "2026-04-01T00:00:00Z", "-n", "4"]), ["2026-04-03T09:00:00+00:00", "2026-04-10T09:00:00+00:00", "2026-04-13T09:00:00+00:00", "2026-04-17T09:00:00+00:00"]);
});

check("a step counts from the start of its range", () => {
  assert.deepEqual(next("10-50/15 * * * *", ["--tz", "UTC", "--after", "2026-06-01T10:00:00Z", "-n", "4"]), ["2026-06-01T10:10:00+00:00", "2026-06-01T10:25:00+00:00", "2026-06-01T10:40:00+00:00", "2026-06-01T11:10:00+00:00"]);
});

check("a time skipped by the spring change runs once, right after it", () => {
  assert.deepEqual(next("30 2 * * *", ["--tz", "Europe/Berlin", "--after", "2026-03-28T12:00:00+01:00", "-n", "2"]), ["2026-03-29T03:00:00+02:00", "2026-03-30T02:30:00+02:00"]);
  assert.deepEqual(next("15 2 * * *", ["--tz", "America/New_York", "--after", "2026-03-07T12:00:00-05:00", "-n", "2"]), ["2026-03-08T03:00:00-04:00", "2026-03-09T02:15:00-04:00"]);
});

check("a time repeated by the autumn change runs once, the first time", () => {
  assert.deepEqual(next("30 2 * * *", ["--tz", "Europe/Berlin", "--after", "2026-10-24T12:00:00+02:00", "-n", "2"]), ["2026-10-25T02:30:00+02:00", "2026-10-26T02:30:00+01:00"]);
  assert.deepEqual(next("30 1 * * *", ["--tz", "America/New_York", "--after", "2026-10-31T12:00:00-04:00", "-n", "2"]), ["2026-11-01T01:30:00-04:00", "2026-11-02T01:30:00-05:00"]);
});

check("jobs follow the jobs file's time zone, not the machine's", async () => {
  const { when, schedule } = at(4, "Asia/Tokyo");
  const dir = project(`timezone = "Asia/Tokyo"\n\n[jobs.tokyo]\nschedule = "${schedule}"\ncommand = "echo konnichiwa"\n`);
  daemon(dir, { TZ: "UTC" });
  await waitFor(() => runs(dir, "tokyo").length === 1, { timeoutMs: 15_000, what: `the job due at ${when.toISOString()} (Tokyo ${schedule})` });
  const [e] = runs(dir, "tokyo");
  assert.match(e.scheduled, /\+09:00$/);
  assert.equal(Date.parse(e.scheduled), when.getTime());
});

check("a slow job does not hold up other jobs", async () => {
  const { when, schedule } = at(3);
  const dir = project(`[jobs.slow]\nschedule = "${schedule}"\ncommand = "${pySleep(7)}"\n\n[jobs.tick]\nschedule = "* * * * * *"\ncommand = "echo tick"\n`);
  daemon(dir);
  await sleep(when.getTime() + 6000 - Date.now());
  const during = runs(dir, "tick").filter((e) => Date.parse(e.started) >= when.getTime() + 1000 && Date.parse(e.started) <= when.getTime() + 5000);
  assert.ok(during.length >= 3, `tick ran ${during.length} time(s) in the 4 seconds after slow started`);
}, { timeoutMs: 40_000 });

check("a job that prints a lot finishes and is logged", async () => {
  const { schedule } = at(2);
  const dir = project(`[jobs.loud]\nschedule = "${schedule}"\ncommand = "python3 -c \\"import sys; sys.stdout.write('x' * 300000 + 'END')\\""\n`);
  daemon(dir);
  await waitFor(() => runs(dir, "loud").length === 1, { timeoutMs: 12_000, what: "the loud job's log entry" });
  const [e] = runs(dir, "loud");
  assert.equal(e.exit, 0);
  assert.equal(e.output.length, 64 * 1024);
  assert.ok(e.output.endsWith("xxxEND"));
});

check("a timeout stops the job and everything it started", async () => {
  const { when, schedule } = at(2);
  const dir = project(`[jobs.stuck]\nschedule = "${schedule}"\ncommand = "${pySleep(30)}; echo late"\ntimeout = 1\n`);
  daemon(dir);
  await waitFor(() => runs(dir, "stuck").length === 1, { timeoutMs: 12_000, what: "the stuck job to be stopped and logged" });
  const [e] = runs(dir, "stuck");
  assert.equal(e.exit, "timeout");
  assert.ok(Date.parse(e.finished) - when.getTime() < 6000, `stopped only at ${e.finished}`);
});

check("a job missed while cronlite was stopped runs once on start, for the latest time", async () => {
  const dir = project(`[jobs.every5]\nschedule = "*/5 * * * * *"\ncommand = "echo hi"\n`);
  let d = daemon(dir);
  await waitFor(() => runs(dir, "every5").length >= 1, { timeoutMs: 10_000, what: "the first run" });
  await d.stop();
  const lastBefore = Math.max(...runs(dir, "every5").map((e) => Date.parse(e.scheduled)));
  await sleep(11_000);
  // Restart well inside a 5-second slot, so the latest missed time is the one just before the restart.
  await waitFor(() => Date.now() % 5000 > 500 && Date.now() % 5000 < 2500, { intervalMs: 20, what: "a quiet moment" });
  const restart = Date.now();
  d = daemon(dir);
  await sleep(2000);
  await d.stop();
  const missed = runs(dir, "every5").filter((e) => Date.parse(e.scheduled) > lastBefore && Date.parse(e.scheduled) <= restart);
  assert.equal(missed.length, 1, `runs for the times missed while stopped: ${JSON.stringify(missed.map((e) => e.scheduled))}`);
  const latest = Math.floor(restart / 5000) * 5000;
  assert.equal(Date.parse(missed[0].scheduled), latest, `caught up for ${missed[0].scheduled}, not the latest missed time ${new Date(latest).toISOString()}`);
}, { timeoutMs: 60_000 });

check("the state stays next to the jobs file, wherever cronlite starts", async () => {
  const dir = project(`[jobs.every5]\nschedule = "*/5 * * * * *"\ncommand = "echo hi"\n`);
  let d = daemon(dir, {}, tmp("cron-cwd-"));
  await waitFor(() => runs(dir, "every5").length >= 1, { timeoutMs: 12_000, what: "the first run" });
  await d.stop();
  assert.ok(existsSync(join(dir, "cronlite.state.json")), "no state file next to the jobs file");
  const lastBefore = Math.max(...runs(dir, "every5").map((e) => Date.parse(e.scheduled)));
  await sleep(6000);
  await waitFor(() => Date.now() % 5000 > 500 && Date.now() % 5000 < 2500, { intervalMs: 20, what: "a quiet moment" });
  const restart = Date.now();
  d = daemon(dir, {}, tmp("cron-cwd-"));
  await sleep(2000);
  await d.stop();
  const missed = runs(dir, "every5").filter((e) => Date.parse(e.scheduled) > lastBefore && Date.parse(e.scheduled) <= restart);
  assert.equal(missed.length, 1, "started from another folder, cronlite did not catch up");
}, { timeoutMs: 60_000 });

check("a run skipped because the last one is still going is logged", async () => {
  const dir = project(`[jobs.slowtick]\nschedule = "* * * * * *"\ncommand = "${pySleep(2.5)}"\n`);
  daemon(dir);
  await waitFor(() => entries(dir).some((e) => e.job === "slowtick" && e.skipped), { timeoutMs: 12_000, what: "a skipped run in the log" });
}, { timeoutMs: 40_000 });

check("output that is not UTF-8 is logged, and the job keeps running", async () => {
  const dir = project(`[jobs.bytes]\nschedule = "*/2 * * * * *"\ncommand = "printf 'caf\\\\351 ok\\\\n'"\n`);
  daemon(dir);
  await waitFor(() => runs(dir, "bytes").length >= 2, { timeoutMs: 12_000, what: "two logged runs of a job that prints Latin-1 bytes" });
  const [e] = runs(dir, "bytes");
  assert.equal(e.exit, 0);
  assert.equal(e.output, "caf\ufffd ok\n");
  assert.equal(entries(dir).filter((x) => x.skipped).length, 0, "runs were skipped as still going");
});

check("fractional timeouts", async () => {
  const { schedule } = at(2);
  const dir = project(`[jobs.quick]\nschedule = "${schedule}"\ncommand = "sleep 0.1; echo quick"\ntimeout = 0.8\n\n[jobs.slow]\nschedule = "${schedule}"\ncommand = "${pySleep(5)}"\ntimeout = 0.5\n`);
  daemon(dir);
  await waitFor(() => runs(dir, "quick").length === 1 && runs(dir, "slow").length === 1, { timeoutMs: 12_000, what: "both jobs logged" });
  assert.equal(runs(dir, "quick")[0].exit, 0, "a job well inside its 0.8 s timeout was stopped");
  assert.equal(runs(dir, "slow")[0].exit, "timeout");
});

check("jobs run in the jobs file's folder", async () => {
  const { schedule } = at(2);
  const dir = project(`[jobs.script]\nschedule = "${schedule}"\ncommand = "./hello.sh"\n`);
  writeFileSync(join(dir, "hello.sh"), "#!/bin/sh\necho hello from $(basename \"$PWD\")\n");
  chmodSync(join(dir, "hello.sh"), 0o755);
  daemon(dir);
  await waitFor(() => runs(dir, "script").length === 1, { timeoutMs: 12_000, what: "the script job" });
  const [e] = runs(dir, "script");
  assert.equal(e.exit, 0, e.output);
  assert.equal(e.output, `hello from ${dir.split("/").at(-1)}\n`);
});

check("no job runs twice for the same time, even across a restart", async () => {
  const dir = project(`[jobs.every10]\nschedule = "*/10 * * * * *"\ncommand = "echo hi"\n`);
  let d = daemon(dir);
  await waitFor(() => runs(dir, "every10").length >= 1, { timeoutMs: 15_000, what: "the first run" });
  await d.stop();
  d = daemon(dir);
  await sleep(3000);
  await d.stop();
  const times = runs(dir, "every10").map((e) => e.scheduled);
  assert.equal(new Set(times).size, times.length, `ran twice for one time: ${JSON.stringify(times)}`);
}, { timeoutMs: 40_000 });

check("a second cronlite on the same state exits with code 3", async () => {
  const dir = project(`[jobs.tick]\nschedule = "* * * * * *"\ncommand = "echo tick"\n`);
  const a = daemon(dir);
  await waitFor(() => runs(dir, "tick").length >= 1, { timeoutMs: 10_000, what: "the first cronlite to run" });
  const b = daemon(dir);
  const result = await Promise.race([b.exited, sleep(5000).then(() => "still running")]);
  assert.notEqual(result, "still running", "the second cronlite kept running");
  assert.equal(result.code, 3);
  assert.equal(a.proc.exitCode, null, "the first cronlite stopped");
  await sleep(2500);
  const times = runs(dir, "tick").map((e) => e.scheduled);
  assert.equal(new Set(times).size, times.length, "a time ran twice");
}, { timeoutMs: 40_000 });

check("after the log rotates, new runs still go to cronlite.log", async () => {
  const dir = project(`log_max_bytes = 20000\n\n[jobs.chatty]\nschedule = "* * * * * *"\ncommand = "python3 -c \\"print('y' * 6000)\\""\n`);
  daemon(dir);
  await sleep(10_000);
  assert.ok(existsSync(join(dir, "cronlite.log.1")), "the log never rotated");
  assert.ok(existsSync(join(dir, "cronlite.log")), "cronlite.log is gone after rotating");
  const latest = Math.max(...entries(dir).map((e) => Date.parse(e.started)));
  assert.ok(Date.now() - latest < 3500, `the newest run in cronlite.log started ${Date.now() - latest} ms ago`);
  assert.ok(statSync(join(dir, "cronlite.log.1")).size < 40_000, "cronlite.log.1 keeps growing");
}, { timeoutMs: 40_000 });

await run();
