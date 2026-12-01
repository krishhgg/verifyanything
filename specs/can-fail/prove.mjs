#!/usr/bin/env node
// Checks the TLAPS proofs in CanFailCoreProof.tla and fails unless every obligation is proved.
//
//   node specs/can-fail/prove.mjs
//
// Uses `tlapm` from PATH when there is one. Otherwise it installs TLAPS 1.5.0 (Linux x86_64 only) into
// ~/.cache/verifyanything/tlaps-1.5.0 after checking the installer's SHA-256. TLAPS_STRETCH multiplies the
// provers' timeouts (default 4): on a busy machine a prover can time out on an obligation it proves when idle.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROOF = "CanFailCoreProof.tla";
const VERSION = "1.5.0";
const INSTALLER_URL = "https://github.com/tlaplus/tlapm/releases/download/202210041448/tlaps-1.5.0-x86_64-linux-gnu-inst.bin";
const INSTALLER_SHA256 = "ebb7a3f271bdb564f74cb0a2767ef7b9ff7045621a9be7c50d363a03c2e6f08a";
const PREFIX = join(homedir(), ".cache", "verifyanything", `tlaps-${VERSION}`);

function onPath() {
  const r = spawnSync("tlapm", ["--version"], { encoding: "utf8" });
  return !r.error && r.status === 0 ? "tlapm" : undefined;
}

async function install() {
  const bin = join(PREFIX, "bin", "tlapm");
  if (existsSync(bin)) return bin;
  if (process.platform !== "linux" || process.arch !== "x64") {
    console.error(`No tlapm on PATH, and this script installs TLAPS ${VERSION} only on Linux x86_64. Install TLAPS from https://github.com/tlaplus/tlapm/releases, put tlapm on PATH, and rerun.`);
    process.exit(2);
  }
  console.log(`Installing TLAPS ${VERSION} into ${PREFIX}`);
  const res = await fetch(INSTALLER_URL);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== INSTALLER_SHA256) throw new Error(`TLAPS installer checksum mismatch: got ${got}, want ${INSTALLER_SHA256}`);
  const tmp = mkdtempSync(join(tmpdir(), "tlaps-"));
  try {
    const installer = join(tmp, "install.bin");
    writeFileSync(installer, bytes);
    chmodSync(installer, 0o755);
    mkdirSync(dirname(PREFIX), { recursive: true });
    const r = spawnSync(installer, ["-d", PREFIX], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("The TLAPS installer failed.");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return bin;
}

async function main() {
  const tlapm = onPath() ?? (await install());
  const stretch = process.env.TLAPS_STRETCH ?? "4";
  // A fresh scratch copy, so a stale fingerprint cache can never count an obligation as proved.
  const work = mkdtempSync(join(tmpdir(), "tlaps-run-"));
  try {
    for (const f of ["CanFailCore.tla", PROOF]) writeFileSync(join(work, f), readFileSync(join(HERE, f)));
    const started = Date.now();
    const r = spawnSync(tlapm, ["--threads", String(Math.max(2, Math.min(8, Number(process.env.TLAPS_THREADS ?? 4)))), "--stretch", stretch, PROOF], {
      cwd: work,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    // The last summary line is the proof module's; the ones before belong to the standard modules.
    const summary = [...output.matchAll(/\[(?:INFO|ERROR)\]: (All (\d+) obligations? proved|(\d+)\/(\d+) obligations failed)\./g)].at(-1);
    if (r.status === 0 && summary?.[2] && Number(summary[2]) > 0) {
      console.log(`ok    ${PROOF}: all ${summary[2]} obligations proved, ${seconds}s`);
      return;
    }
    // Step errors name "line N, characters"; the module summaries name "line 1, character 1 to line ...".
    const failed = [...new Set([...output.matchAll(/File "\.\/(CanFailCore(?:Proof)?\.tla)", line (\d+), characters/g)].map((m) => `${m[1]}:${m[2]}`))];
    console.log(`FAIL  ${PROOF}: ${summary ? summary[1] : `tlapm exited with ${r.status}`}, ${seconds}s`);
    if (failed.length) console.log(`      unproved steps: ${failed.join(", ")}`);
    console.log("      A step that proves on an idle machine can time out on a busy one. Rerun with TLAPS_STRETCH=10 before you change the proof.");
    console.log(output.split("\n").slice(-40).map((l) => `      ${l}`).join("\n"));
    process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
