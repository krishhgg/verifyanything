#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { LockedError } from "../src/lock.js";
import { sync } from "../src/sync.js";

const HELP = `usage: filesync <source> <dest> [--delete] [--dry-run] [--checksum] [--json]

Copies new and changed files from <source> into <dest>.
  --delete     also remove files in <dest> that are not in <source>
  --dry-run    show what would change, change nothing
  --checksum   compare file contents instead of size and modification time
  --json       print the result as JSON

Exit codes: 0 done, 1 some files failed, 2 bad arguments, 3 another sync into <dest> is running.`;

function parseArgs(argv) {
  const opts = { deleteExtra: false, dryRun: false, checksum: false, json: false };
  const paths = [];
  for (const a of argv) {
    if (a === "--delete") opts.deleteExtra = true;
    else if (a === "--dry-run" || a === "-n") opts.dryRun = true;
    else if (a === "--checksum" || a === "-c") opts.checksum = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--version") opts.version = true;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else paths.push(a);
  }
  return { opts, paths };
}

/** The path with every symbolic link resolved, for the part of it that exists. */
function physical(p) {
  const rest = [];
  for (let cur = p; ; cur = dirname(cur)) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch {
      if (dirname(cur) === cur) return p;
      rest.push(basename(cur));
    }
  }
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`filesync: ${err.message}\n\n${HELP}`);
    return 2;
  }
  const { opts, paths } = parsed;
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (opts.version) {
    console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    return 0;
  }
  if (paths.length !== 2) {
    console.error(`filesync: give a source and a destination folder\n\n${HELP}`);
    return 2;
  }
  // Compare real locations, so a link to the same folder can't hide an overlap.
  const [source, dest] = paths.map((p) => physical(resolve(p)));
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    console.error(`filesync: source folder ${paths[0]} not found`);
    return 2;
  }
  if (dest === source || dest.startsWith(source + sep)) {
    console.error("filesync: the destination cannot be the source or inside it");
    return 2;
  }
  if (source.startsWith(dest + sep)) {
    console.error("filesync: the source cannot be inside the destination");
    return 2;
  }
  let result;
  try {
    result = sync(source, dest, opts);
  } catch (err) {
    if (err instanceof LockedError) {
      console.error(`filesync: ${err.message}`);
      return 3;
    }
    throw err;
  }
  if (opts.json) console.log(JSON.stringify(result));
  else {
    const verb = result.dryRun ? "would " : "";
    for (const p of result.copied) console.log(`${verb}copy ${p}`);
    for (const p of result.deleted) console.log(`${verb}delete ${p}`);
    for (const f of result.failed) console.error(`failed ${f.path}: ${f.error}`);
    console.log(`${result.copied.length} copied, ${result.deleted.length} deleted, ${result.unchanged} unchanged, ${result.failed.length} failed${result.dryRun ? " (dry run: nothing changed)" : ""}`);
  }
  return result.failed.length ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
