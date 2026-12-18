import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkTimeoutSeconds } from "./checks.js";
import { inProbeFolder, probe, probeEnv, probeProgram, repoFolder, runProgram } from "./exec.js";
import { readFile, TOOL_DIRS } from "./files.js";
import { resolveHome } from "../setup/clients.js";

export const TLC_JAR_VERSION = "1.7.4";
export const TLC_JAR_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLC_JAR_VERSION}/tla2tools.jar`;
export const TLC_JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
export const TLC_DOCKER_IMAGE = "eclipse-temurin:21-jre";

export type TlcExpectation =
  | { kind: "pass" }
  | { kind: "deadlock" }
  | { kind: "violation"; name: string };

export type TlcOutcome = TlcExpectation | { kind: "error" };

export type FormalRunnerKind = "java" | "docker";

export interface FormalInput {
  /** Spec directories or .cfg files (relative to repo or absolute inside repo). Defaults to `specs` if present. */
  targets?: string[];
  /** Runner to use: auto (Java 11+, else Docker), java, or docker. */
  runner?: "auto" | FormalRunnerKind;
  /** Worker count passed to TLC -workers ("auto" or 1..128). Default "auto". */
  workers?: string;
  /** Per-config timeout in seconds. Default 600. */
  timeoutSeconds?: number;
  /** Download pinned tla2tools.jar to ~/.cache/verifyanything/ when not found. Default true. */
  download?: boolean;
  /** Home folder override (for cache lookup). */
  home?: string;
  /** Optional progress callback invoked when downloading or after each config completes. */
  onLog?: (message: string) => void;
  onResult?: (item: FormalConfigResult) => void;
}

export interface FormalConfigResult {
  config: string;
  module: string;
  expected: TlcExpectation;
  actual: TlcOutcome;
  ok: boolean;
  /** True when TLC failed due to a syntax/parse/config/runner/timeout error rather than a model-check result. */
  toolError?: boolean;
  states?: string;
  durationMs: number;
  timedOut?: boolean;
  spawnError?: string;
  /** Last 60 lines of TLC output when the config failed. */
  tail?: string;
}

export interface FormalResult {
  runner: FormalRunnerKind;
  jar: string;
  passed: boolean;
  toolError: boolean;
  total: number;
  okCount: number;
  failedCount: number;
  results: FormalConfigResult[];
}

/** Parses `\* expect: ...` from a TLC `.cfg` file. Throws on malformed directives; defaults to pass when absent. */
export function parseExpectation(text: string): TlcExpectation {
  const line = text.match(/^\s*\\\*\s*expect\s*:(.*)$/im);
  if (!line) return { kind: "pass" };
  const value = line[1]!.trim();
  if (value === "pass") return { kind: "pass" };
  if (value === "deadlock") return { kind: "deadlock" };
  const viol = /^violation\s+(\S+)$/.exec(value);
  if (viol) return { kind: "violation", name: viol[1]! };
  throw new Error(`Invalid TLC expect directive "\\* expect:${line[1]!}". Use "pass", "deadlock", or "violation <Name>".`);
}

/** Parses the outcome TLC reported in its combined output. */
export function parseOutcome(output: string): TlcOutcome {
  if (/Model checking completed\. No error has been found\./.test(output)) return { kind: "pass" };
  const inv = output.match(/Error: Invariant (\S+) is violated/);
  if (inv) return { kind: "violation", name: inv[1]! };
  const act = output.match(/Error: Action property (\S+) is violated/);
  if (act) return { kind: "violation", name: act[1]! };
  if (/Error: Temporal properties were violated\./.test(output)) return { kind: "violation", name: "temporal" };
  if (/Error: Deadlock reached\./.test(output)) return { kind: "deadlock" };
  if (/The first argument of Assert evaluated to FALSE/.test(output)) return { kind: "violation", name: "assert" };
  return { kind: "error" };
}

/** Final distinct state count TLC printed, ignoring intermediate progress lines. */
export function finalStates(output: string): string | undefined {
  const counts = [...output.matchAll(/([\d,]+) distinct states found/g)];
  return counts.at(-1)?.[1];
}

export function describeOutcome(o: TlcExpectation | TlcOutcome): string {
  return o.kind === "violation" ? `violation ${o.name}` : o.kind;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Default cache location for the pinned tla2tools.jar. */
export function defaultTlcJarPath(home: string): string {
  return join(home, ".cache", "verifyanything", "tla2tools.jar");
}

/** Existing tla2tools.jar on this machine, or undefined. */
export function findTlaJar(home = resolveHome().home): string | undefined {
  const found = inspectTlaJar(home);
  return found && !found.missing ? found.path : undefined;
}

/**
 * Inspects local tla2tools.jar locations. `verified` is true when the jar comes from an explicit
 * environment override (`VA_TLA2TOOLS_JAR` / `TLA2TOOLS_JAR`) that exists as a file, or matches the
 * pinned `TLC_JAR_SHA256`.
 */
export function inspectTlaJar(
  home = resolveHome().home,
  opts: { includeSystem?: boolean } = {},
): { path: string; verified: boolean; fromEnv: boolean; missing?: boolean } | undefined {
  const envJar = process.env.VA_TLA2TOOLS_JAR || process.env.TLA2TOOLS_JAR;
  if (envJar) {
    const abs = resolve(envJar);
    try {
      if (statSync(abs).isFile()) return { path: abs, verified: true, fromEnv: true };
    } catch {
      // Missing or unreadable env override.
    }
    return { path: abs, verified: false, fromEnv: true, missing: true };
  }
  const candidates = [
    defaultTlcJarPath(home),
    join(home, "tla2tools.jar"),
    join(home, ".tlaplus", "tla2tools.jar"),
    ...(opts.includeSystem === false ? [] : ["/usr/local/lib/tla2tools.jar", "/usr/share/java/tla2tools.jar", "/opt/tla2tools.jar"]),
  ];
  let unverified: string | undefined;
  for (const c of candidates) {
    try {
      if (!statSync(c).isFile()) continue;
      if (sha256File(c) === TLC_JAR_SHA256) return { path: c, verified: true, fromEnv: false };
      unverified ??= c;
    } catch {
      // Missing or unreadable candidate; continue searching.
    }
  }
  return unverified ? { path: unverified, verified: false, fromEnv: false } : undefined;
}

/**
 * Resolves tla2tools.jar: env override first, then verified cache or auto-discovered jar matching the pinned
 * SHA-256, then downloads the pinned v1.7.4 jar and verifies its SHA-256 before moving it into place.
 */
export async function findOrDownloadTlcJar(opts: { home?: string; download?: boolean; onLog?: (msg: string) => void } = {}): Promise<string> {
  const resolved = resolveHome(opts.home);
  const home = resolved.home;
  const cached = defaultTlcJarPath(home);
  const found = inspectTlaJar(home, { includeSystem: resolved.realHome });
  if (found?.fromEnv && found.missing) throw new Error(`tla2tools.jar from environment does not exist: ${found.path}`);
  if (found?.verified) return found.path;
  if (opts.download === false) {
    throw new Error(
      `tla2tools.jar v${TLC_JAR_VERSION} (SHA-256 ${TLC_JAR_SHA256.slice(0, 12)}...) not found and --no-download is set. Omit --no-download to fetch it, or set VA_TLA2TOOLS_JAR.`,
    );
  }
  opts.onLog?.(`Downloading TLC (tla2tools.jar v${TLC_JAR_VERSION}) to ${cached}`);
  const res = await fetch(TLC_JAR_URL, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Failed to download tla2tools.jar (${res.status} ${res.statusText}). Set VA_TLA2TOOLS_JAR to a local copy.`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== TLC_JAR_SHA256) throw new Error(`tla2tools.jar SHA-256 mismatch: got ${got}, expected ${TLC_JAR_SHA256}. Refusing to save it.`);
  mkdirSync(dirname(cached), { recursive: true });
  const tmp = join(dirname(cached), `.tla2tools.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, cached);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return cached;
}

/**
 * The Java on PATH (outside `avoid`) and its major version. `java -version` prints to stderr:
 * `openjdk version "21.0.2"`, or `java version "1.8.0_392"` for Java 8 and older.
 */
export function probeJava(avoid: string[]): { line: string; major: number } | undefined {
  const java = probeProgram("java", avoid);
  if (!java) return undefined;
  const r = inProbeFolder((cwd) => spawnSync(java, ["-version"], { cwd, env: probeEnv(avoid), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }));
  if (r.error || r.status !== 0) return undefined;
  const text = `${r.stderr ?? ""}\n${r.stdout ?? ""}`;
  const line = text.split("\n").find((l) => /version\s+"/.test(l))?.trim() ?? text.trim().split("\n")[0]!.trim();
  const m = /version\s+"(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return { line, major: 0 };
  const first = Number(m[1]);
  return { line, major: first === 1 ? Number(m[2] ?? 0) : first };
}

/** Whether Docker is installed and its daemon responds (outside `avoid`). */
export function probeDocker(avoid: string[]): { ok: boolean; detail: string } {
  const r = probe("docker", ["info", "--format", "{{.ServerVersion}}"], { avoid });
  if (!r.ok) return { ok: false, detail: probeProgram("docker", avoid) ? "installed, daemon not running" : "not found" };
  return { ok: true, detail: r.output ? `Docker ${r.output}` : "running" };
}

function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Directories under the repo that should never be walked for spec configs. */
const SKIP_DIRS = new Set([".git", ...TOOL_DIRS]);

function walkConfigs(dir: string, rootReal: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.isSymbolicLink()) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkConfigs(p, rootReal, out);
    } else if (entry.isFile() && entry.name.endsWith(".cfg")) {
      if (isInside(realOr(p), rootReal)) out.push(p);
    }
  }
}

/** Collects sorted `.cfg` paths inside `repo` from the given directory or file targets. */
export function discoverConfigs(repoInput: string, targets: string[]): string[] {
  const repo = resolve(repoInput);
  const rootReal = realOr(repo);
  const found = new Set<string>();
  for (const raw of targets) {
    const abs = resolve(repo, raw);
    const lst = lstatSync(abs, { throwIfNoEntry: false });
    if (!lst) throw new Error(`Spec path does not exist: ${raw}`);
    const real = realOr(abs);
    if (!isInside(real, rootReal)) throw new Error(`Spec path ${raw} is outside the repository.`);
    if (lst.isSymbolicLink()) throw new Error(`Spec path ${raw} is a symbolic link; pass a real file or folder inside the repository.`);
    if (lst.isDirectory()) {
      const list: string[] = [];
      walkConfigs(abs, rootReal, list);
      for (const f of list) found.add(f);
    } else if (lst.isFile()) {
      if (!abs.endsWith(".cfg")) throw new Error(`${raw} is not a .cfg file or directory.`);
      found.add(abs);
    } else {
      throw new Error(`${raw} is not a regular file or directory.`);
    }
  }
  return [...found].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function checkWorkers(workers: string | undefined): string {
  if (workers === undefined || workers === "auto") return "auto";
  if (!/^[1-9]\d*$/.test(workers) || Number(workers) > 128) throw new Error(`workers must be "auto" or a whole number from 1 to 128, not "${workers}".`);
  return workers;
}

const VALID_MODULE = /^[A-Za-z0-9_]+$/;
const VALID_CFG = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.cfg$/;

/** Best-effort forced removal of a named Docker container when TLC is aborted, timed out, or killed. */
function forceRemoveContainer(name: string, avoid: string[]): void {
  const docker = probeProgram("docker", avoid);
  if (!docker) return;
  try {
    inProbeFolder((cwd) =>
      spawnSync(docker, ["rm", "-f", name], { cwd, env: probeEnv(avoid), stdio: "ignore", timeout: 5000 }),
    );
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Runs the TLC model checker on every `.cfg` under `targets` (or `specs/` by default).
 * Each config's `\* expect: ...` header controls whether TLC must pass, violate a named property, or deadlock,
 * so seeded-bug configs prove the model can fail for the right reason.
 */
export async function runFormal(repoInput: string, input: FormalInput = {}): Promise<FormalResult> {
  const repo = resolve(repoInput);
  const rootReal = realOr(repo);
  const runnerOpt = input.runner ?? "auto";
  if (!["auto", "java", "docker"].includes(runnerOpt)) throw new Error(`runner must be auto, java, or docker, not "${runnerOpt}".`);
  const workers = checkWorkers(input.workers);
  checkTimeoutSeconds(input.timeoutSeconds);
  const timeoutMs = (input.timeoutSeconds ?? 600) * 1000;

  let targets = input.targets?.filter(Boolean) ?? [];
  if (!targets.length) {
    const defaultDir = join(repo, "specs");
    const st = lstatSync(defaultDir, { throwIfNoEntry: false });
    if (st?.isDirectory()) targets = ["specs"];
    else throw new Error("No spec directory or .cfg files given, and specs/ does not exist. Pass a .cfg file or folder, e.g. va formal specs");
  }
  const cfgs = discoverConfigs(repo, targets);
  if (!cfgs.length) throw new Error(`No .cfg files found in ${targets.join(", ")}.`);

  // Avoid running any java or docker binary inside the repository (unless the repo is the user's home folder).
  const avoid = isInside(realOr(homedir()), rootReal) ? [] : [repoFolder(repo)];
  let runner: FormalRunnerKind;
  if (runnerOpt === "java") {
    const j = probeJava(avoid);
    if (!j || j.major < 11) throw new Error(j ? `TLC needs Java 11+, found ${j.line}.` : "Java 11+ not found on PATH.");
    runner = "java";
  } else if (runnerOpt === "docker") {
    const d = probeDocker(avoid);
    if (!d.ok) throw new Error(`Docker is not available (${d.detail}). Start Docker or use --runner java.`);
    runner = "docker";
  } else {
    const j = probeJava(avoid);
    if (j && j.major >= 11) runner = "java";
    else if (probeDocker(avoid).ok) runner = "docker";
    else throw new Error("TLC needs Java 11+ or Docker. Install a JDK 11+ (for example Temurin 21) or start Docker, then rerun.");
  }

  const jar = await findOrDownloadTlcJar({ home: input.home, download: input.download, onLog: input.onLog });
  if (runner === "docker") {
    const hasImage = probe("docker", ["image", "inspect", TLC_DOCKER_IMAGE], { avoid }).ok;
    if (!hasImage) {
      if (input.download === false) {
        throw new Error(`Docker image ${TLC_DOCKER_IMAGE} is not present locally and --no-download is set. Pull it with \`docker pull ${TLC_DOCKER_IMAGE}\` or omit --no-download.`);
      }
      input.onLog?.(`Pulling Docker image ${TLC_DOCKER_IMAGE} for TLC`);
      const pulled = await runProgram("docker", ["pull", TLC_DOCKER_IMAGE], { cwd: repo, timeoutMs: 300_000, avoid });
      if (pulled.timedOut || pulled.spawnError || pulled.exitCode !== 0) {
        const detail = pulled.timedOut ? "timed out" : pulled.spawnError ?? (pulled.stderr.trim() || `exit ${pulled.exitCode}`);
        throw new Error(`Failed to pull Docker image ${TLC_DOCKER_IMAGE}: ${detail}`);
      }
    }
  }
  const results: FormalConfigResult[] = [];
  let okCount = 0;

  for (const cfg of cfgs) {
    const rel = relative(rootReal, realOr(cfg)).split(sep).join("/");
    const dir = dirname(cfg);
    const file = basename(cfg);
    if (!VALID_CFG.test(file)) throw new Error(`Invalid TLC config name "${rel}": file names must start with a letter, digit, or underscore.`);
    const module = file.split(".")[0]!;
    if (!VALID_MODULE.test(module)) throw new Error(`Invalid TLA+ module name "${module}" from "${rel}".`);
    const tlaPath = join(dir, `${module}.tla`);
    const tlaRead = readFile(tlaPath, 16 * 1024 * 1024, { inside: repo });
    if (!("bytes" in tlaRead)) throw new Error(`Config ${rel} expects ${module}.tla in ${relative(rootReal, realOr(dir)).split(sep).join("/") || "."}, which ${tlaRead.missing ? "does not exist" : tlaRead.problem}.`);
    const cfgRead = readFile(cfg, 1024 * 1024, { inside: repo });
    if (!("bytes" in cfgRead)) throw new Error(`Could not read ${rel}: ${cfgRead.problem}`);

    const expected = parseExpectation(cfgRead.bytes.toString("utf8"));
    const meta = mkdtempSync(join(tmpdir(), "va-tlc-"));
    const containerName = runner === "docker" ? `va-tlc-${process.pid}-${randomBytes(4).toString("hex")}` : undefined;
    const tlcArgs = ["-XX:+UseParallelGC", "-cp", "JAR", "tlc2.TLC", "-config", file, "-workers", workers, "-cleanup", "-metadir", "META", `${module}.tla`];
    const [program, args] =
      runner === "java"
        ? ["java", tlcArgs.map((a) => (a === "JAR" ? jar : a === "META" ? meta : a))]
        : [
            "docker",
            [
              "run",
              "--rm",
              "--pull=never",
              "--name",
              containerName!,
              "--network",
              "none",
              "-v",
              `${dir}:/spec:ro`,
              "-v",
              `${jar}:/opt/tla2tools.jar:ro`,
              "-w",
              "/spec",
              TLC_DOCKER_IMAGE,
              "java",
              ...tlcArgs.map((a) => (a === "JAR" ? "/opt/tla2tools.jar" : a === "META" ? "/tmp/tlc-meta" : a)),
            ],
          ];
    let r;
    let cleanedContainer = false;
    const stopContainer = (): void => {
      if (!containerName || cleanedContainer) return;
      cleanedContainer = true;
      forceRemoveContainer(containerName, avoid);
    };
    try {
      r = await runProgram(program, args, {
        cwd: dir,
        timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        avoid,
        ...(containerName ? { onStop: stopContainer } : {}),
      });
    } catch (e) {
      stopContainer();
      throw e;
    } finally {
      if (containerName && (!r || r.timedOut || r.signal !== null)) stopContainer();
      rmSync(meta, { recursive: true, force: true });
    }
    const output = `${r.stdout}${r.stderr}`;
    const actual = parseOutcome(output);
    const states = finalStates(output);
    const exitedCleanly = !r.timedOut && !r.spawnError && r.signal === null && r.exitCode !== null;
    const actualExitConsistent = actual.kind === "pass" ? r.exitCode === 0 : actual.kind !== "error" && r.exitCode !== 0;
    const outcomeMatches = actual.kind === expected.kind && (expected.kind !== "violation" || (actual.kind === "violation" && actual.name === expected.name));
    const ok = exitedCleanly && actualExitConsistent && outcomeMatches;
    const toolError = !ok && (!exitedCleanly || actual.kind === "error" || !actualExitConsistent);
    if (ok) okCount++;
    const exitNote = r.timedOut
      ? `Timed out after ${Math.round(timeoutMs / 1000)}s.`
      : r.spawnError
        ? `Could not start ${program}: ${r.spawnError}`
        : r.signal !== null
          ? `Process killed by ${r.signal}.`
          : !actualExitConsistent && actual.kind !== "error"
            ? `Unexpected exit code ${r.exitCode} for ${describeOutcome(actual)}.`
            : "";
    const outTail = output.trimEnd().split("\n").slice(-60).join("\n");
    const item: FormalConfigResult = {
      config: rel,
      module,
      expected,
      actual,
      ok,
      ...(toolError ? { toolError: true } : {}),
      ...(states ? { states } : {}),
      durationMs: r.durationMs,
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(r.spawnError ? { spawnError: r.spawnError } : {}),
      ...(!ok ? { tail: [exitNote, outTail].filter(Boolean).join("\n") } : {}),
    };
    results.push(item);
    input.onResult?.(item);
  }

  return {
    runner,
    jar,
    passed: okCount === results.length,
    toolError: results.some((x) => x.toolError),
    total: results.length,
    okCount,
    failedCount: results.length - okCount,
    results,
  };
}
