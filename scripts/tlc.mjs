#!/usr/bin/env node
// Runs the TLC model checker on every config under the given spec directories.
//
//   node scripts/tlc.mjs specs            all specs
//   node scripts/tlc.mjs specs/can-fail   one spec
//
// <Module>.cfg checks <Module>.tla. <Module>.<variant>.cfg checks the same module, usually with a
// seeded bug switched on through a constant. A comment at the top of a config says what TLC must report:
//
//   \* expect: pass                  no error (the default)
//   \* expect: violation <Name>      the invariant or action property <Name> fails
//   \* expect: violation temporal    a temporal (liveness) property fails
//   \* expect: deadlock              TLC reaches a deadlock
//
// A seeded-bug config that TLC passes fails this script, so the check also proves the model can fail.
// TLC runs with a local `java` when there is one, otherwise in Docker (eclipse-temurin:21-jre).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const JAR_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const DOCKER_IMAGE = "eclipse-temurin:21-jre";

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function findJar() {
  if (process.env.VA_TLA2TOOLS_JAR) return resolve(process.env.VA_TLA2TOOLS_JAR);
  const cached = join(homedir(), ".cache", "verifyanything", "tla2tools.jar");
  if (existsSync(cached) && sha256(cached) === JAR_SHA256) return cached;
  console.log(`Downloading TLC (tla2tools.jar v1.7.4) to ${cached}`);
  const res = await fetch(JAR_URL);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== JAR_SHA256) throw new Error(`tla2tools.jar checksum mismatch: got ${got}, want ${JAR_SHA256}`);
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, bytes);
  return cached;
}

function has(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "ignore" });
  return !r.error && r.status === 0;
}

function configs(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...configs(p));
    else if (name.endsWith(".cfg")) out.push(p);
  }
  return out;
}

function expectation(cfg) {
  return parseExpectation(readFileSync(cfg, "utf8"));
}

export function parseExpectation(text) {
  const m = text.match(/^\\\*\s*expect:\s*(pass|deadlock|violation\s+(\S+))\s*$/m);
  if (!m || m[1] === "pass") return { kind: "pass" };
  if (m[1] === "deadlock") return { kind: "deadlock" };
  return { kind: "violation", name: m[2] };
}

export function outcome(output) {
  if (/Model checking completed\. No error has been found\./.test(output)) return { kind: "pass" };
  const inv = output.match(/Error: Invariant (\S+) is violated/);
  if (inv) return { kind: "violation", name: inv[1] };
  const act = output.match(/Error: Action property (\S+) is violated/);
  if (act) return { kind: "violation", name: act[1] };
  if (/Error: Temporal properties were violated\./.test(output)) return { kind: "violation", name: "temporal" };
  if (/Error: Deadlock reached\./.test(output)) return { kind: "deadlock" };
  if (/The first argument of Assert evaluated to FALSE/.test(output)) return { kind: "violation", name: "assert" };
  return { kind: "error" };
}

function describe(o) {
  return o.kind === "violation" ? `violation ${o.name}` : o.kind;
}

function runTlc(runner, jar, cfg) {
  const dir = dirname(cfg);
  const file = basename(cfg);
  const module = file.split(".")[0];
  const meta = mkdtempSync(join(tmpdir(), "tlc-"));
  const tlcArgs = ["-XX:+UseParallelGC", "-cp", "JAR", "tlc2.TLC", "-config", file, "-workers", "auto", "-cleanup", "-metadir", "META", `${module}.tla`];
  let cmd;
  let args;
  if (runner === "java") {
    cmd = "java";
    args = tlcArgs.map((a) => (a === "JAR" ? jar : a === "META" ? meta : a));
  } else {
    cmd = "docker";
    args = ["run", "--rm", "-v", `${dir}:/spec`, "-v", `${jar}:/opt/tla2tools.jar:ro`, "-w", "/spec", DOCKER_IMAGE, "java", ...tlcArgs.map((a) => (a === "JAR" ? "/opt/tla2tools.jar" : a === "META" ? "/tmp/tlc-meta" : a))];
  }
  const started = Date.now();
  const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  rmSync(meta, { recursive: true, force: true });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const states = finalStates(output);
  return { output, states, seconds: ((Date.now() - started) / 1000).toFixed(1) };
}

/** TLC prints progress lines while it runs; the last count is the total. */
export function finalStates(output) {
  const counts = [...output.matchAll(/([\d,]+) distinct states found/g)];
  return counts.at(-1)?.[1];
}

async function main() {
  const targets = process.argv.slice(2);
  if (!targets.length) {
    console.error("Usage: node scripts/tlc.mjs <spec dir>...");
    process.exit(2);
  }
  const cfgs = targets.filter((t) => existsSync(t)).flatMap((t) => (statSync(t).isDirectory() ? configs(resolve(t)) : [resolve(t)]));
  if (!cfgs.length) {
    console.log("No TLC configs found.");
    return;
  }
  const runner = has("java", ["-version"]) ? "java" : has("docker", ["info"]) ? "docker" : undefined;
  if (!runner) {
    console.error("TLC needs Java 11+ or Docker. Install a JDK (for example Temurin 21) or start Docker, then rerun.");
    process.exit(2);
  }
  const jar = await findJar();
  let failures = 0;
  for (const cfg of cfgs) {
    const want = expectation(cfg);
    const { output, states, seconds } = runTlc(runner, jar, cfg);
    const got = outcome(output);
    const ok = got.kind === want.kind && (got.kind !== "violation" || got.name === want.name);
    const rel = relative(process.cwd(), cfg);
    const detail = `${describe(got)}${states ? `, ${states} distinct states` : ""}, ${seconds}s`;
    if (ok) {
      console.log(`ok    ${rel}: ${detail}${want.kind === "pass" ? "" : " (expected)"}`);
    } else {
      failures++;
      console.log(`FAIL  ${rel}: expected ${describe(want)}, got ${detail}`);
      console.log(output.split("\n").slice(-60).map((l) => `      ${l}`).join("\n"));
    }
  }
  console.log(`${cfgs.length - failures} of ${cfgs.length} TLC configs behaved as expected.`);
  process.exit(failures ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
