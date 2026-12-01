// Trace validation, the code half. Real `va` processes run eight scenarios and write their steps to the run dir
// (step() in src/core/canFail.ts). This test turns those traces into specs/can-fail/CanFailTraces.tla and one
// config per scenario, and fails if they differ from the committed files: a change to the steps the code
// takes shows up here. The model half runs in `npm run formal`: TLC checks each trace against CanFail through
// CanFailTrace.tla. To record the traces again after an intended change:
//
//   npx vitest run test/canfail-trace.test.ts -u
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
// A private build, so this file never reads dist/ while another test file rebuilds it.
const OUT = join(ROOT, "node_modules", ".cache", `va-test-trace-${process.pid}`);
const CLI = join(OUT, "cli.js");
const SPECS = join("..", "specs", "can-fail");

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.build.json"), "--outDir", OUT], { cwd: ROOT, stdio: "ignore" });
  writeFileSync(join(OUT, "package.json"), '{ "type": "module" }\n');
});
afterAll(() => {
  rmSync(OUT, { recursive: true, force: true });
  cleanupTemp();
});

// Fails when the given file holds the break. With <dir>/<tag>-<pass>-hold present it writes <dir>/<tag>-<pass>
// and waits before deciding, so the test can act mid-pass.
const CHECK = `
const fs = require("node:fs"), path = require("node:path");
const [dir, file, tag] = process.argv.slice(2);
const read = () => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const pass = read().includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, tag + "-" + pass), "");
const hold = path.join(dir, tag + "-" + pass + "-hold");
const until = Date.now() + 30000;
while (fs.existsSync(hold) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(read().includes("BROKEN") ? 1 : 0);
`;

// Edits a.txt, deletes old.txt, and creates new.txt.
const PATCH = ["--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-a original", "+a BROKEN", "--- a/old.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-old original", "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+new BROKEN", ""].join("\n");

interface Event {
  step: string;
  file?: string;
  outcome?: string;
  n?: number;
  files?: string[];
}

interface Scenario {
  /** TLA+ identifier prefix and config name. */
  key: string;
  name: string;
  about: string;
  files: string[];
  missing: string[];
  runs: string[];
  restorers: string[];
  traced: string;
  tracedTargets: string[];
  otherTargets: string[];
  edits: number;
  kills: number;
  interrupts: number;
  trace: Event[];
}

class Bench {
  readonly repo: string;
  readonly side: string;
  private seen = new Set<string>();

  constructor(files: Record<string, string>) {
    this.repo = makeRepo(files);
    this.side = tempDir("va-trace-");
    writeFileSync(join(this.side, "check.cjs"), CHECK);
    writeFileSync(join(this.side, "break.diff"), PATCH);
  }

  check(file: string, tag: string): string[] {
    return ["--", "node", join(this.side, "check.cjs"), this.side, file, tag];
  }

  edit(file: string): string[] {
    return ["can-fail", "--edit", file, "--find", "original", "--replace", "BROKEN"];
  }

  patch(): string[] {
    return ["can-fail", "--patch", join(this.side, "break.diff")];
  }

  hold(name: string): void {
    writeFileSync(join(this.side, `${name}-hold`), "");
  }

  release(name: string): void {
    rmSync(join(this.side, `${name}-hold`), { force: true });
  }

  async reached(name: string): Promise<void> {
    const file = join(this.side, name);
    const until = Date.now() + 30_000;
    while (!existsSync(file)) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${name}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  va(args: string[], env: Record<string, string> = {}): { child: ChildProcess; done: Promise<{ code: number | null; signal: string | null }> } {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: this.repo, env: { ...process.env, NO_COLOR: "1", ...env }, stdio: "ignore" });
    return { child, done: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal }))) };
  }

  /**
   * Edits a file the way a person would, and records the edit in the running process's trace at the exact
   * point it happens. The test is the only editor, so the trace spec allows edits only where the trace has them.
   */
  editFile(file: string, content: string): void {
    const running = traceFiles(join(this.repo, ".verify", "runs")).filter((f) => !this.seen.has(f));
    expect(running, "exactly one running trace").toHaveLength(1);
    writeFileSync(join(this.repo, file), content);
    appendFileSync(running[0]!, JSON.stringify({ step: "edit", file }) + "\n");
  }

  /** The trace a process started since the last call wrote. */
  newTrace(): Event[] {
    const all = traceFiles(join(this.repo, ".verify", "runs"));
    const fresh = all.filter((f) => !this.seen.has(f));
    for (const f of fresh) this.seen.add(f);
    expect(fresh, "exactly one new trace").toHaveLength(1);
    return readFileSync(fresh[0]!, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Event);
  }
}

function traceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ndjson"))
    .map((f) => join(dir, f))
    .sort();
}

const PATCH_REPO = { "a.txt": "a original\n", "old.txt": "old original\n" };
const PATCH_FILES = { files: ["a.txt", "new.txt", "old.txt"], missing: ["new.txt"] };

async function record(): Promise<Scenario[]> {
  const out: Scenario[] = [];
  const base = { edits: 0, kills: 0, interrupts: 0, restorers: [] as string[], otherTargets: [] as string[] };

  {
    const b = new Bench(PATCH_REPO);
    expect((await b.va([...b.patch(), ...b.check("a.txt", "A")]).done).code).toBe(0);
    out.push({ ...base, ...PATCH_FILES, key: "run", name: "run", about: "A run whose break edits, deletes, and creates a file.", runs: ["r1"], traced: "r1", tracedTargets: PATCH_FILES.files, trace: b.newTrace() });
  }
  {
    const b = new Bench(PATCH_REPO);
    expect((await b.va([...b.patch(), ...b.check("a.txt", "A")], { VA_FAULT: "broken-pass" }).done).signal).toBe("SIGKILL");
    out.push({ ...base, ...PATCH_FILES, key: "killed", name: "killed", about: "The same run, killed with SIGKILL after its broken pass.", runs: ["r1"], traced: "r1", tracedTargets: PATCH_FILES.files, trace: b.newTrace() });
    expect((await b.va(["restore"]).done).code).toBe(0);
    out.push({
      ...base,
      ...PATCH_FILES,
      key: "restoreAfterKill",
      name: "restore-after-kill",
      about: "`va restore` after that kill: it takes the lock and restores the dead run's files.",
      runs: ["r1"],
      restorers: ["v1"],
      kills: 1,
      traced: "v1",
      tracedTargets: [],
      otherTargets: PATCH_FILES.files,
      trace: b.newTrace(),
    });
  }
  {
    const b = new Bench(PATCH_REPO);
    b.hold("A-broken");
    const run = b.va([...b.patch(), ...b.check("a.txt", "A")]);
    await b.reached("A-broken");
    run.child.kill("SIGTERM");
    expect((await run.done).code).toBe(143);
    b.release("A-broken");
    out.push({ ...base, ...PATCH_FILES, key: "interrupted", name: "interrupted", about: "SIGTERM during the broken pass: the handler restores the files and releases the lock.", runs: ["r1"], traced: "r1", tracedTargets: PATCH_FILES.files, interrupts: 1, trace: b.newTrace() });
  }
  {
    const b = new Bench({ "a.txt": "a original\n" });
    b.hold("A-broken");
    const run = b.va([...b.edit("a.txt"), ...b.check("a.txt", "A")]);
    await b.reached("A-broken");
    b.editFile("a.txt", "someone's edit\n");
    b.release("A-broken");
    expect((await run.done).signal).toBeNull();
    out.push({ ...base, files: ["a.txt"], missing: [], key: "editDuringBreak", name: "edit-during-break", about: "Someone edits a.txt while the break is applied; the restore leaves the edit.", runs: ["r1"], traced: "r1", tracedTargets: ["a.txt"], edits: 1, trace: b.newTrace() });
  }
  {
    const b = new Bench({ "a.txt": "a original\n" });
    b.hold("A-clean");
    const run = b.va([...b.edit("a.txt"), ...b.check("a.txt", "A")]);
    await b.reached("A-clean");
    b.editFile("a.txt", "someone's edit\n");
    b.release("A-clean");
    expect((await run.done).code).toBe(1);
    out.push({ ...base, files: ["a.txt"], missing: [], key: "editDuringCleanPass", name: "edit-during-clean-pass", about: "Someone edits a.txt during the clean pass; the break stops before writing it.", runs: ["r1"], traced: "r1", tracedTargets: ["a.txt"], edits: 1, trace: b.newTrace() });
  }
  {
    const b = new Bench({ "a.txt": "a original\n" });
    b.hold("A-broken");
    const first = b.va([...b.edit("a.txt"), ...b.check("a.txt", "A")]);
    await b.reached("A-broken");
    b.newTrace();
    expect((await b.va([...b.edit("a.txt"), ...b.check("a.txt", "B")]).done).code).toBe(1);
    const refused = b.newTrace();
    b.release("A-broken");
    expect((await first.done).code).toBe(0);
    out.push({ ...base, files: ["a.txt"], missing: [], key: "refused", name: "refused", about: "A second run while the first holds the lock: it refuses.", runs: ["r1", "r2"], traced: "r2", tracedTargets: ["a.txt"], otherTargets: ["a.txt"], trace: refused });
  }
  {
    const b = new Bench({ "a.txt": "a original\n", "b.txt": "b original\n" });
    const go = join(b.side, "go");
    const p = b.va([...b.edit("b.txt"), ...b.check("b.txt", "P")], { VA_PAUSE: `listed#1@${go}` });
    await b.reached("go.paused");
    expect((await b.va([...b.edit("a.txt"), ...b.check("a.txt", "R1")], { VA_FAULT: "break-file#1" }).done).signal).toBe("SIGKILL");
    b.hold("R2-broken");
    const r2 = b.va([...b.edit("a.txt"), ...b.check("a.txt", "R2")]);
    await b.reached("R2-broken");
    writeFileSync(go, "");
    expect((await p.done).code).toBe(1);
    b.release("R2-broken");
    expect((await r2.done).code).toBe(0);
    const traces = traceFiles(join(b.repo, ".verify", "runs")).map((f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Event));
    const backedOff = traces.find((t) => t.some((e) => e.step === "backed-off"));
    expect(backedOff, "a trace with a backed-off step").toBeDefined();
    out.push({
      ...base,
      files: ["a.txt", "b.txt"],
      missing: [],
      key: "backedOff",
      name: "backed-off",
      about: "A run lists the lock, waits while another run is killed mid-break and a third takes over, then creates an old generation. It backs off and refuses.",
      runs: ["p", "r1", "r2"],
      traced: "p",
      tracedTargets: ["b.txt"],
      otherTargets: ["a.txt"],
      kills: 1,
      trace: backedOff!,
    });
  }
  return out;
}

const q = (s: string): string => JSON.stringify(s);
const set = (xs: string[]): string => `{${[...xs].sort().map(q).join(", ")}}`;
const ev = (e: Event): string => `E(${q(e.step)}, ${q(e.file ?? "")}, ${q(e.outcome ?? "")}, ${e.n ?? 0}, ${set(e.files ?? [])})`;

function module(scenarios: Scenario[]): string {
  const out = [
    "---------------------------- MODULE CanFailTraces ----------------------------",
    "\\* Generated by test/canfail-trace.test.ts from traces that real `va` processes wrote.",
    "\\* CanFailTraces.<name>.cfg checks each trace against CanFail, through CanFailTrace.",
    "\\* To record them again: npx vitest run test/canfail-trace.test.ts -u",
    "EXTENDS CanFailTrace",
    "",
    "E(s, f, o, n, fs) == [step |-> s, file |-> f, outcome |-> o, n |-> n, files |-> fs]",
  ];
  for (const s of scenarios) {
    out.push("", `\\* ${s.about}`);
    out.push(`${s.key}Files == ${set(s.files)}`);
    out.push(`${s.key}Missing == ${set(s.missing)}`);
    out.push(`${s.key}TracedTargets == ${set(s.tracedTargets)}`);
    out.push(`${s.key}OtherTargets == ${set(s.otherTargets)}`);
    out.push(`${s.key}Trace == <<`);
    out.push(s.trace.map((e) => `    ${ev(e)}`).join(",\n"));
    out.push(">>");
  }
  out.push("", "=============================================================================", "");
  return out.join("\n");
}

const SEEDED = ["LockAfterCleanPass", "LockCheckNotAtomic", "CreateSkipsRecheck", "OwnerCheckByPidOnly", "TakeoverIgnoresOwner", "ReleaseDeletesLock", "ReleaseBeforeRestore", "JournalAfterBreak", "RestoreSkipsHashCheck", "BreakSkipsHashCheck", "CheckThenWrite"];

function config(s: Scenario): string {
  return [
    "\\* expect: violation TraceNotFinished",
    `\\* ${s.about} TLC passes this config only if it can match every step of the trace.`,
    "\\* Generated by test/canfail-trace.test.ts.",
    "CONSTANTS",
    `    Files <- ${s.key}Files`,
    `    Missing <- ${s.key}Missing`,
    `    Runs = {${s.runs.join(", ")}}`,
    `    Restorers = {${s.restorers.join(", ")}}`,
    "    SharedProcess = {}",
    "    Server = Server",
    "    Nobody = Nobody",
    `    MaxEdits = ${s.edits}`,
    `    MaxKills = ${s.kills}`,
    `    MaxInterrupts = ${s.interrupts}`,
    ...SEEDED.map((c) => `    ${c} = FALSE`),
    `    Trace <- ${s.key}Trace`,
    `    Traced = ${s.traced}`,
    `    TracedTargets <- ${s.key}TracedTargets`,
    `    OtherTargets <- ${s.key}OtherTargets`,
    "INIT TraceInit",
    "NEXT TraceNext",
    "INVARIANT TraceNotFinished",
    "\\* A branch that cannot match the next step stops; that is not an error here.",
    "CHECK_DEADLOCK FALSE",
    "",
  ].join("\n");
}

// Two scenarios kill va with SIGKILL or SIGTERM; Windows has no signals, so the traces would differ there.
describe.skipIf(process.platform === "win32")("can-fail traces", () => {
  it("real runs take the steps recorded in specs/can-fail/CanFailTraces.tla", async () => {
    const scenarios = await record();
    // Sanity: the recorded runs did what each scenario says before the traces are compared.
    const byKey = Object.fromEntries(scenarios.map((s) => [s.key, s.trace.map((e) => e.step)]));
    expect(byKey.run?.at(-1)).toBe("released");
    expect(byKey.killed?.at(-1)).toBe("broken-pass");
    expect(byKey.refused).toEqual(["listed", "refused"]);
    expect(byKey.interrupted).toContain("interrupted");
    await expect(module(scenarios)).toMatchFileSnapshot(join(SPECS, "CanFailTraces.tla"));
    for (const s of scenarios) await expect(config(s)).toMatchFileSnapshot(join(SPECS, `CanFailTraces.${s.name}.cfg`));
  }, 120_000);
});
