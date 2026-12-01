#!/usr/bin/env node
// Removes a world made by fixture.mjs: stops the tmux server this run started on its own socket,
// then deletes the directory. It refuses any directory fixture.mjs did not make.
// Evidence recorded with `va attach --repo <this checkout>` lives in this checkout's .verify/runs/ and is not touched.
//
// Usage: node .agents/skills/verify-verifyanything/scripts/cleanup.mjs <root>
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const MARKER = ".va-verify-fixture";
const root = process.argv[2] ? resolve(process.argv[2]) : undefined;
if (!root) {
  process.stderr.write("Usage: cleanup.mjs <root printed by fixture.mjs>\n");
  process.exit(2);
}
if (!existsSync(root)) {
  process.stdout.write(`Nothing to remove: ${root} does not exist.\n`);
  process.exit(0);
}
if (!existsSync(join(root, MARKER))) {
  process.stderr.write(`Refusing to remove ${root}: it has no ${MARKER} file, so fixture.mjs did not make it.\n`);
  process.exit(1);
}

// Each run drives tmux on a socket named after its root, so this stops only what this run started.
const socket = basename(root);
const tmux = spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
const stoppedTmux = tmux.status === 0;

rmSync(root, { recursive: true, force: true });
process.stdout.write(`Removed ${root}${stoppedTmux ? ` and stopped tmux server -L ${socket}` : ""}.\n`);
