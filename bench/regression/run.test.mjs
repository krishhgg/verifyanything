// Tests for the benchmark's agent runs: what the harness reads from an agent's output, and the runs it throws away.
// Run with `node --test bench/regression/run.test.mjs`. The agents here are stand-in scripts, so no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentStats } from "./harness.mjs";

const HARNESS = new URL("./harness.mjs", import.meta.url).pathname;

const lines = (...events) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

const claudeInit = (status) => ({ type: "system", subtype: "init", mcp_servers: status ? [{ name: "verifyanything", status }] : [], model: "claude-sonnet-5-5" });
const claudeToolUse = (name) => ({ type: "assistant", message: { content: [{ type: "text", text: "next" }, { type: "tool_use", id: name, name, input: {} }] } });
const claudeResult = (extra = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 7,
  total_cost_usd: 0.5,
  result: "done",
  modelUsage: {
    "claude-sonnet-5-5": { inputTokens: 10, outputTokens: 200, cacheReadInputTokens: 3000, cacheCreationInputTokens: 400 },
    "claude-haiku-5-5": { inputTokens: 5, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  },
  ...extra,
});
// What Claude Code printed when the weekly limit stopped a run, trimmed to the fields that matter.
const claudeLimit = claudeResult({ is_error: true, num_turns: 1, total_cost_usd: 0, terminal_reason: "api_error", api_error_status: 429, api_error_type: "rate_limit_error", api_error: "usage_limit_reached", result: "You've hit your weekly limit · resets Dec 9, 3am (UTC)" });

test("Claude's stream output gives the MCP server's status, its tool calls, tokens, and the result", () => {
  const out = lines(claudeInit("connected"), claudeToolUse("mcp__verifyanything__survey_repo"), claudeToolUse("Bash"), claudeToolUse("mcp__verifyanything__check_can_fail"), claudeResult());
  const s = agentStats("claude", out);
  assert.equal(s.turns, 7);
  assert.equal(s.costUsd, 0.5);
  assert.equal(s.isError, false);
  assert.equal(s.finalMessage, "done");
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 2);
  assert.equal(s.toolCalls, 3);
  assert.deepEqual(s.models, ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(s.tokens, { input: 15, cacheRead: 3000, cacheCreation: 400, output: 201 });
  assert.equal(s.usageLimit, null);
});

test("a Claude run whose MCP server failed, or that had none, says so", () => {
  assert.equal(agentStats("claude", lines(claudeInit("failed"), claudeResult())).mcpConnected, false);
  assert.equal(agentStats("claude", lines(claudeInit(null), claudeResult())).mcpConnected, false);
  // No init event at all: unknown, not connected.
  assert.equal(agentStats("claude", lines(claudeResult())).mcpConnected, null);
});

test("Claude's usage limit is read as a limit, and an ordinary error is not", () => {
  assert.match(agentStats("claude", lines(claudeInit("connected"), claudeLimit)).usageLimit, /weekly limit/);
  const failed = agentStats("claude", lines(claudeInit("connected"), claudeResult({ is_error: true, subtype: "error_max_budget_usd", result: "" })));
  assert.equal(failed.usageLimit, null);
  assert.equal(failed.isError, true);
});

test("a Claude session woken again by its own background tasks counts every turn, keeps the summary, and times the last real work", () => {
  // Claude Code 2.1.337 keeps a -p session open while the agent's background tasks run, and wakes the agent when one
  // ends: each wake prints another init and result. Turns restart at each result; cost and usage are cumulative.
  const at = (s) => new Date(Date.UTC(2026, 11, 9, 7, 0, 0) + s * 1000).toISOString();
  const init = (s) => ({ ...claudeInit("connected"), written_at: at(s) });
  const result = (s, turns, cost, text) => ({ ...claudeResult({ num_turns: turns, total_cost_usd: cost, result: text }), written_at: at(s) });
  const out = lines(
    init(0),
    claudeToolUse("Bash"),
    result(407, 26, 0.76, "The mutation run is still going."),
    init(410),
    claudeToolUse("Bash"),
    result(625, 8, 0.915, "./verify.sh runs everything."),
    init(815),
    result(816, 1, 0.932, "That notification is only a monitor timing out."),
  );
  const s = agentStats("claude", out);
  assert.equal(s.turns, 35);
  assert.equal(s.costUsd, 0.932);
  assert.equal(s.resultCount, 3);
  assert.equal(s.finalMessage, "./verify.sh runs everything.");
  // The last result after the agent used a tool: later ones only answered a stale notification.
  assert.equal(s.agentDoneMs, 625_000);
  assert.equal(s.toolCalls, 2);
  // One result, no timestamps (as batches before 2026-12-09 printed): no finish time to read.
  assert.equal(agentStats("claude", lines(claudeResult())).agentDoneMs, null);
});

test("a Claude run cut off before its result keeps the counts it has and marks the result missing", () => {
  const s = agentStats("claude", lines(claudeInit("connected"), claudeToolUse("mcp__verifyanything__survey_repo")));
  assert.equal(s.subtype, "no-result");
  assert.equal(s.turns, null);
  assert.equal(s.resultCount, 0);
  assert.equal(s.agentDoneMs, null);
  assert.equal(s.costUsd, null);
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 1);
});

const codexEvents = lines(
  { type: "thread.started", thread_id: "t" },
  { type: "item.completed", item: { type: "command_execution", command: "ls" } },
  { type: "item.completed", item: { type: "mcp_tool_call", server: "verifyanything", tool: "list_checks", status: "completed" } },
  { type: "item.completed", item: { type: "agent_message", text: "all set" } },
  { type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 700, output_tokens: 50 } },
);
// The line Codex logs under RUST_LOG=rmcp::service=info when a server answers its handshake.
const codexHandshake = (name) =>
  `2026-12-09T04:41:35.702311Z  INFO serve_inner: rmcp::service: Service initialized as client peer_info=Some(ServerPeerInfo { protocol_version: ProtocolVersion("2025-06-18"), server_info: Some(Implementation { name: "${name}", title: None, version: "0.1.0" }) })\n`;

test("Codex's MCP connection is read from its handshake log line", () => {
  const s = agentStats("codex", codexEvents, codexHandshake("plugin-runtime") + codexHandshake("verifyanything"));
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 1);
  assert.equal(s.turns, 2);
  assert.equal(s.inputTokens, 900);
  assert.equal(s.outputTokens, 50);
  assert.equal(s.finalMessage, "all set");
  // The handshake alone proves the connection when the agent never calls the server.
  assert.equal(agentStats("codex", lines({ type: "turn.completed", usage: {} }), codexHandshake("verifyanything")).mcpConnected, true);
  // Another server's handshake is not ours.
  assert.equal(agentStats("codex", lines({ type: "turn.completed", usage: {} }), codexHandshake("plugin-runtime")).mcpConnected, false);
  // A completed call to the server proves the connection even without the log line.
  assert.equal(agentStats("codex", codexEvents, "").mcpConnected, true);
});

test("Codex's usage limit is read from a failed turn or an error event", () => {
  const failed = lines({ type: "turn.started" }, { type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } });
  assert.match(agentStats("codex", failed, "").usageLimit, /usage limit/);
  assert.match(agentStats("codex", lines({ type: "error", message: "Rate limit reached for requests" }), "").usageLimit, /Rate limit/);
  assert.equal(agentStats("codex", lines({ type: "turn.failed", error: { message: "stream disconnected" } }), "").usageLimit, null);
  assert.equal(agentStats("codex", codexEvents, "").usageLimit, null);
});

// ---------------------------------------------------------------------------------------------------------------
// The run command with a stand-in agent.

/**
 * A batch folder, a stand-in `va` build, and a stand-in `claude` on PATH. The stand-in prints the init event with
 * the MCP status from FAKE_MCP (when the run has an MCP config with a server) and then FAKE_RESULT, and writes a
 * verify.sh. HOME points into the temp folder, so the harness's logs stay there.
 */
function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "va-reg-run-"));
  const va = join(base, "va", "dist", "cli.js");
  mkdirSync(join(base, "va", "dist"), { recursive: true });
  writeFileSync(va, "");
  mkdirSync(join(base, "va", "skill", "verify-anything"), { recursive: true });
  writeFileSync(join(base, "va", "skill", "verify-anything", "SKILL.md"), "---\nname: verify-anything\n---\n");
  const bin = join(base, "bin");
  mkdirSync(bin);
  const fake = `#!${process.execPath}
const { writeFileSync, appendFileSync } = require("node:fs");
appendFileSync(process.env.FAKE_LOG, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] !== "-p") {
  process.stdout.write("2.1.337 (Claude Code)\\n");
  process.exit(0);
}
const withServer = process.argv.includes("--plugin-dir");
const init = { type: "system", subtype: "init", mcp_servers: withServer ? [{ name: "verifyanything", status: process.env.FAKE_MCP }] : [] };
writeFileSync("verify.sh", "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
process.stdout.write(JSON.stringify(init) + "\\n" + process.env.FAKE_RESULT + "\\n");
`;
  writeFileSync(join(bin, "claude"), fake, { mode: 0o755 });
  const home = join(base, "home");
  mkdirSync(home);
  return { base, va, out: join(base, "batch"), env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: join(base, "calls.log") } };
}

function harness(args, env, cwd = tmpdir()) {
  return new Promise((resolveRun) => {
    // Run outside this checkout, so nothing written to the working folder lands in it.
    const child = spawn(process.execPath, [HARNESS, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

const runArgs = (sb, arms) => ["run", "--out", sb.out, "--va", sb.va, "--agents", "claude", "--arms", arms, "--fixtures", "jobrunner,csvtool", "--runs", "1", "--parallel", "1", "--timeout-min", "1"];
// Agent sessions the stand-in served, leaving out the harness's `claude --version`.
/** Removes the temp repos the batch's finished runs left for scoring. */
function cleanup(sb) {
  const runs = join(sb.out, "runs");
  if (existsSync(runs))
    for (const id of readdirSync(runs)) {
      const f = join(runs, id, "result.json");
      if (existsSync(f)) rmSync(JSON.parse(readFileSync(f, "utf8")).base, { recursive: true, force: true });
    }
  rmSync(sb.base, { recursive: true, force: true });
}

const calls = (sb) => (existsSync(sb.env.FAKE_LOG) ? readFileSync(sb.env.FAKE_LOG, "utf8").split("\n").filter((l) => l.startsWith("-p ")).length : 0);

test("a run stopped by the agent's usage limit is not saved, and the batch starts no more runs", { timeout: 60_000 }, async () => {
  const sb = sandbox();
  try {
    const r = await harness(runArgs(sb, "without"), { ...sb.env, FAKE_RESULT: JSON.stringify(claudeLimit) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /usage limit/i);
    assert.equal(calls(sb), 1, "only the first run started");
    const runs = readdirSync(join(sb.out, "runs"));
    for (const id of runs) assert.equal(existsSync(join(sb.out, "runs", id, "result.json")), false, `${id} has no result`);
    const [stopped] = runs.filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
    const record = JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"));
    assert.equal(record.length, 1);
    assert.equal(record[0].reason, "usage-limit");
    assert.match(record[0].detail, /weekly limit/);
    assert.equal(existsSync(record[0].base), false, "the run's temp folder is removed");
    assert.equal(existsSync(join(sb.out, "runs", stopped, "started")), false, "the run is no longer marked in flight");
    // The batch resumes the thrown-away run once the limit resets.
    const again = await harness(runArgs(sb, "without"), { ...sb.env, FAKE_RESULT: JSON.stringify(claudeResult()) });
    assert.equal(again.code, 0, again.out);
    assert.equal(calls(sb), 3);
    for (const id of readdirSync(join(sb.out, "runs"))) assert.equal(existsSync(join(sb.out, "runs", id, "result.json")), true, `${id} finished`);
  } finally {
    cleanup(sb);
  }
});

test("a with-arm run whose MCP server did not connect is not saved, and the batch stops", { timeout: 60_000 }, async () => {
  const sb = sandbox();
  try {
    const r = await harness(runArgs(sb, "with"), { ...sb.env, FAKE_MCP: "failed", FAKE_RESULT: JSON.stringify(claudeResult()) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /MCP server did not connect/);
    assert.equal(calls(sb), 1);
    const runs = readdirSync(join(sb.out, "runs"));
    assert.equal(runs.filter((id) => existsSync(join(sb.out, "runs", id, "result.json"))).length, 0);
    const [stopped] = runs.filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "mcp-not-connected");
  } finally {
    cleanup(sb);
  }
});

test("a connected with-arm run is saved with its MCP status, calls, and tokens", { timeout: 60_000 }, async () => {
  const sb = sandbox();
  try {
    const r = await harness(runArgs(sb, "with"), { ...sb.env, FAKE_MCP: "connected", FAKE_RESULT: JSON.stringify(claudeResult()) });
    assert.equal(r.code, 0, r.out);
    assert.equal(calls(sb), 2);
    const log = readFileSync(sb.env.FAKE_LOG, "utf8");
    assert.match(log, /--output-format stream-json --verbose/);
    for (const id of readdirSync(join(sb.out, "runs"))) {
      const result = JSON.parse(readFileSync(join(sb.out, "runs", id, "result.json"), "utf8"));
      assert.equal(result.mcpConnected, true);
      assert.equal(result.costUsd, 0.5);
      assert.deepEqual(result.tokens, { input: 15, cacheRead: 3000, cacheCreation: 400, output: 201 });
      assert.deepEqual(result.mcpServers, [{ name: "verifyanything", status: "connected" }]);
    }
  } finally {
    cleanup(sb);
  }
});

test("restat reads each run's saved log again and updates the agent's numbers, leaving the rest of the result alone", { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-restat-"));
  try {
    const out = join(base, "batch");
    const logs = join(base, "logs");
    mkdirSync(logs);
    mkdirSync(join(out, "runs", "kvlog.claude.with.1"), { recursive: true });
    mkdirSync(join(out, "runs", "kvlog.claude.without.1"), { recursive: true });
    writeFileSync(join(out, "config.json"), JSON.stringify({ set: "heldout-v3", logs }));
    // As the first parser saved it: turns and the message from the last result only.
    const saved = { id: "kvlog.claude.with.1", agent: "claude", arm: "with", fixture: "kvlog", n: 1, repo: "/gone", turns: 1, costUsd: 0.9, wallMs: 1_800_000, timedOut: true, checks: 2 };
    writeFileSync(join(out, "runs", "kvlog.claude.with.1", "result.json"), JSON.stringify(saved));
    writeFileSync(join(out, "runs", "kvlog.claude.with.1", "final-message.txt"), "That notification is only a monitor timing out.");
    writeFileSync(
      join(logs, "kvlog.claude.with.1.stdout"),
      lines(
        { ...claudeInit("connected"), written_at: "2026-12-09T07:00:00.000Z" },
        claudeToolUse("Bash"),
        claudeResult({ num_turns: 30, total_cost_usd: 0.8, result: "verify.sh is in place.", written_at: "2026-12-09T07:20:00.000Z" }),
        claudeResult({ num_turns: 1, total_cost_usd: 0.9, result: "That notification is only a monitor timing out.", written_at: "2026-12-09T07:29:00.000Z" }),
      ),
    );
    // A run with no log left is kept as it is.
    writeFileSync(join(out, "runs", "kvlog.claude.without.1", "result.json"), JSON.stringify({ id: "kvlog.claude.without.1", agent: "claude", arm: "without", fixture: "kvlog", n: 1, turns: 4 }));
    const r = await harness(["restat", out], process.env);
    assert.equal(r.code, 0, r.out);
    const now = JSON.parse(readFileSync(join(out, "runs", "kvlog.claude.with.1", "result.json"), "utf8"));
    assert.equal(now.turns, 31);
    assert.equal(now.agentDoneMs, 1_200_000);
    assert.equal(now.resultCount, 2);
    assert.equal(now.costUsd, 0.9);
    assert.equal(now.mcpConnected, true);
    assert.equal(now.wallMs, 1_800_000);
    assert.equal(now.timedOut, true);
    assert.equal(now.checks, 2);
    assert.equal(now.finalMessage, undefined);
    assert.equal(readFileSync(join(out, "runs", "kvlog.claude.with.1", "final-message.txt"), "utf8"), "verify.sh is in place.");
    assert.equal(JSON.parse(readFileSync(join(out, "runs", "kvlog.claude.without.1", "result.json"), "utf8")).turns, 4);
    assert.match(r.out, /kvlog\.claude\.without\.1: no log/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
