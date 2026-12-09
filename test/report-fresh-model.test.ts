// The freshness rule (src/core/freshness.ts) against a reference model, over generated histories.
//
// The model keeps whole copies of the files: each result remembers the files it ran on and the check it
// ran as, and the rule is read straight off those copies. The real side is a git repo driven through va's
// own functions: edits inside and outside the check's covers, edits to the check's own test file, to
// notes for agents, to a script in a skill folder, and to an untracked log a check may write, commits, squash merges, registering the check again with another command, covers, or
// expect, runs, fail-first proofs, and closes. After every step, every result in every run must stand
// where the model says: current or not, and why.
import { rmSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck } from "../src/core/checks.js";
import { currentRun, loadRun, readEntries, type Entry } from "../src/core/evidence.js";
import { standing, type Standing } from "../src/core/freshness.js";
import { buildReport, reportSubject } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

// ---------------------------------------------------------------------------------------------------
// The model

type Files = Record<string, string>;
interface Def {
  command: string;
  covers: string[];
  expect?: string;
}
interface Head {
  id: number;
  files: Files;
}
interface Result {
  kind: "check" | "can-fail" | "plain";
  files: Files;
  /** The paths git tracked when the result was recorded: the files of the last commit. */
  tracked: string[];
  head?: number;
  command: string;
  expect?: string;
  /** The check's covers when the result was recorded. */
  covers?: string[];
}
interface Moment {
  work: Files;
  head?: Head;
  def: Def;
}
interface Model extends Moment {
  /** outputs: the untracked files a command recorded in the run wrote while it ran. */
  runs: { results: Result[]; closed?: Moment; outputs: Set<string> }[];
}

// A skill's Markdown is a note; a script beside it is code a check may run, and counts like any file.
const NOTES = new Set(["AGENTS.md", ".verify/PROMISES.md", ".agents/skills/x/SKILL.md"]);
const covered = (path: string, covers: string[]): boolean => covers.some((g) => (g.endsWith("/**") ? path.startsWith(g.slice(0, -2)) : path === g));
/**
 * What a result is judged by: the files, but for notes the covers leave out and the run's outputs the
 * covers leave out while git does not track them. Only whether a file counts depends on git tracking it: a file added to git
 * unchanged is the same file.
 */
function counted(files: Files, tracked: Iterable<string>, covers: string[], outputs: Set<string>): string {
  const inGit = new Set(tracked);
  return JSON.stringify(
    Object.keys(files)
      .sort()
      .flatMap((p) => {
        if (NOTES.has(p)) return covered(p, covers) ? [[p, files[p]]] : [];
        return inGit.has(p) || !outputs.has(p) || covered(p, covers) ? [[p, files[p]]] : [];
      }),
  );
}
const trackedAt = (m: Moment): string[] => Object.keys(m.head?.files ?? {});

function modelStanding(r: Result, now: Moment, outputs: Set<string>): Standing {
  if (r.kind !== "plain" && r.command !== now.def.command) return "redefined";
  if (r.kind === "can-fail" && now.def.expect !== undefined && now.def.expect !== r.expect) return "redefined";
  // A file counts when the covers name it now or named it when the result was recorded.
  const covers = r.kind === "plain" ? [] : [...now.def.covers, ...(r.covers ?? [])];
  const work = counted(now.work, trackedAt(now), covers, outputs);
  if (counted(r.files, r.tracked, covers, outputs) === work) return now.head && counted(now.head.files, trackedAt(now), covers, outputs) !== work ? "uncommitted" : "here";
  if (r.head === undefined && now.head) return "unborn";
  return r.head !== now.head?.id ? "elsewhere" : "changed";
}

// ---------------------------------------------------------------------------------------------------
// Steps

const VALUES = ["# 1\n", "# 2\n", "# 3\n"];
// The last command writes out.log on every run, as a test report or a log is written.
const WRITER = "sh test/t.sh > out.log";
const COMMANDS = ["sh test/t.sh", "sh test/t.sh # v2", WRITER];
const COVERS = [["src/**"], ["src/**", "test/**"], ["src/**", "AGENTS.md"], ["src/**", ".verify/PROMISES.md"], ["src/**", "out.log"]];
const EXPECTS = [undefined, "x", "y"];

type Step =
  | { op: "edit"; path: string; value: string | null }
  | { op: "commit" }
  | { op: "squash" }
  | { op: "register"; command: string; covers: string[]; expect?: string }
  | { op: "run" }
  | { op: "plain" }
  | { op: "prove" }
  | { op: "close" };

const step: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: fc.record({ op: fc.constant("edit" as const), path: fc.constantFrom("src/a.txt", "test/t.sh"), value: fc.constantFrom(...VALUES) }), weight: 3 },
  { arbitrary: fc.record({ op: fc.constant("edit" as const), path: fc.constantFrom("other.txt", "out.log", "AGENTS.md", ".verify/PROMISES.md", ".agents/skills/x/SKILL.md", ".agents/skills/x/run.sh"), value: fc.constantFrom<string | null>(null, ...VALUES) }), weight: 3 },
  { arbitrary: fc.constant({ op: "commit" as const }), weight: 2 },
  { arbitrary: fc.constant({ op: "squash" as const }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant("register" as const), command: fc.constantFrom(...COMMANDS), covers: fc.constantFrom(...COVERS), expect: fc.constantFrom(...EXPECTS) }), weight: 1 },
  { arbitrary: fc.constant({ op: "run" as const }), weight: 3 },
  { arbitrary: fc.constant({ op: "plain" as const }), weight: 1 },
  { arbitrary: fc.constant({ op: "prove" as const }), weight: 1 },
  { arbitrary: fc.constant({ op: "close" as const }), weight: 1 },
);

interface Real {
  repo: string;
  runIds: string[];
  heads: Map<string, number>;
  commits: number;
}

async function apply(s: Step, m: Model, real: Real): Promise<void> {
  const { repo } = real;
  const moment = (): Moment => ({ work: { ...m.work }, head: m.head, def: m.def });
  const record = (kind: Result["kind"]): void => {
    const def = m.def;
    m.runs.at(-1)!.results.push({ kind, files: { ...m.work }, tracked: trackedAt(m), head: m.head?.id, command: kind === "plain" ? COMMANDS[0]! : def.command, ...(kind === "can-fail" && def.expect ? { expect: def.expect } : {}), ...(kind === "plain" ? {} : { covers: def.covers }) });
  };
  /** A run of the check's command writes out.log, empty; while git does not track it, that is the run's output. */
  const ran = (): void => {
    if (m.def.command !== WRITER) return;
    if (!("out.log" in (m.head?.files ?? {})) && m.work["out.log"] !== "") m.runs.at(-1)!.outputs.add("out.log");
    m.work["out.log"] = "";
  };
  /** The commit HEAD names now, holding these files. */
  const newHead = (files: Files): void => {
    const sha = git(repo, "rev-parse", "HEAD");
    if (!real.heads.has(sha)) real.heads.set(sha, real.heads.size);
    m.head = { id: real.heads.get(sha)!, files: { ...files } };
  };
  switch (s.op) {
    case "edit":
      if (s.value === null) {
        rmSync(join(repo, s.path), { force: true });
        delete m.work[s.path];
      } else {
        writeFiles(repo, { [s.path]: s.value });
        m.work[s.path] = s.value;
      }
      return;
    case "commit":
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "--allow-empty", "-m", `commit ${real.commits++}`);
      return newHead(m.work);
    case "squash": {
      if (!m.head) return;
      // A squash merge: a new commit holding the same files, on another line of history.
      const squashed = git(repo, "commit-tree", "HEAD^{tree}", "-m", `squash ${real.commits++}`);
      git(repo, "update-ref", "refs/heads/main", squashed);
      return newHead(m.head.files);
    }
    case "register":
      upsertCheck(repo, { id: "c", lane: "unit", command: s.command, covers: s.covers, expect: s.expect ?? "" });
      m.def = { command: s.command, covers: s.covers, ...(s.expect ? { expect: s.expect } : {}) };
      return;
    case "run":
      await runAndRecord(repo, { checkId: "c" });
      record("check");
      return ran();
    case "plain":
      await runAndRecord(repo, { command: COMMANDS[0]!, name: "plain" });
      return record("plain");
    case "prove":
      await checkCanFail(repo, { checkId: "c", edits: [{ file: "src/a.txt", find: m.work["src/a.txt"]!, replace: "broken\n" }], description: "src/a.txt is broken" });
      record("can-fail");
      return ran();
    case "close": {
      // A close of an empty run that a close started reports the closed run again and starts none.
      if (!m.runs.at(-1)!.results.length) return;
      const r = buildReport(repo, { close: true });
      expect(r.next).toBeDefined();
      m.runs.at(-1)!.closed = moment();
      m.runs.push({ results: [], outputs: new Set() });
      real.runIds.push(r.next!);
      return;
    }
  }
}

function compare(m: Model, real: Real, history: Step[]): void {
  m.runs.forEach((run, i) => {
    const info = loadRun(real.repo, real.runIds[i]!)!;
    const entries = readEntries(info).filter((e): e is Extract<Entry, { type: "check" | "can-fail" }> => e.type === "check" || e.type === "can-fail");
    const subject = reportSubject(real.repo, info, entries);
    const got = entries.map((e) => standing(e, subject));
    const want = run.results.map((r) => modelStanding(r, run.closed ?? m, run.outputs));
    expect(got, `run ${i}${run.closed ? " (closed)" : ""} after ${JSON.stringify(history)}`).toEqual(want);
  });
}

async function replay(history: Step[], committed: boolean): Promise<void> {
  const files: Files = { "src/a.txt": VALUES[0]!, "test/t.sh": VALUES[0]! };
  const repo = makeRepo(files, { git: committed });
  if (!committed) git(repo, "init", "-q", "-b", "main");
  const real: Real = { repo, runIds: [], heads: new Map(), commits: 0 };
  const def: Def = { command: COMMANDS[0]!, covers: COVERS[0]! };
  upsertCheck(repo, { id: "c", lane: "unit", ...def });
  const m: Model = { work: { ...files }, def, runs: [{ results: [], outputs: new Set() }] };
  if (committed) {
    real.heads.set(git(repo, "rev-parse", "HEAD"), 0);
    m.head = { id: 0, files: { ...files } };
  }
  real.runIds.push(currentRun(repo).runId);
  const done: Step[] = [];
  for (const s of history) {
    await apply(s, m, real);
    done.push(s);
    compare(m, real, done);
  }
  rmSync(repo, { recursive: true, force: true });
}

describe("the freshness rule", () => {
  it("matches the model on generated histories", { timeout: 600_000 }, async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 10 }), fc.boolean(), (history, committed) => replay(history, committed)), {
      numRuns: Number(process.env.VA_FRESH_RUNS) || 25,
      examples: [
        // A check proven, registered again with a command that cannot fail, and run.
        [[{ op: "prove" }, { op: "register", command: COMMANDS[1]!, covers: COVERS[0]! }, { op: "run" }], true],
        // A pass, then an edit to the check's own test file, outside its covers, then a commit.
        [[{ op: "run" }, { op: "plain" }, { op: "edit", path: "test/t.sh", value: VALUES[1]! }, { op: "commit" }], true],
        // A pass before the first commit.
        [[{ op: "run" }, { op: "edit", path: "AGENTS.md", value: VALUES[1]! }, { op: "commit" }, { op: "squash" }], false],
        // A check that writes a log nobody added, run twice and then beside a plain run, then the log committed.
        [[{ op: "register", command: WRITER, covers: COVERS[0]! }, { op: "run" }, { op: "run" }, { op: "plain" }, { op: "edit", path: "out.log", value: VALUES[2]! }, { op: "commit" }], true],
        // An untracked file no command wrote, before and after a run of the writer.
        [[{ op: "edit", path: "out.log", value: VALUES[0]! }, { op: "plain" }, { op: "register", command: WRITER, covers: COVERS[0]! }, { op: "run" }, { op: "close" }, { op: "edit", path: "out.log", value: VALUES[1]! }, { op: "run" }], true],
        // A writer whose covers name its log: the log counts even when the run changed it.
        [[{ op: "register", command: WRITER, covers: COVERS[4]! }, { op: "edit", path: "out.log", value: VALUES[1]! }, { op: "run" }, { op: "run" }], true],
        // The same writer, its covers then narrowed: the log they named when it ran still counts.
        [[{ op: "register", command: WRITER, covers: COVERS[4]! }, { op: "edit", path: "out.log", value: VALUES[1]! }, { op: "run" }, { op: "register", command: WRITER, covers: COVERS[0]! }], true],
      ],
    });
  });

  it("holds for a note for agents the check covers, written after the run and then committed", async () => {
    await replay([{ op: "register", command: COMMANDS[0]!, covers: COVERS[2]! }, { op: "run" }, { op: "edit", path: "AGENTS.md", value: VALUES[2]! }, { op: "close" }, { op: "commit" }], true);
  });
});
