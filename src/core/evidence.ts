import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, copyFileSync, statSync } from "node:fs";
import { join, resolve, relative, extname, basename } from "node:path";
import { randomBytes } from "node:crypto";
import { currentBranch, dirtyFiles, headCommit, isGitRepo } from "./git.js";
import { tail, type CommandResult, passed } from "./exec.js";

export const VERIFY_DIR = ".verify";

export interface RunInfo {
  runId: string;
  repo: string;
  dir: string;
  startedAt: string;
  head?: string;
  branch?: string;
  dirtyFiles: number;
}

export interface OutputSummary {
  passed: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError?: string;
  durationMs: number;
  /** Paths relative to the run directory. */
  stdout: string;
  stderr: string;
  tail: string;
}

interface EntryBase {
  id: string;
  at: string;
}

export interface CheckEntry extends EntryBase {
  type: "check";
  name: string;
  checkId?: string;
  lane?: string;
  command: string;
  result: OutputSummary;
}

export type CanFailVerdict = "can-fail" | "never-fails" | "baseline-fails" | "inverted" | "error";

export interface CanFailEntry extends EntryBase {
  type: "can-fail";
  name: string;
  checkId?: string;
  command: string;
  verdict: CanFailVerdict;
  breakDescription: string;
  brokenFiles: string[];
  clean: OutputSummary;
  broken?: OutputSummary;
  restored: boolean;
}

export interface DeterminismEntry extends EntryBase {
  type: "determinism";
  name: string;
  commands: string[];
  runs: { label: string; command: string; digest: string; lines: number; result: OutputSummary }[];
  verdict: "deterministic" | "nondeterministic" | "inconclusive";
  reason: string;
  divergence?: { a: string; b: string; line: number; aText: string; bText: string };
}

export interface ArtifactEntry extends EntryBase {
  type: "artifact";
  label: string;
  /** Relative to the run directory. */
  path: string;
  source: string;
  kind: "image" | "video" | "text" | "other";
  bytes: number;
  feature?: string;
  proves?: string;
}

export interface NoteEntry extends EntryBase {
  type: "note";
  kind: "not-verified" | "finding" | "note";
  text: string;
}

export type Entry = CheckEntry | CanFailEntry | DeterminismEntry | ArtifactEntry | NoteEntry;

export function ensureVerifyDir(repo: string): string {
  const dir = join(repo, VERIFY_DIR);
  mkdirSync(join(dir, "runs"), { recursive: true });
  const gi = join(dir, ".gitignore");
  if (!existsSync(gi)) writeFileSync(gi, "# Evidence from local runs stays out of git. Checks and plans are committed.\nruns/\ncan-fail.lock\n");
  return dir;
}

function runIdNow(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomBytes(2).toString("hex")}`;
}

export function newEntryId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export function startRun(repoInput: string): RunInfo {
  const repo = resolve(repoInput);
  const base = ensureVerifyDir(repo);
  const runId = runIdNow();
  const dir = join(base, "runs", runId);
  mkdirSync(join(dir, "entries"), { recursive: true });
  mkdirSync(join(dir, "output"), { recursive: true });
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const git = isGitRepo(repo);
  const info: RunInfo = {
    runId,
    repo,
    dir,
    startedAt: new Date().toISOString(),
    head: git ? headCommit(repo) : undefined,
    branch: git ? currentBranch(repo) : undefined,
    dirtyFiles: git ? dirtyFiles(repo).filter((f) => !f.startsWith(".verify/")).length : 0,
  };
  writeFileSync(join(dir, "run.json"), JSON.stringify(info, null, 2) + "\n");
  writeFileSync(join(base, "runs", "CURRENT"), runId + "\n");
  return info;
}

export function loadRun(repoInput: string, runId: string): RunInfo | undefined {
  const repo = resolve(repoInput);
  const file = join(repo, VERIFY_DIR, "runs", runId, "run.json");
  if (!existsSync(file)) return undefined;
  return { ...(JSON.parse(readFileSync(file, "utf8")) as RunInfo), repo, dir: join(repo, VERIFY_DIR, "runs", runId) };
}

/** The open run that new evidence goes into, started on first use. */
export function currentRun(repoInput: string): RunInfo {
  const repo = resolve(repoInput);
  const pointer = join(repo, VERIFY_DIR, "runs", "CURRENT");
  if (existsSync(pointer)) {
    const id = readFileSync(pointer, "utf8").trim();
    const run = id ? loadRun(repo, id) : undefined;
    if (run) return run;
  }
  return startRun(repo);
}

export function currentRunId(repoInput: string): string | undefined {
  const pointer = join(resolve(repoInput), VERIFY_DIR, "runs", "CURRENT");
  if (!existsSync(pointer)) return undefined;
  return readFileSync(pointer, "utf8").trim() || undefined;
}

export function listRuns(repoInput: string): string[] {
  const dir = join(resolve(repoInput), VERIFY_DIR, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

export function addEntry(run: RunInfo, entry: Entry): void {
  // A sequence number keeps entries in the order they were recorded; timestamps alone tie within a millisecond.
  const dir = join(run.dir, "entries");
  const seq = readdirSync(dir).filter((f) => f.endsWith(".json")).length + 1;
  const name = `${String(seq).padStart(6, "0")}-${entry.at.replace(/[:.]/g, "")}-${entry.id}.json`;
  writeFileSync(join(dir, name), JSON.stringify(entry, null, 2) + "\n", { flag: "wx" });
}

export function readEntries(run: RunInfo): Entry[] {
  const dir = join(run.dir, "entries");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Entry);
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "output";
}

export function saveOutputs(run: RunInfo, name: string, result: CommandResult): OutputSummary {
  const stem = `${slugify(name)}-${randomBytes(2).toString("hex")}`;
  const stdout = join("output", `${stem}.stdout.txt`);
  const stderr = join("output", `${stem}.stderr.txt`);
  const header = `$ ${result.command}\n# cwd: ${result.cwd}\n# started: ${result.startedAt}\n# exit: ${result.exitCode ?? "none"}${result.signal ? ` signal ${result.signal}` : ""}${result.timedOut ? " (timed out)" : ""}\n\n`;
  writeFileSync(join(run.dir, stdout), header + result.stdout + (result.stdoutTruncated ? "\n[output truncated]\n" : ""));
  writeFileSync(join(run.dir, stderr), result.stderr + (result.stderrTruncated ? "\n[output truncated]\n" : "") + (result.spawnError ? `\n[spawn error] ${result.spawnError}\n` : ""));
  const combined = [result.stdout, result.stderr].filter((s) => s.trim()).join("\n");
  return {
    passed: passed(result),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    spawnError: result.spawnError,
    durationMs: result.durationMs,
    stdout,
    stderr,
    tail: tail(combined, 30),
  };
}

const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const VIDEO = new Set([".mp4", ".webm", ".mov", ".m4v"]);
const TEXT = new Set([".txt", ".log", ".md", ".json", ".cast", ".html", ".yaml", ".yml"]);

export function artifactKind(path: string): ArtifactEntry["kind"] {
  const ext = extname(path).toLowerCase();
  if (IMAGE.has(ext)) return "image";
  if (VIDEO.has(ext)) return "video";
  if (TEXT.has(ext)) return "text";
  return "other";
}

export function recordArtifact(
  repoInput: string,
  opts: { path: string; label: string; feature?: string; proves?: string },
): ArtifactEntry {
  const repo = resolve(repoInput);
  const source = resolve(repo, opts.path);
  if (!existsSync(source) || !statSync(source).isFile()) throw new Error(`No file at ${source}`);
  const run = currentRun(repo);
  const existing = readdirSync(join(run.dir, "artifacts")).length;
  const name = `${String(existing + 1).padStart(2, "0")}-${slugify(opts.label)}${extname(source).toLowerCase()}`;
  const dest = join(run.dir, "artifacts", name);
  copyFileSync(source, dest);
  const entry: ArtifactEntry = {
    type: "artifact",
    id: newEntryId(),
    at: new Date().toISOString(),
    label: opts.label,
    path: join("artifacts", name),
    source: relative(repo, source).startsWith("..") ? source : relative(repo, source),
    kind: artifactKind(source),
    bytes: statSync(dest).size,
    feature: opts.feature,
    proves: opts.proves,
  };
  addEntry(run, entry);
  return entry;
}

export function recordNote(repoInput: string, kind: NoteEntry["kind"], text: string): NoteEntry {
  const run = currentRun(repoInput);
  const entry: NoteEntry = { type: "note", id: newEntryId(), at: new Date().toISOString(), kind, text };
  addEntry(run, entry);
  return entry;
}

export function artifactName(path: string): string {
  return basename(path);
}
