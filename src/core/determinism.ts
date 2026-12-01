import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addEntry, currentRun, newEntryId, saveOutputs, type DeterminismEntry } from "./evidence.js";
import { runCommand } from "./exec.js";

export interface DeterminismInput {
  commands: string[];
  /** Runs per command. Defaults to 3 for one command and 1 for several. */
  times?: number;
  /** Compare only lines matching this regex (the first capture group if it has one). */
  match?: string;
  /** Drop lines matching any of these regexes before comparing (timings, PIDs). */
  ignore?: string[];
  /** Repo-relative files to hash after each run. */
  files?: string[];
  includeStderr?: boolean;
  name?: string;
  timeoutSeconds?: number;
}

function normalize(text: string, match?: RegExp, ignore: RegExp[] = []): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (ignore.some((re) => re.test(line))) continue;
    if (match) {
      const m = match.exec(line);
      if (!m) continue;
      out.push(m[1] ?? m[0]);
    } else if (line !== "") out.push(line);
  }
  return out;
}

export async function checkDeterminism(repoInput: string, input: DeterminismInput): Promise<DeterminismEntry> {
  const repo = resolve(repoInput);
  if (!input.commands.length) throw new Error("Pass at least one command.");
  const times = input.times ?? (input.commands.length === 1 ? 3 : 1);
  if (input.commands.length * times < 2) throw new Error("Need at least two runs to compare. Raise times or pass a second command.");
  const match = input.match ? new RegExp(input.match) : undefined;
  const ignore = (input.ignore ?? []).map((r) => new RegExp(r));
  const run = currentRun(repo);
  const name = input.name ?? input.commands.join(" vs ");

  const runs: DeterminismEntry["runs"] = [];
  const normalized: string[][] = [];
  for (const [ci, command] of input.commands.entries()) {
    for (let i = 0; i < times; i++) {
      const label = input.commands.length > 1 ? `command ${ci + 1} run ${i + 1}` : `run ${i + 1}`;
      const result = await runCommand(command, { cwd: repo, timeoutMs: (input.timeoutSeconds ?? 600) * 1000 });
      const lines = normalize(result.stdout + (input.includeStderr ? `\n${result.stderr}` : ""), match, ignore);
      for (const f of input.files ?? []) {
        const abs = join(repo, f);
        lines.push(existsSync(abs) ? `file ${f} sha256 ${createHash("sha256").update(readFileSync(abs)).digest("hex")}` : `file ${f} missing`);
      }
      normalized.push(lines);
      runs.push({
        label,
        command,
        digest: createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16),
        lines: lines.length,
        result: saveOutputs(run, `${name} ${label}`, result),
      });
    }
  }

  const first = normalized[0]!;
  let divergence: DeterminismEntry["divergence"];
  for (let r = 1; r < normalized.length && !divergence; r++) {
    const other = normalized[r]!;
    const n = Math.max(first.length, other.length);
    for (let i = 0; i < n; i++) {
      if (first[i] !== other[i]) {
        divergence = { a: runs[0]!.label, b: runs[r]!.label, line: i + 1, aText: first[i] ?? "(no line)", bText: other[i] ?? "(no line)" };
        break;
      }
    }
  }

  const allPassed = runs.every((r) => r.result.passed);
  let verdict: DeterminismEntry["verdict"];
  let reason: string;
  if (match && first.length === 0) {
    verdict = "inconclusive";
    reason = `The match pattern found no lines in the first run, so nothing was compared.`;
  } else if (first.length === 0 && !(input.files ?? []).length) {
    verdict = "inconclusive";
    reason = "The command printed nothing to compare. Print a state hash per step, or pass files to hash.";
  } else if (divergence) {
    verdict = "nondeterministic";
    reason = `${divergence.a} and ${divergence.b} differ at compared line ${divergence.line}.`;
  } else if (!allPassed) {
    verdict = "inconclusive";
    reason = "The outputs match, but at least one run exited with an error.";
  } else {
    verdict = "deterministic";
    reason = `${runs.length} runs produced identical output (${first.length} compared lines, digest ${runs[0]!.digest}).`;
  }

  const entry: DeterminismEntry = {
    type: "determinism",
    id: newEntryId(),
    at: new Date().toISOString(),
    name,
    commands: input.commands,
    runs,
    verdict,
    reason,
    divergence,
  };
  addEntry(run, entry);
  return entry;
}
