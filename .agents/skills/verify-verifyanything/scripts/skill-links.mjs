#!/usr/bin/env node
// Checks the Markdown in the bundled skill and in this repo's verify skill: every relative link opens a file or
// folder that exists, every #anchor names a heading in its target, and every MCP tool the skill's Tools table
// names is one the server registers.
//
//   node .agents/skills/verify-verifyanything/scripts/skill-links.mjs [dir ...]
//
// Prints each problem as <file>: <problem> and exits 1 when there is one. Exit 0 prints how much it checked.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const dirs = process.argv.slice(2).length ? process.argv.slice(2) : ["skill/verify-anything", ".agents/skills/verify-verifyanything"];

function markdownFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...markdownFiles(p));
    else if (e.name.endsWith(".md")) out.push(p);
  }
  return out;
}

/** Text outside fenced code blocks and inline code, where a link is a link. */
function prose(text) {
  return text
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
    .replace(/`[^`\n]*`/g, "");
}

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces to hyphens, repeats numbered. */
function anchors(file) {
  const seen = new Map();
  const out = new Set();
  for (const line of prose(readFileSync(file, "utf8")).split("\n")) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = m[1]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

const problems = [];
let links = 0;
let files = 0;
for (const dir of dirs) {
  const abs = resolve(root, dir);
  if (!existsSync(abs)) {
    problems.push(`${dir}: folder not found`);
    continue;
  }
  for (const file of markdownFiles(abs)) {
    files++;
    const name = relative(root, file);
    for (const m of prose(readFileSync(file, "utf8")).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^[a-z]+:/i.test(target)) continue;
      links++;
      const [path, anchor] = target.split("#");
      const dest = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
      if (!existsSync(dest)) {
        problems.push(`${name}: link to ${target}, but ${relative(root, dest)} does not exist`);
        continue;
      }
      if (anchor !== undefined) {
        if (statSync(dest).isDirectory() || !dest.endsWith(".md")) problems.push(`${name}: link to ${target} has an anchor, but its target is not a Markdown file`);
        else if (!anchors(dest).has(anchor)) problems.push(`${name}: link to ${target}, but ${relative(root, dest)} has no heading with the anchor #${anchor}`);
      }
    }
  }
}

/** Splits a Markdown table row into trimmed cells, keeping escaped pipes (\|) inside cells. */
function tableCells(row) {
  const inner = row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.replaceAll("\\|", "|").trim());
}

// The Tools table's MCP column names tools agents will call. Each must be one the server registers.
const skill = resolve(root, "skill/verify-anything/SKILL.md");
const server = resolve(root, "src/mcp/server.ts");
let tools = 0;
if (existsSync(skill) && existsSync(server)) {
  const registered = new Set([...readFileSync(server, "utf8").matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]));
  const table = readFileSync(skill, "utf8").split("## Tools")[1]?.split("\n## ")[0] ?? "";
  const rows = table.split("\n").filter((l) => l.startsWith("|"));
  const header = rows[0] ? tableCells(rows[0]) : [];
  const mcpCol = header.findIndex((h) => /\bmcp\b/i.test(h));
  if (mcpCol === -1) {
    problems.push("skill/verify-anything/SKILL.md: Tools table has no MCP column");
  } else {
    const listed = new Set();
    for (const row of rows.slice(2)) {
      const cell = tableCells(row)[mcpCol] ?? "";
      for (const m of cell.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
        tools++;
        listed.add(m[1]);
        if (!registered.has(m[1])) problems.push(`skill/verify-anything/SKILL.md: the Tools table names the MCP tool ${m[1]}, which src/mcp/server.ts does not register`);
      }
    }
    for (const name of registered) {
      if (!listed.has(name)) problems.push(`skill/verify-anything/SKILL.md: the Tools table omits registered MCP tool ${name}`);
    }
    if (!tools) problems.push("skill/verify-anything/SKILL.md: found no MCP tools in the Tools table");
  }
}

if (problems.length) {
  for (const p of problems) console.log(p);
  console.log(`\n${problems.length} problem(s). Fix the link, the heading, or the tool name, then rerun.`);
  process.exit(1);
}
console.log(`ok: ${links} links in ${files} files, and ${tools} MCP tool names in the Tools table.`);
