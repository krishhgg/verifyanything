#!/usr/bin/env node
// Talks to the Verify Anything MCP server the way an agent does: starts `va mcp` on stdio, sends one request, prints the reply.
//
// Usage:
//   node .agents/skills/verify-verifyanything/scripts/mcp-call.mjs list [--repo DIR]
//   node .agents/skills/verify-verifyanything/scripts/mcp-call.mjs call <tool> '<json arguments>' [--repo DIR]
//
// --repo sets the server's working directory (tools default to it). --bin runs another build, for example
// --bin /tmp/prefix/bin/va for a packed install; the default is this checkout's dist/cli.js.
// `list` prints {"tools": [...], "prompts": [...]}. `call` prints the tool's text reply and exits 1 when the tool reports an error.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const { values, positionals } = parseArgs({
  options: { repo: { type: "string" }, bin: { type: "string" } },
  allowPositionals: true,
});
const [action, tool, rawArgs] = positionals;
if (action !== "list" && !(action === "call" && tool)) {
  process.stderr.write("Usage: mcp-call.mjs list [--repo DIR]  |  mcp-call.mjs call <tool> '<json>' [--repo DIR] [--bin PATH]\n");
  process.exit(2);
}

const cli = join(checkout, "dist", "cli.js");
if (!values.bin && !existsSync(cli)) {
  process.stderr.write(`No build at ${cli}. Run npm run build first.\n`);
  process.exit(2);
}
const command = values.bin ?? process.execPath;
const args = values.bin ? ["mcp"] : [cli, "mcp"];

let parsed = {};
if (rawArgs) {
  try {
    parsed = JSON.parse(rawArgs);
  } catch (e) {
    process.stderr.write(`Arguments must be JSON: ${e.message}\n`);
    process.exit(2);
  }
}

const client = new Client({ name: "verify-verifyanything", version: "1" });
await client.connect(new StdioClientTransport({ command, args, cwd: resolve(values.repo ?? process.cwd()), stderr: "inherit" }));
try {
  if (action === "list") {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    process.stdout.write(JSON.stringify({ tools, prompts }, null, 2) + "\n");
  } else {
    const res = await client.callTool({ name: tool, arguments: parsed });
    for (const c of res.content ?? []) if (c.type === "text") process.stdout.write(c.text + "\n");
    if (res.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}
