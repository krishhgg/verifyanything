import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addEntry, currentRun, loadRun, newEntryId, readEntries, startRun, type Entry, type RunInfo } from "./evidence.js";

export interface ReportOptions {
  runId?: string;
  notVerified?: string[];
  findings?: string[];
  /** Start a fresh run after writing this report. */
  close?: boolean;
  /** Rewrites artifact paths, used when publishing. */
  linkFor?: (relPath: string) => string;
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function code(s: string): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  const short = oneLine.length > 80 ? oneLine.slice(0, 77) + "..." : oneLine;
  return "`" + short.replace(/`/g, "'") + "`";
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderReport(run: RunInfo, entries: Entry[], linkFor: (p: string) => string = (p) => p): string {
  const out: string[] = ["## Verification", ""];
  const where = [
    run.head ? `Commit \`${run.head.slice(0, 10)}\`` : "Not a git checkout",
    run.branch ? ` on \`${run.branch}\`` : "",
    run.dirtyFiles ? `, ${run.dirtyFiles} uncommitted file${run.dirtyFiles === 1 ? "" : "s"}` : "",
    `. Run \`${run.runId}\`.`,
  ].join("");
  out.push(where, "");

  const checks = entries.filter((e): e is Extract<Entry, { type: "check" }> => e.type === "check");
  const canFail = entries.filter((e): e is Extract<Entry, { type: "can-fail" }> => e.type === "can-fail");
  const det = entries.filter((e): e is Extract<Entry, { type: "determinism" }> => e.type === "determinism");
  const artifacts = entries.filter((e): e is Extract<Entry, { type: "artifact" }> => e.type === "artifact");
  const notes = entries.filter((e): e is Extract<Entry, { type: "note" }> => e.type === "note");

  if (checks.length) {
    // Latest result per check name wins; earlier attempts are listed as reruns.
    const latest = new Map<string, (typeof checks)[number]>();
    const attempts = new Map<string, number>();
    for (const c of checks) {
      latest.set(c.name, c);
      attempts.set(c.name, (attempts.get(c.name) ?? 0) + 1);
    }
    out.push("| Check | Result | Time |", "| --- | --- | --- |");
    for (const [n, c] of latest) {
      const label = c.checkId ? `${c.checkId}: ${code(c.command)}` : c.name !== c.command ? `${c.name}: ${code(c.command)}` : code(c.command);
      const status = c.result.passed ? "pass" : c.result.timedOut ? "**timed out**" : `**FAIL** (exit ${c.result.exitCode ?? c.result.signal})`;
      const tries = attempts.get(n)! > 1 ? ` (${attempts.get(n)} runs, latest shown)` : "";
      out.push(`| ${cell(label)} | ${status}${tries} | ${seconds(c.result.durationMs)} |`);
    }
    out.push("");
  }

  if (canFail.length) {
    out.push("### Seen failing first", "");
    for (const c of canFail) {
      const who = c.checkId ?? c.name;
      const files = c.brokenFiles.length ? ` (${c.brokenFiles.slice(0, 4).map((f) => `\`${f}\``).join(", ")}${c.brokenFiles.length > 4 ? ", ..." : ""})` : "";
      switch (c.verdict) {
        case "can-fail":
          out.push(`- \`${who}\` passes on this code and fails when ${c.breakDescription}${files}.`);
          break;
        case "never-fails":
          out.push(`- **\`${who}\` did not fail** when ${c.breakDescription}${files}. It does not detect that break.`);
          break;
        case "baseline-fails":
          out.push(`- **\`${who}\` fails on the unbroken code**, so the fail-first run proves nothing yet.`);
          break;
        case "inverted":
          out.push(`- **\`${who}\` fails on this code and passes when broken.** The check or the break is backwards.`);
          break;
        default:
          out.push(`- \`${who}\` could not run.`);
      }
    }
    out.push("");
  }

  if (det.length) {
    out.push("### Repeatable", "");
    for (const d of det) {
      const cmds = d.commands.map(code).join(" and ");
      if (d.verdict === "deterministic") out.push(`- ${cmds}: ${d.reason}`);
      else if (d.verdict === "nondeterministic" && d.divergence) out.push(`- **${cmds} is not deterministic.** ${d.divergence.a} printed ${code(d.divergence.aText)} where ${d.divergence.b} printed ${code(d.divergence.bText)} (compared line ${d.divergence.line}).`);
      else out.push(`- ${cmds}: inconclusive. ${d.reason}`);
    }
    out.push("");
  }

  if (artifacts.length) {
    out.push("### Evidence", "");
    for (const a of artifacts) {
      const meta = [a.feature ? `feature \`${a.feature}\`` : "", a.proves ?? ""].filter(Boolean).join(". ");
      const link = linkFor(a.path);
      if (a.kind === "image") {
        out.push(`**${a.label}**${meta ? `. ${meta}` : ""}`, "", `![${a.label}](${link})`, "");
      } else if (a.kind === "video") {
        out.push(`Video: [${a.label}](${link})${meta ? `. ${meta}` : ""}`, "");
      } else {
        out.push(`File: [${a.label}](${link})${meta ? `. ${meta}` : ""}`, "");
      }
    }
    out.push("");
  }

  const findings = notes.filter((n) => n.kind === "finding");
  if (findings.length) {
    out.push("### Findings", "");
    for (const f of findings) out.push(`- ${f.text}`);
    out.push("");
  }
  const other = notes.filter((n) => n.kind === "note");
  if (other.length) {
    out.push("### Notes", "");
    for (const n of other) out.push(`- ${n.text}`);
    out.push("");
  }

  out.push("### Not verified", "");
  const nv = notes.filter((n) => n.kind === "not-verified");
  if (nv.length) for (const n of nv) out.push(`- ${n.text}`);
  else out.push("- Nothing recorded. Before merging, list what this run did not cover.");
  out.push("");
  return out.join("\n");
}

export function buildReport(repoInput: string, opts: ReportOptions = {}): { markdown: string; path: string; run: RunInfo; entries: number } {
  const repo = resolve(repoInput);
  const run = opts.runId ? loadRun(repo, opts.runId) : currentRun(repo);
  if (!run) throw new Error(`No run "${opts.runId}".`);
  const note = (kind: "not-verified" | "finding", text: string): void =>
    addEntry(run, { type: "note", id: newEntryId(), at: new Date().toISOString(), kind, text });
  for (const text of opts.notVerified ?? []) note("not-verified", text);
  for (const text of opts.findings ?? []) note("finding", text);
  const entries = readEntries(run);
  const markdown = renderReport(run, entries, opts.linkFor);
  const path = join(run.dir, "REPORT.md");
  writeFileSync(path, markdown);
  if (opts.close) startRun(repo);
  return { markdown, path, run, entries: entries.length };
}
