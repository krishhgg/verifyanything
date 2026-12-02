// Property tests for `va same` (checkDeterminism). Real commands print generated outputs, one per run,
// and the verdict and divergence must match a plain model of the documented comparison:
// split lines (CRLF or LF), drop trailing whitespace, drop lines matching an ignore regex,
// keep only the capture of lines matching `match` (or drop blank lines without it), then compare runs.
import { createHash } from "node:crypto";
import fc from "fast-check";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkDeterminism, firstDivergence, judgeRuns, normalizeOutput } from "../../src/core/determinism.js";
import { currentRun, readEntries } from "../../src/core/evidence.js";
import { mdCode } from "../../src/core/report.js";
import { cleanupTemp, makeRepo } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS_SLOW ?? 25);
const FAST = Number(process.env.FC_RUNS ?? 2000);
// The properties below start the runner two or three times per case. A loaded machine slows that a lot.
const PROPERTY_TIMEOUT = 120_000;

const RUNNER = `const fs = require("fs");
const n = Number(fs.existsSync(".counter") ? fs.readFileSync(".counter", "utf8") : "0") + 1;
fs.writeFileSync(".counter", String(n));
process.stdout.write(fs.readFileSync("out/" + n + ".txt"));
if (fs.existsSync("files/" + n + ".bin")) fs.copyFileSync("files/" + n + ".bin", "state.bin");
`;

// The same runner in sh, which starts in a fraction of Node's time. Windows has no sh, so it runs the Node one.
const RUNNER_SH = `n=$(( $(cat .counter 2>/dev/null || echo 0) + 1 ))
printf %s "$n" > .counter
cat "out/$n.txt"
if [ -f "files/$n.bin" ]; then cp "files/$n.bin" state.bin; fi
`;
const RUN = process.platform === "win32" ? "node runner.cjs" : "sh runner.sh";

function stage(repo: string, outputs: string[], files?: string[]): void {
  for (const d of ["out", "files"]) rmSync(join(repo, d), { recursive: true, force: true });
  mkdirSync(join(repo, "out"));
  mkdirSync(join(repo, "files"));
  rmSync(join(repo, ".counter"), { force: true });
  rmSync(join(repo, "state.bin"), { force: true });
  outputs.forEach((o, i) => writeFileSync(join(repo, "out", `${i + 1}.txt`), o));
  files?.forEach((f, i) => writeFileSync(join(repo, "files", `${i + 1}.bin`), f));
}

function model(text: string, match?: RegExp, ignore: RegExp[] = []): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => !ignore.some((r) => r.test(l)))
    .flatMap((l) => {
      if (!match) return l === "" ? [] : [l];
      const m = match.exec(l);
      return m ? [m[1] ?? m[0]] : [];
    });
}

const IGNORE = "^took \\d+ms$";
const MATCH = "hash=(\\w+)";
const line = fc.constantFrom("a", "b", "frame 1", "hash=1", "hash=2", "x hash=3 y", "", "  ", "a  ", "took 5ms", "took 9ms");
const text = fc.tuple(fc.array(line, { maxLength: 6 }), fc.boolean()).map(([ls, crlf]) => ls.join(crlf ? "\r\n" : "\n"));
// Later runs either repeat the first output, repeat it with noise the comparison drops, or print something else.
const runOutputs = text.chain((first) =>
  fc.tuple(
    fc.constant(first),
    fc.array(
      fc.oneof(
        fc.constant(first),
        fc.constant(first.replace(/\n/g, "\n\n").replace(/$/, "\r\n   ")),
        fc.constant(`took 1ms\n${first}\ntook 2ms`),
        text,
      ),
      { minLength: 1, maxLength: 2 },
    ),
  ).map(([f, rest]) => [f, ...rest]),
);

describe("va same compares runs the way it documents", () => {
  const repo = makeRepo({ "runner.cjs": RUNNER, "runner.sh": RUNNER_SH }, { git: false });

  it("reports the verdict and the first divergence the model predicts", async () => {
    await fc.assert(
      fc.asyncProperty(runOutputs, fc.constantFrom("none", "match", "ignore", "both"), async (outputs, mode) => {
        const match = mode === "match" || mode === "both" ? MATCH : undefined;
        const ignore = mode === "ignore" || mode === "both" ? [IGNORE] : undefined;
        stage(repo, outputs);
        const e = await checkDeterminism(repo, { commands: [RUN], times: outputs.length, match, ignore });

        const lines = outputs.map((o) => model(o, match ? new RegExp(match) : undefined, (ignore ?? []).map((r) => new RegExp(r))));
        const differs = lines.findIndex((l) => JSON.stringify(l) !== JSON.stringify(lines[0]));
        if (differs === -1) {
          expect(e.divergence).toBeUndefined();
          expect(e.verdict).toBe(lines[0]!.length ? "deterministic" : "inconclusive");
          return;
        }
        // Runs that differ are nondeterministic, even when the first run printed nothing.
        expect(e.verdict).toBe("nondeterministic");
        const a = lines[0]!;
        const b = lines[differs]!;
        let k = 0;
        while (a[k] === b[k]) k += 1;
        expect(e.divergence).toEqual({ a: "run 1", b: `run ${differs + 1}`, line: k + 1, aText: a[k] ?? "(no line)", bText: b[k] ?? "(no line)" });
      }),
      { numRuns: RUNS },
    );
  }, PROPERTY_TIMEOUT);

  it("hashes the listed files after each run and flags a file that changes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom("v1", "v2", "v1\n"), { minLength: 2, maxLength: 3 }), async (contents) => {
        stage(repo, contents.map(() => "same output\n"), contents);
        const e = await checkDeterminism(repo, { commands: [RUN], times: contents.length, files: ["state.bin", "never-written.bin"] });
        const differs = contents.findIndex((c) => c !== contents[0]);
        if (differs === -1) {
          // state.bin matched, but a listed file that never existed was not compared.
          expect(e).toMatchObject({ verdict: "inconclusive", reason: "never-written.bin did not exist after any run, so it was not compared. Check the path." });
          return;
        }
        expect(e.verdict).toBe("nondeterministic");
        expect(e.divergence?.b).toBe(`run ${differs + 1}`);
        // Line 1 is the output; line 2 is the state.bin hash; line 3 says the other file is missing.
        expect(e.divergence?.line).toBe(2);
        expect(e.divergence?.aText).toMatch(/^file state\.bin sha256 [0-9a-f]{64}$/);
      }),
      { numRuns: 10 },
    );
  }, PROPERTY_TIMEOUT);

  it("calls runs that differ only because the first printed nothing nondeterministic", async () => {
    stage(repo, ["", "frame 1\n"]);
    const plain = await checkDeterminism(repo, { commands: [RUN], times: 2 });
    expect(plain.verdict).toBe("nondeterministic");
    expect(plain.divergence).toMatchObject({ line: 1, aText: "(no line)", bText: "frame 1" });

    stage(repo, ["frame 1\n", "hash=abc\n"]);
    const matched = await checkDeterminism(repo, { commands: [RUN], times: 2, match: MATCH });
    expect(matched.verdict).toBe("nondeterministic");
    expect(matched.divergence).toMatchObject({ line: 1, aText: "(no line)", bText: "abc" });
  });
});

describe("the comparison itself", () => {
  const lines = fc.array(fc.constantFrom("a", "b", "c", "(no line)"), { maxLength: 6 });
  const labelled = (ls: string[][]) => ls.map((l, i): { label: string; lines: string[]; exit: number | string } => ({ label: `run ${i + 1}`, lines: l, exit: 0 }));

  it("is reflexive: copies of one output never diverge", () => {
    fc.assert(
      fc.property(lines, fc.integer({ min: 2, max: 4 }), (l, n) => {
        const runs = labelled(Array.from({ length: n }, () => [...l]));
        expect(firstDivergence(runs)).toBeUndefined();
        expect(judgeRuns(runs).verdict).toBe(l.length ? "deterministic" : "inconclusive");
      }),
      { numRuns: FAST },
    );
  });

  it("finds the first run that differs and the first line where it does", () => {
    fc.assert(
      fc.property(fc.array(lines, { minLength: 2, maxLength: 4 }), (ls) => {
        const runs = labelled(ls);
        const d = firstDivergence(runs);
        const j = ls.findIndex((l) => JSON.stringify(l) !== JSON.stringify(ls[0]));
        if (j === -1) {
          expect(d).toBeUndefined();
          return;
        }
        let k = 0;
        while (k < Math.max(ls[0]!.length, ls[j]!.length) && ls[0]![k] === ls[j]![k]) k += 1;
        expect(d).toEqual({ a: "run 1", b: `run ${j + 1}`, line: k + 1, aText: ls[0]![k] ?? "(no line)", bText: ls[j]![k] ?? "(no line)" });
        expect(judgeRuns(runs).verdict).toBe("nondeterministic");
      }),
      { numRuns: FAST },
    );
  });

  it("matching outputs are deterministic only when every run ends with the expected exit code", () => {
    const code = fc.constantFrom(0, 1, 3);
    fc.assert(
      fc.property(lines.filter((l) => l.length > 0), fc.array(code, { minLength: 2, maxLength: 4 }), code, (l, codes, expectExit) => {
        const runs = codes.map((c, i) => ({ label: `run ${i + 1}`, lines: [...l], exit: c }));
        const { verdict, reason } = judgeRuns(runs, { expectExit });
        const allExpected = codes.every((c) => c === expectExit);
        expect(verdict).toBe(allExpected ? "deterministic" : "inconclusive");
        // An inconclusive result names the exit codes that made it so.
        const j = codes.findIndex((c) => c !== codes[0]);
        if (j !== -1) expect(reason).toBe(`The outputs match, but run 1 exited with code ${codes[0]} and run ${j + 1} exited with code ${codes[j]}.`);
        else if (!allExpected) expect(reason).toContain(`exited with code ${codes[0]}, not ${expectExit}.`);
      }),
      { numRuns: FAST },
    );
  });

  it("a run that timed out, was killed, or could not start makes matching outputs inconclusive, never deterministic", () => {
    fc.assert(
      fc.property(lines, fc.integer({ min: 2, max: 4 }), fc.nat(), fc.constantFrom("timed out", "was killed by SIGKILL", "could not start"), (l, n, bad, why) => {
        const runs = labelled(Array.from({ length: n }, () => [...l]));
        runs[bad % n]!.exit = why;
        expect(judgeRuns(runs).verdict).toBe("inconclusive");
      }),
      { numRuns: FAST },
    );
  });

  it("ignored lines, blank lines, trailing spaces, and CRLF never change what is compared", () => {
    const ignore = [/^took \d+ms$/, /^pid \d+$/];
    const noise = fc.constantFrom("took 3ms", "pid 41", "", "   ");
    const real = fc.constantFrom("a", "hash=1", "frame 2 hash=9", "x y");
    fc.assert(
      fc.property(fc.array(real, { maxLength: 6 }), fc.array(fc.tuple(fc.nat(), noise), { maxLength: 6 }), fc.boolean(), fc.boolean(), (base, inserts, crlf, trailing) => {
        const noisy: string[] = [...base];
        for (const [at, n] of inserts) noisy.splice(at % (noisy.length + 1), 0, n);
        const text = noisy.map((l) => (trailing ? `${l} \t` : l)).join(crlf ? "\r\n" : "\n");
        expect(normalizeOutput(text, undefined, ignore)).toEqual(base);
        const m = /hash=(\d+)/;
        expect(normalizeOutput(text, m, ignore)).toEqual(base.flatMap((l) => (m.exec(l) ? [m.exec(l)![1]!] : [])));
      }),
      { numRuns: FAST },
    );
  });
});

describe("va same records what it compared", () => {
  const repo = makeRepo({ "runner.cjs": RUNNER }, { git: false });
  const digestOf = (lines: string[]): string => createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);

  it("labels runs per command, hashes files, names the comparison, and saves the entry", async () => {
    stage(repo, ["a\n"]);
    const command = `node -e "require('fs').writeFileSync('state.txt', 'state'); console.log(1); console.error(2)"`;
    const e = await checkDeterminism(repo, { commands: [command, command], includeStderr: true, files: ["state.txt"] });
    const fileLine = `file state.txt sha256 ${createHash("sha256").update("state").digest("hex")}`;
    const lines = ["1", "2", fileLine];
    expect(e.type).toBe("determinism");
    expect(e.name).toBe(`${command} vs ${command}`);
    expect(e.runs.map((r) => [r.label, r.digest, r.lines, r.result.passed])).toEqual([
      ["command 1 run 1", digestOf(lines), 3, true],
      ["command 2 run 1", digestOf(lines), 3, true],
    ]);
    expect(e.verdict).toBe("deterministic");
    expect(e.reason).toBe(`2 runs produced identical output (3 compared lines, digest ${digestOf(lines)}).`);
    expect(readEntries(currentRun(repo)).some((x) => x.id === e.id)).toBe(true);

    const named = await checkDeterminism(repo, { commands: ["echo x"], times: 2, name: "replay" });
    expect(named.name).toBe("replay");
    expect(named.runs.map((r) => r.label)).toEqual(["run 1", "run 2"]);
    expect(named.runs.map((r) => r.command)).toEqual(["echo x", "echo x"]);
  });

  it("names the exit code when every run fails the same way, and accepts it when it is expected", async () => {
    const failing = 'node -e "console.log(\'state 42\'); process.exit(3)"';
    const plain = await checkDeterminism(repo, { commands: [failing], times: 2 });
    expect(plain).toMatchObject({ verdict: "inconclusive", unexpectedExit: 3 });
    expect(plain.reason).toMatch(/^Every run printed the same output and exited with code 3, not 0\./);

    const expected = await checkDeterminism(repo, { commands: [failing], times: 2, expectExit: 3 });
    expect(expected).toMatchObject({ verdict: "deterministic", expectExit: 3 });
    expect(expected.reason).toMatch(/^2 runs produced identical output and each exited with code 3, as expected \(/);
    expect(expected).not.toHaveProperty("unexpectedExit");

    // Same output, different exit codes: the first run exits 0 and the second exits 1.
    rmSync(join(repo, ".flip"), { force: true });
    const flip = 'node -e "const fs = require(\'fs\'); const n = fs.existsSync(\'.flip\') ? 1 : 0; fs.writeFileSync(\'.flip\', \'\'); console.log(\'same\'); process.exit(n)"';
    const mixed = await checkDeterminism(repo, { commands: [flip], times: 2 });
    expect(mixed).toMatchObject({ verdict: "inconclusive", reason: "The outputs match, but run 1 exited with code 0 and run 2 exited with code 1." });
    expect(mixed).not.toHaveProperty("unexpectedExit");
  });

  it("blames the match pattern when it finds nothing to compare", async () => {
    const e = await checkDeterminism(repo, { commands: ["echo frame 1"], times: 2, match: "hash=(\\w+)" });
    expect(e).toMatchObject({ verdict: "inconclusive", reason: "The match pattern found no lines in any run, so nothing was compared." });
  });

  it("refuses inputs that cannot compare anything", async () => {
    await expect(checkDeterminism(repo, { commands: [] })).rejects.toThrow("Pass at least one command.");
    await expect(checkDeterminism(repo, { commands: ["echo x"], times: 1 })).rejects.toThrow("Need at least two runs to compare. Raise times or pass a second command.");
    // 0 is not a count of runs: va same --times and check_determinism refuse it the same way.
    await expect(checkDeterminism(repo, { commands: ["echo a", "echo b"], times: 0 })).rejects.toThrow("times must be a whole number from 1 to 1000.");
  });

  it("cuts the differing lines to the part around the first differing character", () => {
    const a = "y".repeat(2_000_000) + "frame 1 hash ab12";
    const b = "y".repeat(2_000_000) + "frame 1 hash cd34";
    const d = firstDivergence([{ label: "run 1", lines: [a] }, { label: "run 2", lines: [b] }])!;
    expect(d).toMatchObject({ line: 1, column: 2_000_014 });
    expect(d.aText.length).toBeLessThan(200);
    expect(d.aText).toMatch(/^\.\.\.y+frame 1 hash ab12$/);
    expect(d.bText).toMatch(/^\.\.\.y+frame 1 hash cd34$/);
    // Within the 80 characters the report shows, the two lines differ.
    expect(mdCode(d.aText)).not.toBe(mdCode(d.bText));
  });

  it("explains each verdict in words", () => {
    const run = (label: string, lines: string[], exit: number | string = 0) => ({ label, lines, exit });
    expect(judgeRuns([run("run 1", []), run("run 2", [], "timed out")]).reason).toBe("run 2 timed out before printing anything to compare.");
    expect(judgeRuns([run("run 1", [], 1), run("run 2", [], 1)])).toEqual({
      verdict: "inconclusive",
      reason: "Every run exited with code 1 before printing anything to compare. Read its saved stderr to see why.",
    });
    expect(judgeRuns([run("run 1", ["a"]), { ...run("run 2", ["a"]), cut: "stdout" }]).reason).toBe(
      "The outputs match, but run 2's stdout passed the 16 MB limit and was cut, so the rest was not compared. The output is cut before a match pattern applies, so have the command print less, such as one state hash per step, or write its output to a file and hash that file.",
    );
    expect(judgeRuns([run("run 1", ["a"]), run("run 2", ["a"])], { files: [{ path: "out/a.log", problem: "missing" }] }).reason).toBe(
      "out/a.log did not exist after any run, so it was not compared. Check the path.",
    );
    expect(judgeRuns([run("run 1", ["a"]), run("run 2", ["a"])], { files: [{ path: "a.txt", problem: "unchanged" }, { path: "b.txt", problem: "unchanged" }] }).reason).toBe(
      "a.txt and b.txt did not change during any run, so they were not compared. The command may not write them. Check the paths.",
    );
    expect(judgeRuns([])).toEqual({ verdict: "inconclusive", reason: "The command printed nothing to compare. Print a state hash per step, or pass files to hash." });
    expect(judgeRuns([run("run 1", []), run("run 2", [])], { match: true }).reason).toBe("The match pattern found no lines in any run, so nothing was compared.");
    expect(judgeRuns([run("run 1", ["a"]), run("run 2", ["a"], "timed out")]).reason).toBe("The outputs match, but run 2 timed out, so its output may be cut short.");
    expect(judgeRuns([run("run 1", ["a"]), run("run 2", ["a"], 1)]).reason).toBe("The outputs match, but run 1 exited with code 0 and run 2 exited with code 1.");
    expect(judgeRuns([run("run 1", ["a"], 3), run("run 2", ["a"], 3)])).toEqual({
      verdict: "inconclusive",
      reason: "Every run printed the same output and exited with code 3, not 0. A run that ends with an unexpected exit code may stop before the part being compared.",
      unexpectedExit: 3,
    });
    expect(judgeRuns([run("run 1", ["a"], 3), run("run 2", ["a"], 3)], { expectExit: 3 })).toEqual({
      verdict: "deterministic",
      reason: `2 runs produced identical output and each exited with code 3, as expected (1 compared lines, digest ${digestOf(["a"])}).`,
    });
    expect(judgeRuns([run("run 1", ["a"]), run("run 2", ["b"])]).reason).toBe("run 1 and run 2 differ at compared line 1.");
    expect(judgeRuns([run("run 1", ["a", "b"]), run("run 2", ["a", "b"])]).reason).toBe(`2 runs produced identical output (2 compared lines, digest ${digestOf(["a", "b"])}).`);
    expect(firstDivergence([])).toBeUndefined();
  });
});

// A verdict of deterministic is a claim about what was compared. Output the comparison never saw (a
// listed file that never existed or was never written, output past the size limit) must make the
// verdict inconclusive, and a run that stopped early must be named as the cause.
describe("va same only calls compared output deterministic", () => {
  const repo = makeRepo({}, { git: false });
  // Writes a new value to output/replay.log on every run.
  const replay = `node -e "require('fs').mkdirSync('output', { recursive: true }); require('fs').writeFileSync('output/replay.log', String(Math.random()))"`;

  it("calls it inconclusive when a listed file is missing after every run", async () => {
    const e = await checkDeterminism(repo, { commands: [replay], times: 2, files: ["out/replay.log"] });
    expect(e).toMatchObject({ verdict: "inconclusive", reason: "out/replay.log did not exist after any run, so it was not compared. Check the path." });
    // The right path shows the same command is not deterministic.
    expect((await checkDeterminism(repo, { commands: [replay], times: 2, files: ["output/replay.log"] })).verdict).toBe("nondeterministic");
  });

  it("calls it inconclusive when no run wrote a listed file", async () => {
    writeFileSync(join(repo, "stale.txt"), "old\n");
    const e = await checkDeterminism(repo, { commands: [replay], times: 2, files: ["stale.txt"] });
    expect(e).toMatchObject({
      verdict: "inconclusive",
      reason: "stale.txt did not change during any run, so it was not compared. The command may not write it. Check the path.",
    });
  });

  it("calls it inconclusive when output passed the size limit, even if the runs differ after it", async () => {
    // 17 MB of the same lines, then a line that differs on every run.
    const big = `node -e "process.stdout.write(('frame ok hash 0123456789abcdef\\\\n').repeat(17 * 1024 * 1024 / 31)); console.log(Math.random())"`;
    const e = await checkDeterminism(repo, { commands: [big], times: 2 });
    expect(e.verdict).toBe("inconclusive");
    expect(e.reason).toMatch(/^The outputs match, but run 1's stdout passed the 16 MB limit and was cut, so the rest was not compared\./);
    // A match pattern applies after the cut, so it cannot be the way out, and the reason does not offer it.
    const matched = await checkDeterminism(repo, { commands: [big], times: 2, match: "^frame ok" });
    expect(matched.verdict).toBe("inconclusive");
    expect(matched.reason).toContain("is cut before a match pattern applies, so have the command print less");
  });

  it("names a timeout or a failing exit code, not missing output, when runs stop before printing", async () => {
    const slow = await checkDeterminism(repo, { commands: [`node -e "setTimeout(() => console.log('frame 1'), 20000)"`], times: 2, timeoutSeconds: 1 });
    expect(slow).toMatchObject({ verdict: "inconclusive", reason: "run 1 timed out before printing anything to compare." });

    const crash = await checkDeterminism(repo, { commands: [`node -e "console.error('Error: Cannot find module replay.js'); process.exit(1)"`], times: 2 });
    expect(crash).toMatchObject({ verdict: "inconclusive", reason: "Every run exited with code 1 before printing anything to compare. Read its saved stderr to see why." });
    // Expecting exit code 1 would not help: the command printed nothing.
    expect(crash).not.toHaveProperty("unexpectedExit");
  });

  it("names a folder passed as a file", async () => {
    mkdirSync(join(repo, "outdir"), { recursive: true });
    await expect(checkDeterminism(repo, { commands: ["echo a"], times: 2, files: ["outdir"] })).rejects.toThrow("outdir is a folder, not a file. List the files inside it instead.");
  });
});
