import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { nodeDiscovers } from "./diffChecks.js";
import { repoFolder, shellJoin } from "./exec.js";
import { listRepoFiles, readFile } from "./files.js";
import { gitOrThrow, headCommit, isGitRepo } from "./git.js";
import { planGithub, workflowPath } from "./initGithub.js";
import { coverProblem, parseRegistryBytes, REGISTRY_MAX_BYTES } from "./registry.js";
import { inlineShellCommand, tokenizeCommand, usesNodeTestDiscovery } from "./report.js";
import { maskSecrets } from "./secrets.js";
import { isTestFile } from "./survey.js";

export interface InitOptions {
  command?: string[];
  prepare?: string;
  covers?: string[];
  github?: boolean;
  nodeVersion?: string;
  pythonVersion?: string;
  requirements?: string;
}

export interface InitImage {
  text: string;
  mode: number;
  temporary?: string;
}

export interface InitEdit {
  path: string;
  before?: InitImage;
  after: InitImage;
}

/** Keep file contents private. The public preview shows only additions. */
export interface InitPlan {
  repo: string;
  command: string;
  prepare: string;
  edits: InitEdit[];
  notes: string[];
  blockers: string[];
  fingerprint: string;
}

const registry = ".verify/checks.json";
const npmLocks = ["npm-shrinkwrap.json", "package-lock.json"];
const start = "<!-- verify-anything:begin -->";
const end = "<!-- verify-anything:end -->";

/** Never follow a link, including one in a destination's parent directory. */
export function initImage(repo: string, path: string, pendingName?: string): InitImage | undefined {
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || /[\\:]/.test(p))) throw new Error("Unsafe project path.");
  let current = repo;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error(`${path} crosses a symbolic link. Use a regular project file.`);
    if (i + 1 < parts.length) {
      if (!info.isDirectory()) throw new Error(`The parent of ${path} must be a directory.`);
      continue;
    }
    // A kill just after a no-overwrite link can leave the temporary name on
    // disk. Only undo knows that transaction's exact name. Never accept other links.
    const sibling = info.nlink === 2 && pendingName && /^\.va-init-[\da-f-]{36}\.tmp$/.test(pendingName)
      ? lstatSync(join(dirname(current), pendingName), { throwIfNoEntry: false }) : undefined;
    const recovering = sibling?.isFile() && sibling.dev === info.dev && sibling.ino === info.ino;
    if (!info.isFile() || (info.nlink !== 1 && !recovering)) throw new Error(`${path} must be a regular file with a single link.`);
    const limit = npmLocks.includes(path) ? 64 * 1024 * 1024 : path === registry ? REGISTRY_MAX_BYTES : 1024 * 1024;
    const read = readFile(current, limit, { inside: repo });
    if ("problem" in read) throw new Error(`${path} ${read.problem}.`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes);
    } catch {
      throw new Error(`${path} must contain UTF-8 text.`);
    }
    if (text.includes("\0")) throw new Error(`${path} must contain UTF-8 text.`);
    return { text, mode: info.mode & 0o777, ...(recovering ? { temporary: pendingName } : {}) };
  }
}

function append(before: InitImage | undefined, block: string, blank = false): InitImage {
  const old = before?.text ?? "";
  const eol = old.includes("\r\n") ? "\r\n" : "\n";
  const gap = (old && !old.endsWith("\n") ? eol : "") + (old && blank && !old.endsWith(eol + eol) ? eol : "");
  return { text: old + gap + block.replace(/\n/g, eol) + eol, mode: before?.mode ?? 0o644 };
}

function plain(value: string, label: string): string {
  if (!value.trim() || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    throw new Error(`Use a single, nonempty line for ${label}.`);
  }
  if (maskSecrets(value) !== value) throw new Error(`Remove credentials from ${label} before saving it in the repo.`);
  return value;
}

function placeholder(command: string): boolean {
  return /\bno test specified\b/i.test(command) ||
    command.split(/[\n;]|&&|\|\|/).every((part) =>
      /^(?:#.*|set\s+-[a-z]+|true|:|exit\s+0|(?:echo|printf)\b.*)?$/.test(part.trim().split(/\s#/, 1)[0]!.trimEnd()));
}

function requireStandalone(command: string, existingNotes?: string[]) {
  if (isPlaceholderGate(command, existingNotes)) {
    throw new Error("Pass a real project check after --. The standalone script must run a check that can fail.");
  }
}

/** A nested logging step can be harmless, but a gate made up only of such steps is empty. */
function isPlaceholderGate(command: string, existingNotes?: string[], depth = 0, pipefail = false, errexit = false): boolean {
  if (/(?:^|[\n;&|])\s*(?:(?:exec|command|sh|bash|npx)\s+)*(?:(?:\.\/)?verify\.sh|va|verifyanything)(?:\s|[;&|]|$)/.test(command)) {
    throw new Error("The standalone script must work without va and cannot call itself.");
  }
  const { segments, segmentOps, groups = [] } = tokenizeCommand(command, false, { followGroups: true });
  let review = false;
  let lastCheck = -1;
  let guardedUntil = 0;
  const outer: { end: number; errexit: boolean; pipefail: boolean }[] = [];
  let nextGroup = 0;
  let lostStatus = false;
  const casePatterns: boolean[] = [];
  for (const [i, segment] of segments.entries()) {
    // Adjacent subshells each inherit the parent's options, even at equal nesting depths.
    while (outer.length && outer.at(-1)!.end <= i) ({ errexit, pipefail } = outer.pop()!);
    while (groups[nextGroup]?.start === i) {
      const { end } = groups[nextGroup++]!;
      if (end <= i) continue;
      outer.push({ end, errexit, pipefail });
      // A shell testing the status of a group suppresses -e throughout that group.
      const op = segmentOps[end - 1];
      if (op === "&&" || op === "||") errexit = false;
    }
    const grouped = segment[0]?.grouped;
    const args = segment.map((t) => t.text);
    const shell = inlineShellCommand(segment);
    let empty: boolean;
    if (shell) {
      if (!shell.command || depth >= 6) throw new Error("Cannot inspect the nested shell command. Pass the project check directly after --.");
      empty = isPlaceholderGate(shell.command, existingNotes, depth + 1, shell.pipefail, shell.errexit);
    } else if (args[0] === "set") {
      empty = true;
      for (const [j, flag] of args.entries()) {
        // A subshell can disable an inherited safeguard. Enabling one
        // inside the group cannot guarantee the outer script will stop.
        if (grouped && flag.startsWith("-")) continue;
        if (!/^[-+][a-zA-Z]+$/.test(flag)) continue;
        if (flag.includes("e") || (flag.endsWith("o") && args[j + 1] === "errexit")) errexit = flag.startsWith("-");
        if (flag.endsWith("o") && args[j + 1] === "pipefail") pipefail = flag.startsWith("-");
      }
    } else {
      empty = placeholder(args.join(" "));
    }
    const prior = segmentOps[i - 1];
    // A later "|| exit" cannot recover a status already replaced by a log.
    if (empty && lastCheck >= 0 && i >= guardedUntil && prior !== "&&" && prior !== "|" && prior !== "||") {
      lostStatus = true;
    } else if (!empty && !(lostStatus && prior === "||" && args[0] === "exit")) {
      const status = args[1] ?? "$?";
      const exits = lastCheck === i - 1 && prior === "||" && args[0] === "exit" && args.length <= 2 &&
        (status === "$?" || (/^[1-9]\d*$/.test(status) && Number(status) <= 255));
      lastCheck = i;
      lostStatus = false;
      // An explicit exit skips later logs in this shell only. At the closing
      // parenthesis the caller can still overwrite the group's failure.
      // An exit in a background job or pipeline cannot stop the calling shell.
      const op = segmentOps[i];
      guardedUntil = exits && op !== "&" && op !== "|" ? outer.at(-1)?.end ?? Infinity : 0;
      if (errexit && op !== "&&" && op !== "&") guardedUntil = Infinity;
    }
    if (args[0] === "case") casePatterns.push(true);
    else if (args[0] === "esac") casePatterns.pop();
    if (casePatterns.length) {
      if (segmentOps[i - 1] === ";;") casePatterns[casePatterns.length - 1] = true;
      if (segmentOps[i] === ")") casePatterns[casePatterns.length - 1] = false;
    }
    const pipeline = segmentOps[i] === "|" && !pipefail;
    if (pipeline || (empty && segmentOps[i - 1] === "||")) {
      // Pipelines in substitutions and case arms, optional tool probes and
      // grouped failure handlers need context that a static preview lacks.
      const previous = segments[i - 1];
      const next = segments[i + 1];
      const needsReview = pipeline
        ? segmentOps[i - 1] === "(" || casePatterns.at(-1) || (args[0] === "git" && args[1] === "ls-files")
        : (previous?.[0]?.text === "command" && /^-[vV]$/.test(previous[1]?.text ?? "")) ||
          ((args[0] === "echo" || args[0] === "printf") && segmentOps[i] === ";" &&
           next?.[0]?.text === "exit" && /^[1-9]\d*$/.test(next[1]?.text ?? ""));
      if (existingNotes && needsReview) {
        review = true;
        continue;
      }
      throw new Error("The command can hide a test failure. Run the check directly and keep its exit status.");
    }
  }
  // A final log can replace the check's exit status. Trace the whole suffix:
  // in "npm test; echo a && echo b" only the two logs depend on each other.
  if (lostStatus) {
    throw new Error("The command can hide a test failure. Stop on error or use && before logging success.");
  }
  if (review) existingNotes?.push("Review the shell logic in verify.sh. Confirm that a broken check still exits nonzero.");
  return lastCheck < 0 || placeholder(command);
}

type ReadImage = (path: string) => InitImage | undefined;

function jsonFile(read: ReadImage, path: string): Record<string, unknown> {
  const image = read(path);
  if (image) {
    try {
      const parsed = JSON.parse(image.text.replace(/^\uFEFF/, ""));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* Name the file without printing its contents. */ }
  }
  throw new Error(`Cannot read ${path}. Fix the JSON before setting up checks.`);
}

/** Infer one root npm test command only when a lockfile and tests back it up. */
function nativeCommand(repo: string, read: ReadImage, files: Set<string>, opts: InitOptions, notes: string[], existing?: InitImage) {
  const explicit = opts.command?.length ? plain(shellJoin(opts.command, "linux"), "the command") : undefined;
  const setup = opts.prepare !== undefined ? plain(opts.prepare, "the setup instructions") : undefined;
  if (opts.pythonVersion !== undefined && !existing && !explicit) {
    throw new Error("Give the Python project command after --, for example -- python -m unittest discover.");
  }
  const npmLock = npmLocks.find((name) => files.has(name));
  const otherLock = ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].some((name) => files.has(name));
  let command = explicit;
  const usingNpm = (!existing && !explicit) || /^npm\s+(?:run\s+)?(?:t|test)$/.test(explicit?.trim() ?? "");
  let runner = command;
  if (usingNpm) {
    if (!files.has("package.json") || !npmLock || otherLock) {
      throw new Error("No unambiguous locked npm project here. Pass a working command after -- and describe its dependencies with --prepare.");
    }
    const pkg = jsonFile(read, "package.json");
    const script = (pkg.scripts as { test?: unknown } | undefined)?.test;
    if (typeof script !== "string" || placeholder(script)) throw new Error("Add a working test script or pass the project command after --.");
    requireStandalone(script);
    runner = script;
    command ??= "npm test";
  }
  const nodeDefault = runner && usesNodeTestDiscovery(runner);
  if (usingNpm || nodeDefault) {
    const listing = listRepoFiles(repo);
    if (listing.gitError || listing.truncated) throw new Error("Could not inspect the full project file list. Check Git status before trying again.");
    if (!listing.files.some((f) => nodeDefault ? nodeDiscovers(f) : isTestFile(f) && /\.[cm]?[jt]sx?$/i.test(f))) {
      throw new Error("No test files found. Add a behavior check or give its command after --.");
    }
  }
  if (command) requireStandalone(command);
  let prepare = setup;
  const callsNpm = /(?:^|[\n;&|])\s*(?:(?:exec|command)\s+)*np[mx]\s/.test(command ?? existing?.text ?? "");
  const nodeCI = opts.github && opts.pythonVersion === undefined &&
    (opts.nodeVersion !== undefined || /(?:^|[\n;&|])\s*(?:exec\s+)?node\s/.test(command ?? existing?.text ?? ""));
  let validatedLock: string | undefined;
  if ((usingNpm || callsNpm || nodeCI) && npmLock && !otherLock && files.has("package.json")) {
    if (opts.github && !usingNpm) jsonFile(read, "package.json");
    const lock = jsonFile(read, npmLock);
    if (!Number.isInteger(lock.lockfileVersion)) throw new Error(`Regenerate ${npmLock} with npm before using it to install dependencies.`);
    validatedLock = npmLock;
    const version = [".nvmrc", ".node-version"].find((f) => files.has(f));
    const pin = !opts.github && !prepare && version ? read(version)?.text.trim() : undefined;
    prepare ??= `Use Node.js${pin && /^v?\d+(?:\.\d+){0,2}$/.test(pin) ? ` ${pin}` : ""} and run \`npm ci\` after checkout or a lockfile change.`;
  }
  const script = command && `#!/bin/sh\nset -eu\nCDPATH= cd "$(dirname "$0")"\n${command}\n`;
  if (existing) {
    if (process.platform !== "win32" && !(existing.mode & 0o111)) throw new Error("verify.sh is not executable. Review it and run chmod +x verify.sh.");
    if (placeholder(existing.text)) throw new Error("Replace the placeholder in verify.sh with a working check.");
    requireStandalone(existing.text, notes);
    if (script && script !== existing.text) throw new Error("verify.sh already exists. Edit it directly or omit the command to keep it.");
    command ??= "./verify.sh";
  }
  return { command: command!, script, prepare: prepare ?? "", validatedLock };
}

/** A teammate must be able to get the proposed files by checking out the repo. */
function ignoredFiles(repo: string, paths: string[]): string[] {
  try {
    return gitOrThrow(repo, ["check-ignore", "-z", "--stdin"], paths.join("\0") + "\0").split("\0").filter(Boolean);
  } catch (e) {
    if ((e as { status?: number }).status !== 1) throw e; // git returns 1 when no path is ignored.
    return [];
  }
}

function checkProjectFiles(repo: string, paths: string[], additions: string[]) {
  const ignored = ignoredFiles(repo, paths);
  if (ignored.length) throw new Error(`Git ignores ${ignored.join(", ")}. Include these files in the project before continuing.`);
  if (!additions.length) return;
  const tracked = gitOrThrow(repo, ["ls-files", "-z", "--cached", "--", ...additions]);
  const head = headCommit(repo);
  const committed = head ? gitOrThrow(repo, ["ls-tree", "-rz", "--name-only", head, "--", ...additions]) : "";
  const missing = (tracked || committed).split("\0")[0];
  if (missing) throw new Error(`${missing} is missing from the checkout. Resolve the deletion before setup.`);
}

/** The planner reads the checkout. It never invokes a package manager, test, hook or agent. */
export function planInit(repoInput: string, opts: InitOptions = {}): InitPlan {
  const repo = repoFolder(repoInput);
  const edits: InitEdit[] = [];
  const notes: string[] = [];
  const blockers: string[] = [];
  let command = "";
  let prepare = "";
  const inputs = createHash("sha256");
  const read: ReadImage = (path) => {
    const image = initImage(repo, path);
    if (image && /^(?:<{7}|>{7})(?: |$)/m.test(image.text)) throw new Error(`Resolve merge conflicts in ${path} first.`);
    inputs.update(JSON.stringify([path, image?.mode])).update(image?.text ?? "").update("\0");
    return image;
  };
  const add = (path: string, after: InitImage, before?: InitImage) => edits.push({ path, before, after });
  try {
    if (!isGitRepo(repo)) throw new Error("Choose a Git project or run git init first.");
    const candidates = ["package.json", ...npmLocks, "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", ".nvmrc", ".node-version"];
    if (opts.github) candidates.push(".python-version", ":(glob).github/workflows/*.yml", ":(glob).github/workflows/*.yaml");
    const paths = gitOrThrow(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard",
      "--exclude=venv/", "--exclude=.venv/", "--exclude=node_modules/", "--", ...candidates,
      ":(glob)**/AGENTS.md", ":(glob)**/CLAUDE.md", ":(glob)**/GEMINI.md"]).split("\0");
    const files = new Set(paths.filter((f) => f && lstatSync(join(repo, f), { throwIfNoEntry: false })));
    const gate = read("verify.sh");
    const native = nativeCommand(repo, read, files, opts, notes, gate);
    ({ command, prepare } = native);
    const github = opts.github ? planGithub(opts, files, read, native.validatedLock) : undefined;
    if (github && opts.prepare === undefined) prepare = github.prepare;
    if (!gate) add("verify.sh", { text: native.script!, mode: 0o755 });
    else notes.push("Keep the existing verify.sh.");
    if (!prepare) notes.push("No setup recipe detected. Use --prepare to describe the local tools and services.");

    const rules = read("AGENTS.md");
    const text = rules?.text ?? "";
    if (text.includes(start) !== text.includes(end)) throw new Error("Repair the incomplete verification section in AGENTS.md.");
    if (!text.includes("./verify.sh")) {
      if (text.includes(start) || /^#{1,6}\s+Verification\s*$/im.test(text)) {
        throw new Error("AGENTS.md already has verification instructions. Review them and add ./verify.sh there.");
      }
      const block = [start, "## Verification", "", ...(prepare ? [prepare] : []),
        "Run `./verify.sh` before handing off a change. Check the behavior the user asked for.",
        "When you add a check, make sure `./verify.sh` runs it.",
        "For a bug fix, show the same check fail before the fix and pass after it. Report failures and anything you skipped.", end];
      add("AGENTS.md", append(rules, block.join("\n"), true), rules);
    } else if (opts.prepare && !text.includes(opts.prepare)) {
      notes.push("Keep the existing instructions in AGENTS.md. Add the updated --prepare directions there by hand.");
    }
    const clients = ["CLAUDE.md", "GEMINI.md"];
    const local = ignoredFiles(repo, clients);
    for (const file of clients) {
      if (local.includes(file) || lstatSync(join(repo, file), { throwIfNoEntry: false })?.isSymbolicLink()) {
        notes.push(`Keep ${file}. Check that this ${local.includes(file) ? "ignored file" : "link"} points readers to AGENTS.md.`);
        continue;
      }
      const client = read(file);
      if (client && /^\s*@(?:\.\/)?AGENTS\.md\s*$/m.test(client.text)) continue;
      if (text.includes("@" + file) || text.includes("@./" + file) || (client && /^#{1,6}\s+Verification\s*$/im.test(client.text))) {
        notes.push(`Keep ${file}. Check that its rules include ./verify.sh before relying on them.`);
      } else add(file, append(client, "@AGENTS.md", true), client);
    }
    const nested = [...files].filter((f) => /\/(?:AGENTS|CLAUDE|GEMINI)\.md$/.test(f));
    if (nested.length) notes.push(`Review ${nested.length} nested instruction files for conflicting commands, including ${nested.slice(0, 5).join(", ")}.`);

    const covers = [...new Set(opts.covers)];
    for (const path of covers) {
      const problem = coverProblem(repo, plain(path, "a check path"));
      if (problem) throw new Error(problem);
    }
    const saved = read(registry);
    if (saved) {
      let checks;
      try {
        checks = parseRegistryBytes(repo, registry, Buffer.from(saved.text)).checks;
      } catch {
        throw new Error(`Cannot read ${registry}. Repair the existing checks before setup.`);
      }
      if (!checks.length) throw new Error("The existing registry is empty. Register a working check with va checks add first.");
      if (covers.length && !checks.some((c) => c.command === "./verify.sh" && covers.every((p) => c.covers.includes(p)))) {
        throw new Error("Keep the existing registry. Review its paths with va checks list before adding covers.");
      }
      notes.push("Keep the existing registry. Review its checks separately with va checks list.");
    } else {
      const check = { id: "project", lane: "rules", command: "./verify.sh", covers };
      const text = JSON.stringify({ version: 1, checks: [check] }, null, 2) + "\n";
      parseRegistryBytes(repo, registry, Buffer.from(text));
      add(registry, { text, mode: 0o644 });
      if (!covers.length) notes.push("The project check always runs. It claims no file coverage until you name paths with --covers.");
    }
    const ignore = read(".verify/.gitignore");
    const missing = ["runs/", "can-fail.lock"].filter((line) => !ignore?.text.split(/\r?\n/).includes(line));
    if (missing.length) add(".verify/.gitignore", append(ignore, missing.join("\n")), ignore);
    const required = ["verify.sh", "AGENTS.md", registry, ".verify/.gitignore"];
    if (github) {
      if (!github.existing) add(workflowPath, { text: github.text, mode: 0o644 });
      required.push(workflowPath, ...github.inputs);
      const tracked = new Set(gitOrThrow(repo, ["ls-files", "-z", "--cached", "--", ...github.inputs]).split("\0"));
      const local = github.inputs.filter((path) => !tracked.has(path));
      if (local.length) notes.push(`Commit ${local.join(", ")} with the workflow so the runner gets the same setup.`);
      notes.push(...github.notes);
    }
    checkProjectFiles(repo, required,
      edits.filter((e) => !e.before).map((e) => e.path));
    notes.push("Run ./verify.sh and show that it catches a real break. Keep existing CI checks.");
  } catch (error) {
    blockers.push((error as Error).message);
    edits.length = 0;
  }
  const fingerprint = inputs.update(JSON.stringify({ repo, command, prepare, edits, notes })).digest("hex");
  return { repo, command, prepare, edits, notes, blockers, fingerprint };
}

export function previewInit(plan: InitPlan) {
  const { edits, ...publicPlan } = plan;
  const changes = edits.map(({ path, before, after }) => {
    const existing = before?.text ?? "";
    const additions = after.text.slice(existing.length).replace(/\r?\n$/, "").split(/\r?\n/);
    const lines = existing ? existing.split("\n").length - Number(existing.endsWith("\n")) : 0;
    const diff = [before ? `--- a/${path}` : "--- /dev/null", `+++ b/${path}`,
      `@@ -${lines},0 +${lines + 1},${additions.length} @@`, ...additions.map((l) => "+" + l)].join("\n");
    return { path, action: before ? "append" : "create", mode: after.mode, diff };
  });
  return { ...publicPlan, changes };
}
