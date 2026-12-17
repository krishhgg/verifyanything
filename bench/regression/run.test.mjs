// Tests for the benchmark's agent runs: log parsing, isolated homes, env stripping, real `va setup`
// provisioning across arms/agents, and discard rules.
// Run with `node --test bench/regression/run.test.mjs` (after `npm run build`). The agents here are stand-in
// scripts, so no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { agentStats, buildIsolatedEnv, buildScoringEnv, checkBatchAuthCredentials, evaluateOracleCheck, findVaOnPath, freshFixture, inspectShellCommand, managedBinDir, persistSurvivors, prepareRunHome, probeVersion, recoverFixtureVerifiers, reserveRunSlot, scoreInPlace, syncAbandonedAuthFiles, syncRefreshedAuthFiles } from "./harness.mjs";
import { chmodTreeWritable, processStartTime, RUN_TOKEN_ENV, summarize } from "./lib.mjs";

// R49 #5: Identity-verified test teardown helper: tracks `(pid, start)` at spawn/discovery time, unregisters
// reaped children on `exit`, and verifies `processStartTime(pid) === start` before sending any signal.
function createPidGuard() {
  const tracked = new Map();
  const track = (pid, { start = processStartTime(pid), group = false } = {}) => {
    if (!Number.isInteger(pid) || pid <= 1 || !start) return null;
    tracked.set(pid, { start, group });
    return start;
  };
  const trackChild = (child, { group = true } = {}) => {
    if (!child?.pid) return null;
    const start = track(child.pid, { group });
    child.once("exit", () => tracked.delete(child.pid));
    return start;
  };
  const killPid = (pid, { group } = {}) => {
    const entry = tracked.get(pid);
    if (!entry) return false;
    tracked.delete(pid);
    if (processStartTime(pid) !== entry.start) return false;
    if (group ?? entry.group) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }
    if (processStartTime(pid) === entry.start) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    return true;
  };
  const cleanupAll = () => {
    for (const pid of [...tracked.keys()]) killPid(pid);
  };
  return { track, trackChild, killPid, cleanupAll };
}

const HARNESS = new URL("./harness.mjs", import.meta.url).pathname;
const REPO_VA = new URL("../../dist/cli.js", import.meta.url).pathname;

const lines = (...events) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

const claudeInit = (status) => ({ type: "system", subtype: "init", mcp_servers: status ? [{ name: "verifyanything", status }] : [], model: "claude-sonnet-5-5" });
const claudeToolUse = (name, input = {}, extraMsg = {}) => ({
  type: "assistant",
  message: { content: [{ type: "text", text: "next" }, { type: "tool_use", id: name, name, input }], ...extraMsg },
});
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
const claudeLimit = claudeResult({
  is_error: true,
  num_turns: 1,
  total_cost_usd: 0,
  terminal_reason: "api_error",
  api_error_status: 429,
  api_error_type: "rate_limit_error",
  api_error: "usage_limit_reached",
  result: "You've hit your weekly limit · resets Dec 9, 3am (UTC)",
});

test("Claude's stream output gives the MCP server's status, its tool calls, CLI calls, skill loading, tokens, and the result", () => {
  const out = lines(
    claudeInit("connected"),
    claudeToolUse("Skill", { skill: "verify-anything" }),
    claudeToolUse("mcp__verifyanything__survey_repo"),
    claudeToolUse("Bash", { command: "va survey && va plan --write" }),
    claudeToolUse("Bash", { command: "npx verifyanything@latest doctor; java -version; echo 'va run'" }),
    claudeToolUse("mcp__verifyanything__check_can_fail"),
    claudeResult(),
  );
  const s = agentStats("claude", out);
  assert.equal(s.turns, 7);
  assert.equal(s.costUsd, 0.5);
  assert.equal(s.isError, false);
  assert.equal(s.finalMessage, "done");
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 2);
  assert.equal(s.vaCliCalls, 2);
  assert.equal(s.npxVaCalls, 1);
  assert.equal(s.skillLoaded, true);
  assert.equal(s.toolCalls, 5);
  assert.deepEqual(s.models, ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(s.tokens, { input: 15, cacheRead: 3000, cacheCreation: 400, output: 201 });
  assert.equal(s.inputTokens, 3415);
  assert.equal(s.cachedInputTokens, 3000);
  assert.equal(s.uncachedInputTokens, 415);
  assert.equal(s.outputTokens, 201);
  assert.equal(s.tokensEstimatedFromStream, false);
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

test("a Claude run cut off before its result keeps counts and sums deduplicated assistant stream tokens", () => {
  // Streamed chunks for the same message.id must not be double-counted; distinct message.ids add up.
  const out = lines(
    claudeInit("connected"),
    claudeToolUse("Read", { file_path: "/tmp/w-1/home/.claude/skills/verify-anything/SKILL.md" }, {
      id: "msg_1",
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 40 },
    }),
    claudeToolUse("mcp__verifyanything__survey_repo", {}, {
      id: "msg_1",
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 120 },
    }),
    claudeToolUse("Bash", { command: "va can-fail --check unit --expect 'a|b'" }, {
      id: "msg_2",
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 50, cache_read_input_tokens: 2500, cache_creation_input_tokens: 100, output_tokens: 80 },
    }),
  );
  const s = agentStats("claude", out);
  assert.equal(s.subtype, "no-result");
  assert.equal(s.turns, null);
  assert.equal(s.resultCount, 0);
  assert.equal(s.agentDoneMs, null);
  assert.equal(s.costUsd, null);
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 1);
  assert.equal(s.vaCliCalls, 1);
  assert.equal(s.skillLoaded, true);
  assert.equal(s.tokensEstimatedFromStream, true);
  assert.deepEqual(s.models, ["claude-sonnet-5-5"]);
  assert.deepEqual(s.tokens, { input: 150, cacheRead: 4500, cacheCreation: 600, output: 200 });
  assert.equal(s.inputTokens, 5250);
  assert.equal(s.cachedInputTokens, 4500);
  assert.equal(s.uncachedInputTokens, 750);
  assert.equal(s.outputTokens, 200);
});

const codexEvents = lines(
  { type: "thread.started", thread_id: "t" },
  { type: "item.completed", item: { type: "command_execution", command: "/bin/bash -lc 'cat ~/.codex/skills/verify-anything/SKILL.md && va survey && va plan'" } },
  { type: "item.completed", item: { type: "mcp_tool_call", server: "verifyanything", tool: "list_checks", status: "completed" } },
  { type: "item.completed", item: { type: "agent_message", text: "all set" } },
  { type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 700, output_tokens: 50 } },
);
// The line Codex logs under RUST_LOG=rmcp::service=info when a server answers its handshake.
const codexHandshake = (name) =>
  `2026-12-09T04:41:35.702311Z  INFO serve_inner: rmcp::service: Service initialized as client peer_info=Some(ServerPeerInfo { protocol_version: ProtocolVersion("2025-06-18"), server_info: Some(Implementation { name: "${name}", title: None, version: "0.1.0" }) })\n`;

test("Codex stats read MCP handshake, split cached/uncached tokens, unwrap bash -lc va calls, and detect skill reads", () => {
  const s = agentStats("codex", codexEvents, codexHandshake("plugin-runtime") + codexHandshake("verifyanything"));
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 1);
  assert.equal(s.vaCliCalls, 2);
  assert.equal(s.npxVaCalls, 0);
  assert.equal(s.skillLoaded, true);
  assert.equal(s.turns, 2);
  assert.equal(s.inputTokens, 900);
  assert.equal(s.cachedInputTokens, 700);
  assert.equal(s.uncachedInputTokens, 200);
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

test("Gemini stream-json parser accumulates assistant deltas, handles real init without mcp_servers, and rejects disconnect false positives", () => {
  // Real Gemini CLI stream-json init has NO mcp_servers field, and assistant responses stream as deltas.
  const out = lines(
    { type: "init", timestamp: "2026-12-15T20:00:00Z", session_id: "s1", model: "gemini-2.5-pro" },
    { type: "message", role: "assistant", content: "Running checks...", delta: true },
    { type: "tool_use", tool_id: "t1", tool_name: "activate_skill", parameters: { name: "verify-anything" } },
    { type: "tool_result", tool_id: "t1", status: "success", output: "loaded" },
    { type: "tool_use", tool_id: "t2", tool_name: "run_shell_command", parameters: { command: "va survey && npx verifyanything@latest plan" } },
    { type: "tool_result", tool_id: "t2", status: "success", output: "ok" },
    { type: "message", role: "assistant", content: "All checks ", delta: true },
    { type: "message", role: "assistant", content: "passed.", delta: true },
    { type: "result", status: "success", stats: { input_tokens: 1500, cached: 1000, input: 500, output_tokens: 120, tool_calls: 2 } },
  );
  // With positive stdio handshake tap, mcpConnected is true even with zero MCP tool calls.
  const s = agentStats("gemini", out, "", { mcpHandshake: true });
  assert.equal(s.mcpConnected, true);
  assert.equal(s.mcpCalls, 0);
  assert.equal(s.vaCliCalls, 1);
  assert.equal(s.npxVaCalls, 1);
  assert.equal(s.skillLoaded, true);
  assert.equal(s.turns, 2);
  assert.equal(s.inputTokens, 1500);
  assert.equal(s.cachedInputTokens, 1000);
  assert.equal(s.uncachedInputTokens, 500);
  assert.equal(s.outputTokens, 120);
  assert.equal(s.finalMessage, "All checks passed.");
  assert.deepEqual(s.models, ["gemini-2.5-pro"]);
  assert.equal(s.usageLimit, null);

  // Without handshake or MCP tool calls, negative stderr lines must NEVER falsely classify as connected.
  const minimalInit = lines({ type: "init", session_id: "s2", model: "gemini-2.5-pro" });
  assert.equal(agentStats("gemini", minimalInit, "MCP server 'verifyanything' disconnected\n").mcpConnected, false);
  assert.equal(agentStats("gemini", minimalInit, "verifyanything not connected\n").mcpConnected, false);
  assert.equal(agentStats("gemini", minimalInit, "verifyanything failed: ECONNREFUSED\n").mcpConnected, false);
  // S12: "Unsuccessfully connected to verifyanything" must NEVER match as connected, and when the tap reports
  // mcpHandshake === false, stderr text cannot override the missing handshake.
  assert.equal(agentStats("gemini", minimalInit, "Unsuccessfully connected to verifyanything\n").mcpConnected, false);
  assert.equal(agentStats("gemini", minimalInit, "Successfully connected to 'verifyanything'\n").mcpConnected, true);
  assert.equal(agentStats("gemini", minimalInit, "Successfully connected to 'verifyanything'\n", { mcpHandshake: false }).mcpConnected, false);

  const limited = agentStats("gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "error", message: "RESOURCE_EXHAUSTED: quota exceeded" }));
  assert.match(limited.usageLimit, /RESOURCE_EXHAUSTED/i);
  assert.equal(limited.mcpConnected, false);
});

test("inspectShellCommand handles wrappers, control flow, command substitutions without double-counting, heredocs, here-strings, comments, and ignores non-va commands", () => {
  assert.deepEqual(inspectShellCommand("env CI=1 /tmp/bin/va run --check unit && va report"), { vaCliCalls: 2, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("if ! va run --check unit; then exit 1; fi"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("OUT=$(va survey --json)"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // S8: compound command substitution must be counted once, not re-parsed into outer segments.
  assert.deepEqual(inspectShellCommand("x=$(va survey && va plan --json)"), { vaCliCalls: 2, npxVaCalls: 0, skillRead: false });
  // S8: quoted heredoc body writing a script must not be counted as executed CLI calls.
  assert.deepEqual(
    inspectShellCommand("cat <<'EOF' > verify.sh\n#!/bin/sh\nva run --check unit\n$(va survey)\nEOF\n"),
    { vaCliCalls: 0, npxVaCalls: 0, skillRead: false },
  );
  // S16: here-string `<<<` must NOT eat the next command as a heredoc body.
  assert.deepEqual(inspectShellCommand("cat <<< 'foo'\nva survey\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // S16: unquoted heredoc ignores plain text commands, expands single-quoted '$(...)' (single quotes are literal in heredocs), and handles multiline substitutions.
  assert.deepEqual(
    inspectShellCommand("cat <<EOF > out.txt\nva run --check unit\n'$(va survey)'\nEOF\n"),
    { vaCliCalls: 1, npxVaCalls: 0, skillRead: false },
  );
  assert.deepEqual(
    inspectShellCommand("cat <<EOF > out.txt\n$(\nva survey\nva plan\n)\nEOF\n"),
    { vaCliCalls: 2, npxVaCalls: 0, skillRead: false },
  );
  // S16: shell comments must be stripped before extracting command substitutions or splitting segments.
  assert.deepEqual(inspectShellCommand("echo ok # skip $(va survey) && va plan"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S21: multiline quoted shell wrapper containing an inner heredoc must unwrap first and count commands after EOF.
  assert.deepEqual(inspectShellCommand("/bin/bash -lc 'echo hi\ncat <<EOF\nva survey\nEOF\nva plan'"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("/bin/bash -lc 'pnpm dlx verifyanything@0.1.0 survey'"), { vaCliCalls: 0, npxVaCalls: 1, skillRead: false });
  assert.deepEqual(inspectShellCommand("echo 'va survey && npx verifyanything@latest' && java -version"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("sed -n '1,40p' /tmp/h/.claude/skills/verify-anything/references/promises.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  // S25: Skill path mentions in non-read commands, output redirects, here-strings, or wrapped heredocs must NOT count as skillRead.
  assert.deepEqual(inspectShellCommand("echo /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("ls /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("cat > /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("cat <<< /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(
    inspectShellCommand("/bin/bash -lc 'cat <<EOF\n/tmp/h/.claude/skills/verify-anything/SKILL.md\nEOF'"),
    { vaCliCalls: 0, npxVaCalls: 0, skillRead: false },
  );
  // S25: Actual file reads (read commands or `<` input redirection) after unwrapping DO count as skillRead.
  assert.deepEqual(inspectShellCommand("cat < /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand("/bin/bash -lc 'head -n 50 /tmp/h/.codex/skills/verify-anything/SKILL.md'"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  // S30: Search patterns and scripts must not be mistaken for input file operands, while actual file operands still count.
  assert.deepEqual(inspectShellCommand('rg --files | rg "verify-anything/SKILL.md"'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('rg -e "verify-anything/SKILL.md"'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('grep -F "verify-anything/SKILL.md"'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("sed -n '/verify-anything\\/SKILL.md/p'"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("awk '/verify-anything\\/SKILL.md/'"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'print("verify-anything/SKILL.md")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S35 / S38: Interpreter path mentions without an actual read call on the skill path, or write-only modes, must NOT count as skillRead.
  assert.deepEqual(inspectShellCommand('python3 -c \'print("open verify-anything/SKILL.md")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("python3 -c 'import sys; print(sys.argv[1])' verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'import sys; print(sys.argv[1]); print(open("README.md").read())\' verify-anything/SKILL.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'open("/tmp/h/.claude/skills/verify-anything/SKILL.md", "w").write("x")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'open("/tmp/h/.claude/skills/verify-anything/SKILL.md", mode="wb")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'from pathlib import Path; Path("/tmp/h/.claude/skills/verify-anything/SKILL.md").write_text("x")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'import sys; print(open(sys.argv[2]).read())\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S41: Variable bindings track source order and clear overwritten values (and evaluate RHS calls before LHS update).
  assert.deepEqual(inspectShellCommand('python3 -c \'p="verify-anything/SKILL.md"; p="README.md"; print(open(p).read())\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'print(open(p).read()); p="verify-anything/SKILL.md"\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'p="verify-anything/SKILL.md"; p=open(p).read(); print(p)\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  // S42: Python `-c` terminates option parsing so trailing option-like args (`-v`, `--`) stay verbatim in sys.argv.
  assert.deepEqual(inspectShellCommand("python3 -c 'import sys; print(open(sys.argv[2]).read())' -v README.md verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("python3 -c 'import sys; print(open(sys.argv[3]).read())' -v README.md verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  // S45: Interpreter comments outside string literals must be ignored when extracting assignments and calls.
  assert.deepEqual(inspectShellCommand('python3 -c \'p="README.md" # p="verify-anything/SKILL.md"\nprint(open(p).read())\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'# open("verify-anything/SKILL.md")\nprint("ok")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('node -e \'const p = "README.md"; // fs.readFileSync("verify-anything/SKILL.md")\nconsole.log(require("fs").readFileSync(p, "utf8"))\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'print(open("/tmp/dir#1/verify-anything/SKILL.md").read())\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  // S46: Interpreter option values before `-c`/`-e` (e.g. `-W ignore`, `-X dev`, `node -r mod`) must not shift argv indices.
  assert.deepEqual(inspectShellCommand("python3 -W ignore -c 'import sys; print(open(sys.argv[2]).read())' verify-anything/SKILL.md README.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("python3 -X dev -c 'import sys; print(open(sys.argv[2]).read())' verify-anything/SKILL.md README.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("python3 -W ignore -X dev -c 'import sys; print(open(sys.argv[1]).read())' verify-anything/SKILL.md README.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('node -r fs -e \'console.log(require("fs").readFileSync(process.argv[2], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S52: Node `--input-type module` before `-e` must consume `module` rather than shifting `process.argv` indices.
  assert.deepEqual(inspectShellCommand('node --input-type module -e \'import fs from "node:fs"; console.log(fs.readFileSync(process.argv[2], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('node --input-type module -e \'import fs from "node:fs"; console.log(fs.readFileSync(process.argv[1], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  // S56: Node `--test-timeout` and `--test-reporter` before `-e` must consume their values without locking `endOpts`.
  assert.deepEqual(inspectShellCommand('node --test-timeout 1000 -e \'console.log(require("fs").readFileSync(process.argv[1], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('node --test-timeout 1000 -e \'console.log(require("fs").readFileSync(process.argv[2], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('node --test-reporter spec -e \'console.log(require("fs").readFileSync(process.argv[1], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('node --test-reporter spec -e \'console.log(require("fs").readFileSync(process.argv[2], "utf8"))\' verify-anything/SKILL.md README.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S57: Direct `verifyanything`, global-flag `va --json --repo .`, and `npx --package=verifyanything` all count cleanly.
  assert.deepEqual(inspectShellCommand("verifyanything survey"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va --json --repo . survey"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("npx --package=verifyanything va survey"), { vaCliCalls: 0, npxVaCalls: 1, skillRead: false });
  assert.deepEqual(inspectShellCommand("npx -pverifyanything@0.1.0 va plan"), { vaCliCalls: 0, npxVaCalls: 1, skillRead: false });
  assert.deepEqual(inspectShellCommand('echo "works without verifyanything"\nnpm test\n'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S60: Boolean Node flags like `--no-warnings` must NOT swallow a following script filename (`run.js -e ...`).
  assert.deepEqual(inspectShellCommand('node --no-warnings run.js -e \'require("fs").readFileSync("verify-anything/SKILL.md")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S61: Subshell delimiters `(verifyanything run)` and attached redirections `va run>/dev/null` must be detected cleanly.
  assert.deepEqual(inspectShellCommand("(verifyanything run)"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va run>/dev/null"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("(cd pkg && va run>/dev/null)"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // S64: Array assignments and uncalled/shadowing function definitions are not CLI calls; single `&` and `\<newline>` continuations are parsed accurately.
  assert.deepEqual(inspectShellCommand("commands=(va run)"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("commands=(foo va run bar)"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("arr+=(va run)"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("commands=(\n  va\n  run\n)"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }\nva run"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va run\nva() { echo ok; }"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }\ncommand va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }\nunset -f va\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("unused() { va run; }\nnpm test"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("run_checks() { va run; }\nrun_checks"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("main() { run_checks; }\nrun_checks() { va run; }\nmain"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("sleep 1 & va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va \\\nrun"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va \\\r\nrun"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("echo 'va \\\nrun'"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // S69: Command/heredoc substitutions see active definitions at execution position, and `unset -v` preserves functions.
  assert.deepEqual(inspectShellCommand("va() { echo ok; }; unset -f va; x=$(va run)"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }; unset -v va; va run"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }; unset -v -f va; va run"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }; x=$(va run)"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }\nunset -f va\ncat <<EOF\n$(va run)\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo local; }; cat <<EOF; unset -f va\n$(va run)\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo local; }; unset -f va; cat <<EOF\n$(va run)\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("checks() {\ncat <<'EOF'\nfoo\nEOF\nva run\n}\nchecks\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // R17 #7: Executable heredocs (`bash <<'EOF'\nva run\nEOF`, inside or outside functions) count, while file-writing heredocs do not.
  assert.deepEqual(inspectShellCommand("bash <<'EOF'\nva run\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // R18 #5: Bundled shell options (`-euo pipefail`), `noexec` (`-n`, `-o noexec`), and effective stdin redirection (`</dev/null`).
  assert.deepEqual(inspectShellCommand("bash -euo pipefail <<'EOF'\nva run\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash -n <<'EOF'\nva run\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash -o noexec <<'EOF'\nva run\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash <<'EOF' </dev/null\nva run\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash </dev/null <<'EOF'\nva run\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash <<'EOF' 3</dev/null\nva run\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash 3<<'EOF'\nva run\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash <<'A' <<'B'\nva run\nA\necho ok\nB\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // R19 #5 / R20 #5: Empty final heredoc (including empty quoted delimiters `<<''` and `<<""`) still overrides earlier fd-0 heredoc stdin.
  assert.deepEqual(inspectShellCommand("bash <<'A' <<'B'\nva run\nA\nB\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash <<'A' <<''\nva run\nA\n\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('bash <<\'A\' <<""\nva run\nA\n\n'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash <<'A' <<''\nva run\nA\n\nva survey\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // R21 #5: Arithmetic left shifts (`$((1 << 2))`, multiline `$((1\n<< 2))`, `(( x = 1 << 2 ))`, `for ((...))`),
  // `${x#<<}`, and `a[1<<2]` are never mistaken for heredoc openers; arithmetic identifiers `(( va ))` / `$((va))`
  // are not CLI calls, while nested command substitutions and subshell pairs `$((va survey); (va plan))` still count.
  assert.deepEqual(inspectShellCommand("x=$((1 << 2))\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("x=$((1\n<< 2))\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("(( x = 1 << 2 ))\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("for ((i=1; i<(1<<2); i++)); do va run; done"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("echo ${x#<<}\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("a[1<<2]=5\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("x=$((va))"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("(( va ))"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("x=$(( $(va survey | wc -l) << 2 ))\nva run"), { vaCliCalls: 2, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("echo $((va survey); (va plan))"), { vaCliCalls: 2, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("((cat <<'EOF'); va run)\nva survey\nEOF\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // R22 #7: Array subscripts containing `<<` alongside `$(...)` do not consume subsequent commands as heredocs,
  // and C-style `for ((i=0; va; i++))` / `if (( va ))` arithmetic clauses never count variable `va` as a CLI call.
  assert.deepEqual(inspectShellCommand("a[1<<$(echo 2)]=4\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("a[1<<$(va survey | wc -l)]=4\nva run"), { vaCliCalls: 2, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("for ((i=0; va; i++)); do break; done"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("for ((i=0; i<$(va survey | wc -l); i++)); do break; done"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("if (( va )); then echo ok; fi"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("if true; then for ((i=0; va; i++)); do break; done; fi"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // R23 #7: `time (( va ))` / `time -p (( va ))` are arithmetic commands (0 calls), `time (va run)` runs in a
  // subshell (1 call), and nested arithmetic `a[1<<$(echo $((1<<2)))]=4\nva run` does not misparse `<<` as heredoc.
  assert.deepEqual(inspectShellCommand("time (( va ))"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("time -p (( va ))"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("time (va run)"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("a[1<<$(echo $((1<<2)))]=4\nva run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // R24 #8: Wrapper options on `time`, `command`, `exec`, and `nohup` are consumed before resolving the executable,
  // while `command -v` / `-pv` only query paths and do NOT execute `va`.
  assert.deepEqual(inspectShellCommand("time -p va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("time -- va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("command -- va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("command -p va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo ok; }; command -- va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("command -v va"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("command -pv va"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("exec -a myva va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("nohup -- va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  // R25 #8: Absolute external wrapper paths (`/usr/bin/env`, `/usr/bin/timeout`, `/usr/bin/nohup`, `/usr/bin/time`) normalize cleanly.
  assert.deepEqual(inspectShellCommand("/usr/bin/env -- va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("/usr/bin/timeout -- 20 va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("/usr/bin/nohup -- va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("/usr/bin/time -p va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("f() {\nbash <<'EOF'\nva run\nEOF\n}\nf\n"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("f() {\nbash <<'EOF'\nva run\nEOF\n}\necho ok\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash <<EOF\n$(va run)\nva survey\nEOF\n"), { vaCliCalls: 2, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("bash script.sh <<'EOF'\nva run\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("cat <<'EOF' > verify.sh\nva run\nEOF\n"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  // R17 #8 / R18 #6 / R19 #6: Subshell function changes (including inside negated conditionals `if ! (...)`) must not leak into parent.
  assert.deepEqual(inspectShellCommand("va() { echo local; }; (unset -f va; va run); va survey"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("va() { echo local; }; (unset -f va; x=$(va run)); va survey"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("(va() { echo local; }; va run); va survey"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("if (va() { :; }; va run); then echo ok; fi; va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("if ! (va() { :; }; va run); then echo ok; fi; va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("while (va() { :; }; va run); do break; done; va run"), { vaCliCalls: 1, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('python3 -c \'open("/tmp/other.txt"); print("verify-anything/SKILL.md")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand("node -e 'console.log(process.argv[1])' /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('node -e \'require("fs").openSync("/tmp/h/.claude/skills/verify-anything/SKILL.md", "w")\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: false });
  assert.deepEqual(inspectShellCommand('rg "can-fail" /tmp/h/.claude/skills/verify-anything/SKILL.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('rg -e "can-fail" /tmp/h/.claude/skills/verify-anything/SKILL.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand("cat -n /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand("wc -l /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('python3 -c \'print(open("/tmp/h/.codex/skills/verify-anything/SKILL.md").read())\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand("python3 -c 'import sys; print(open(sys.argv[1]).read())' /tmp/h/.codex/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('python3 -c \'from pathlib import Path; p = Path("/tmp/h/.codex/skills/verify-anything/SKILL.md"); print(p.read_text())\''), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand('node -e \'const fs=require("fs"); console.log(fs.readFileSync(process.argv[1], "utf8"))\' /tmp/h/.claude/skills/verify-anything/SKILL.md'), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
  assert.deepEqual(inspectShellCommand("perl -ne 'print' /tmp/h/.claude/skills/verify-anything/SKILL.md"), { vaCliCalls: 0, npxVaCalls: 0, skillRead: true });
});

test("agentStats rejects arbitrary JSON values without throwing, validates work fields, detects startup errors, and counts Codex file_change", () => {
  const bogusLines = [
    "null",
    "{}",
    '"could not log in"',
    "[]",
    "42",
    "true",
    '{"type":"bogus"}',
    '{"type":"result"}',
    '{"type":"result","stats":{}}',
    '{"type":"assistant","message":{}}',
    '{"type":"item.completed"}',
    '{"type":"item.completed","item":{"type":"command_execution"}}',
  ].join("\n") + "\n";
  for (const agent of ["claude", "codex", "gemini"]) {
    const s = agentStats(agent, bogusLines, "");
    assert.equal(s.eventCount, 0, `${agent} must ignore arbitrary and malformed JSON values`);
    assert.equal(s.subtype, "no-json");
  }
  const codexAuthFail = agentStats(
    "codex",
    lines({ type: "thread.started", thread_id: "t1" }, { type: "turn.started" }, { type: "turn.failed", error: { message: "401 Unauthorized: invalid API key" } }),
    "",
  );
  assert.equal(codexAuthFail.isError, true);
  assert.equal(codexAuthFail.subtype, "turn-failed");
  assert.match(codexAuthFail.startupError, /401 Unauthorized/);
  assert.equal(codexAuthFail.usageLimit, null);

  // S31: Completed Codex file_change counts as real work even if a subsequent turn disconnects.
  const codexEditDisconnect = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t2" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "file_change", changes: [{ path: "verify.sh", kind: "add" }], status: "completed" } },
      { type: "turn.failed", error: { message: "stream disconnected" } },
    ),
    "",
  );
  assert.equal(codexEditDisconnect.toolCalls, 1);
  assert.equal(codexEditDisconnect.turns, 1);
  assert.equal(codexEditDisconnect.startupError, null);
  assert.equal(codexEditDisconnect.usageLimit, null);

  // S33: Claude 401 followed by subtype error_during_execution with is_error omitted is still an error and startupError.
  const claudeMissingIsError = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "401 Unauthorized" },
      { type: "result", subtype: "error_during_execution", num_turns: 1 },
    ),
    "",
  );
  assert.equal(claudeMissingIsError.isError, true);
  assert.match(claudeMissingIsError.startupError, /401 Unauthorized/);

  // S34: Codex HTTP 429 Too Many Requests is recognized as usageLimit even after a completed file edit.
  const codex429 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t3" },
      { type: "item.completed", item: { type: "file_change", changes: [{ path: "verify.sh", kind: "add" }], status: "completed" } },
      { type: "turn.failed", error: { message: "unexpected status 429 Too Many Requests" } },
    ),
    "",
  );
  assert.match(codex429.usageLimit, /429 Too Many Requests/);

  // S36: Claude checks ALL errors (not only the first) for a terminal rate limit.
  const claudeSecondErr429 = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", message: "stream disconnected" },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "error_during_execution", num_turns: 2 },
    ),
    "",
  );
  assert.match(claudeSecondErr429.usageLimit, /429 Too Many Requests/);

  // S39: Claude recognizes structured rate limits (`errors: [...]` and `api_error_type: "rate_limit_error"`).
  const claudeErrorsArr429 = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "error_during_execution", errors: ["HTTP 429 Too Many Requests"] },
    ),
    "",
  );
  assert.equal(claudeErrorsArr429.isError, true);
  assert.match(claudeErrorsArr429.usageLimit, /429 Too Many Requests/);

  const claudeApiErrType = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "error_during_execution", api_error_type: "rate_limit_error" },
    ),
    "",
  );
  assert.equal(claudeApiErrType.isError, true);
  assert.match(claudeApiErrType.usageLimit, /rate_limit_error/);

  // S40: Pre-error tool calls do NOT count as post-error recovery when followed by an empty success result.
  const claudeEmptyAfter429 = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "" },
    ),
    "",
  );
  assert.equal(claudeEmptyAfter429.isError, true);
  assert.match(claudeEmptyAfter429.usageLimit, /429 Too Many Requests/);

  // S43: Claude `error` events carrying only structured fields (`api_error_type`, `api_error_status`, `api_error`, `errors`) are accepted.
  for (const errEvt of [
    { type: "error", api_error_type: "rate_limit_error" },
    { type: "error", api_error_status: 429 },
    { type: "error", api_error: "usage_limit_reached" },
    { type: "error", errors: ["HTTP 429 Too Many Requests"] },
  ]) {
    const s = agentStats(
      "claude",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        errEvt,
        { type: "result", subtype: "error_during_execution", num_turns: 1 },
      ),
      "",
    );
    assert.equal(s.isError, true);
    assert.ok(s.usageLimit, `expected usageLimit for ${JSON.stringify(errEvt)}`);
  }

  // S44: Unchanged cumulative Claude cost or Gemini pre-error tool_calls after a 429 must NOT clear usageLimit.
  const claudeUnchangedCost = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.25, result: "step 1" },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.25, result: "" },
    ),
    "",
  );
  assert.equal(claudeUnchangedCost.isError, true);
  assert.match(claudeUnchangedCost.usageLimit, /429 Too Many Requests/);

  const geminiUnchangedToolCount = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "tool_result", tool_id: "t1", status: "success", output: "ok" },
      { type: "error", message: "RESOURCE_EXHAUSTED: 429 Too Many Requests" },
      { type: "result", status: "success", stats: { tool_calls: 1 } },
    ),
    "",
  );
  assert.match(geminiUnchangedToolCount.usageLimit, /429 Too Many Requests/);

  // S47: Claude numeric `status: 429` on `result` (with or without `subtype: "success"`) is accepted and flagged as usageLimit.
  for (const resEvt of [{ type: "result", status: 429 }, { type: "result", subtype: "success", status: 429 }]) {
    const s = agentStats("claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), resEvt), "");
    assert.equal(s.isError, true);
    assert.match(s.usageLimit, /429/);
  }

  // S48: Claude checks ALL `system/init` events (and MCP tool calls) for `verifyanything` connections.
  const claudeLateInitMcp = agentStats(
    "claude",
    lines(
      claudeInit(null),
      claudeInit("connected"),
      claudeToolUse("mcp__verifyanything__survey_repo", {}),
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeLateInitMcp.mcpConnected, true);
  assert.equal(claudeLateInitMcp.mcpCalls, 1);

  // S49: Gemini failed-result cumulative stats (`output_tokens`, `tool_calls`) set the recovery baseline.
  const geminiFailedStatsSame = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "result", status: "error", error: { message: "RESOURCE_EXHAUSTED" }, stats: { output_tokens: 42, tool_calls: 1 } },
      { type: "result", status: "success", stats: { output_tokens: 42, tool_calls: 1 } },
    ),
    "",
  );
  assert.match(geminiFailedStatsSame.usageLimit, /RESOURCE_EXHAUSTED/);

  // S50: Gemini HTTP 401 followed by an empty zero-work success result keeps isError and startupError.
  const gemini401EmptySuccess = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "result", status: "success", stats: { tool_calls: 0, output_tokens: 0 } },
    ),
    "",
  );
  assert.equal(gemini401EmptySuccess.isError, true);
  assert.match(gemini401EmptySuccess.startupError, /401/);

  // S51: Codex pre-error command + HTTP 429 + turn.completed with positive output_tokens (no post-error work) keeps usageLimit.
  const codexPreErr429 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-pre" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "error", message: "unexpected status 429 Too Many Requests" },
      { type: "turn.completed", usage: { input_tokens: 500, output_tokens: 42 } },
    ),
    "",
  );
  assert.match(codexPreErr429.usageLimit, /429/);

  // S53: Structured usage limits (underscore identifiers, numeric error.code 429) across Claude, Gemini, and Codex.
  const claudeUnderscoreLimit = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", error: "usage_limit_reached" },
    ),
    "",
  );
  assert.match(claudeUnderscoreLimit.usageLimit, /usage_limit_reached/);

  const geminiCode429 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "error", error: { code: 429, message: "Please retry later" } },
    ),
    "",
  );
  assert.match(geminiCode429.usageLimit, /429/);

  const codexUnderscoreLimit = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-ul" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "turn.failed", message: "usage_limit_reached" },
    ),
    "",
  );
  assert.match(codexUnderscoreLimit.usageLimit, /usage_limit_reached/);

  // S54: Empty completions after failed auth results / errors do NOT mask auth failures across Claude, Gemini, and Codex.
  const claude401InResultOnly = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "result", subtype: "error_during_execution", result: "HTTP 401 Unauthorized" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "" },
    ),
    "",
  );
  assert.equal(claude401InResultOnly.isError, true);
  assert.match(claude401InResultOnly.startupError, /401/);

  const geminiFailedResult401 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "result", status: "error", error: { message: "HTTP 401 Unauthorized" } },
      { type: "result", status: "success", stats: { tool_calls: 0, output_tokens: 0 } },
    ),
    "",
  );
  assert.equal(geminiFailedResult401.isError, true);
  assert.match(geminiFailedResult401.startupError, /401/);

  const codex401ZeroTurn = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-401" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
    ),
    "",
  );
  assert.equal(codex401ZeroTurn.isError, true);
  assert.match(codex401ZeroTurn.startupError, /401/);

  // S58: Structured string/numeric 429 statuses, nested errors[].code, RESOURCE_EXHAUSTED, and insufficient_quota.
  for (const [agent, evts] of [
    ["claude", [{ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), { type: "result", api_error_status: "429" }]],
    ["claude", [{ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), { type: "result", errors: [{ code: 429, message: "Please retry later" }] }]],
    ["gemini", [{ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } }, { type: "error", status: "429" }]],
    ["gemini", [{ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } }, { type: "error", status: "RESOURCE_EXHAUSTED" }]],
    ["codex", [{ type: "thread.started", thread_id: "t-s58" }, { type: "item.completed", item: { type: "command_execution", command: "ls" } }, { type: "turn.failed", status: 429 }]],
    ["codex", [{ type: "thread.started", thread_id: "t-s58b" }, { type: "item.completed", item: { type: "command_execution", command: "ls" } }, { type: "error", code: "insufficient_quota" }]],
  ]) {
    const s = agentStats(agent, lines(...evts), "");
    assert.ok(s.usageLimit, `S58: expected usageLimit for ${agent} ${JSON.stringify(evts.at(-1))}`);
  }

  // S59: Codex HTTP 401 followed by an agent_message repeating the error and a zero-token turn.completed keeps failure state.
  const codex401MsgZeroTurn = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-s59" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "item.completed", item: { type: "agent_message", text: "HTTP 401 Unauthorized" } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
    ),
    "",
  );
  assert.equal(codex401MsgZeroTurn.isError, true);
  assert.match(codex401MsgZeroTurn.startupError, /401/);

  // S62: Gemini numeric HTTP 429 status and failed-result rate-limit text are accepted and flagged as usageLimit.
  const geminiNum429 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "result", status: 429 },
    ),
    "",
  );
  assert.equal(geminiNum429.isError, true);
  assert.equal(geminiNum429.subtype, "429");
  assert.match(geminiNum429.usageLimit, /429/);

  const geminiFailedText429 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "result", status: "error", result: "HTTP 429 Too Many Requests" },
    ),
    "",
  );
  assert.equal(geminiFailedText429.isError, true);
  assert.match(geminiFailedText429.usageLimit, /429/);

  // S63: Assistant text repeating HTTP 401/429 plus a zero-cost (or error-echoing) success result must NOT clear failures.
  const claudeS63Cases = [
    [
      "401 + num_turns 1 + empty result",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", message: "HTTP 401 Unauthorized" },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0, result: "" },
      ),
      "startup",
    ],
    [
      "401 + num_turns 0 + echoed error result",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", message: "HTTP 401 Unauthorized" },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "HTTP 401 Unauthorized" },
      ),
      "startup",
    ],
    [
      "429 + num_turns 1 + empty result",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 429 Too Many Requests" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0, result: "" },
      ),
      "limit",
    ],
    [
      "429 + num_turns 0 + echoed error result",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 429 Too Many Requests" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "HTTP 429 Too Many Requests" },
      ),
      "limit",
    ],
  ];
  for (const [label, raw, kind] of claudeS63Cases) {
    const s = agentStats("claude", raw, "");
    assert.equal(s.isError, true, `S63 (${label}): expected isError`);
    if (kind === "limit") assert.match(s.usageLimit, /429/, `S63 (${label}): expected usageLimit`);
    else assert.match(s.startupError, /401/, `S63 (${label}): expected startupError`);
  }

  const geminiEcho401 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "message", role: "assistant", content: "HTTP 401 Unauthorized" },
      { type: "result", status: "success", stats: { output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(geminiEcho401.isError, true);
  assert.match(geminiEcho401.startupError, /401/);

  const codexEcho401 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-s63" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "item.completed", item: { type: "agent_message", text: "HTTP 401 Unauthorized" } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexEcho401.isError, true);
  assert.match(codexEcho401.startupError, /401/);

  // S65: Gemini success result repeating pending 429 across any result text field (including `message`), or carrying structured error codes, must NOT clear usageLimit.
  for (const followUp of [
    { type: "result", status: "success", result: "HTTP 429", stats: { output_tokens: 9 } },
    { type: "result", status: "success", output: "HTTP 429", stats: { output_tokens: 9 } },
    { type: "result", status: "success", text: "HTTP 429", stats: { output_tokens: 9 } },
    { type: "result", status: "success", response: "HTTP 429", stats: { output_tokens: 9 } },
    { type: "result", status: "success", message: "HTTP 429 Too Many Requests", stats: { output_tokens: 10 } },
  ]) {
    const s = agentStats("gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: 429 }, followUp), "");
    assert.equal(s.isError, true, `S65: expected isError for ${JSON.stringify(followUp)}`);
    assert.match(s.usageLimit, /429/, `S65: expected usageLimit for ${JSON.stringify(followUp)}`);
  }
  const geminiStructuredCodeOnSuccess = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "result", status: "success", code: 429, stats: { output_tokens: 9 } },
    ),
    "",
  );
  assert.equal(geminiStructuredCodeOnSuccess.isError, true);
  assert.match(geminiStructuredCodeOnSuccess.usageLimit, /429/);

  // S66: Structured HTTP status codes stay preserved, and a trailing error echo after a filler message still prevents recovery.
  const codexS66 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-s66" },
      { type: "error", status: 401, message: "request failed" },
      { type: "item.completed", item: { type: "agent_message", text: "I'll check." } },
      { type: "item.completed", item: { type: "agent_message", text: "HTTP 401 Unauthorized" } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexS66.isError, true);
  assert.ok(codexS66.startupError);

  const geminiS66 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 401, message: "request failed" },
      { type: "message", role: "assistant", content: "HTTP 401 Unauthorized" },
      { type: "result", status: "success", stats: { output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(geminiS66.isError, true);
  assert.ok(geminiS66.startupError);

  // S67: Claude recovery after a non-rate-limit transient error (with tool work OR paid text-only recovery)
  // is NOT discarded when summary prose mentions "rate limit", and an unrecovered non-rate-limit error
  // never derives a new usageLimit from summary prose on a `subtype: "success"` result.
  const claudeRatelimiterRecovered = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "stream disconnected" },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.15, result: "Added rate limit tests. All 18 tests passed." },
    ),
    "",
  );
  assert.equal(claudeRatelimiterRecovered.isError, false);
  assert.equal(claudeRatelimiterRecovered.usageLimit, null);

  const claudeRatelimiterPaidTextRecovered = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "stream disconnected" },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "Added rate limit tests. All 18 tests passed." },
    ),
    "",
  );
  assert.equal(claudeRatelimiterPaidTextRecovered.isError, false);
  assert.equal(claudeRatelimiterPaidTextRecovered.usageLimit, null);

  const claudeDisconnectRateLimitProse = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "stream disconnected" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "Checked rate limit behavior." },
    ),
    "",
  );
  assert.equal(claudeDisconnectRateLimitProse.isError, true);
  assert.equal(claudeDisconnectRateLimitProse.usageLimit, null);

  // S65 (whitespace message): Gemini error + assistant error echo + trailing "\n" message + success does NOT clear usageLimit.
  const geminiTrailingNewline = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 429 },
      { type: "message", role: "assistant", content: "HTTP 429 Too Many Requests" },
      { type: "message", role: "assistant", content: "\n" },
      { type: "result", status: "success", stats: { output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(geminiTrailingNewline.isError, true);
  assert.match(geminiTrailingNewline.usageLimit, /429/);

  // S66 (Claude): Assistant filler message + error echo + paid "done" success result still keeps pending 429.
  const claudeEchoThenPaidDone = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "assistant", message: { content: [{ type: "text", text: "I'll check." }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "HTTP 429 Too Many Requests" }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "done" },
    ),
    "",
  );
  assert.equal(claudeEchoThenPaidDone.isError, true);
  assert.match(claudeEchoThenPaidDone.usageLimit, /429/);

  // S67 (budget-stop): `error_max_budget_usd` prose in `result` or top-level `message` discussing ratelimiter / rate limits
  // must NOT be treated as a usageLimit, while an independently established prior 429 limit IS preserved across a budget stop.
  for (const resEvt of [
    { type: "result", subtype: "error_max_budget_usd", is_error: true, num_turns: 5, total_cost_usd: 6.0, result: "Working on ratelimiter and rate limit tests." },
    { type: "result", subtype: "error_max_budget_usd", is_error: true, num_turns: 5, total_cost_usd: 6.0, message: "Working on rate limit tests." },
  ]) {
    const s = agentStats("claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "npm test" }), resEvt), "");
    assert.equal(s.isError, true);
    assert.equal(s.usageLimit, null, `S67: budget stop must not infer usageLimit from ${JSON.stringify(resEvt)}`);
  }

  // S67/S68 (CamelCase structured ID): Codex `error: { type: "RateLimitError", message: "Please retry later" }` triggers usageLimit.
  const codexRateLimitErrorType = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-rle" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "turn.failed", error: { type: "RateLimitError", message: "Please retry later" } },
    ),
    "",
  );
  assert.equal(codexRateLimitErrorType.isError, true);
  assert.match(codexRateLimitErrorType.usageLimit, /RateLimitError/);

  // S68 (Claude): Failed init + attempted MCP call + failed `tool_result` keeps mcpConnected: false while preserving mcpCalls: 1.
  const claudeFailedMcpCall = agentStats(
    "claude",
    lines(
      claudeInit("failed"),
      claudeToolUse("mcp__verifyanything__survey_repo", {}, { id: "m-fail" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", is_error: true, content: "Failed to connect" }] } },
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeFailedMcpCall.mcpCalls, 1);
  assert.equal(claudeFailedMcpCall.mcpConnected, false);

  const claudeSucceededMcpCall = agentStats(
    "claude",
    lines(
      claudeInit("failed"),
      claudeToolUse("mcp__verifyanything__survey_repo", {}, { id: "m-ok" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", is_error: false, content: '{"ok":true}' }] } },
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeSucceededMcpCall.mcpCalls, 1);
  assert.equal(claudeSucceededMcpCall.mcpConnected, true);

  // R17 #1: Claude unrecovered auth error with zero tools sets startupError even when trailing result reports cost > 0.
  const claudeAuthPaidZeroTools = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", status: 401 },
      { type: "assistant", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeAuthPaidZeroTools.isError, true);
  assert.match(claudeAuthPaidZeroTools.startupError, /401/);

  // R17 #2: Failed result omitting cost preserves prior cumulative cost baseline so same-cost success cannot clear 429.
  const claudeSameCostAfterOmitted429 = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "step 1" },
      { type: "result", subtype: "error_during_execution", api_error_status: 429 },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeSameCostAfterOmitted429.isError, true);
  assert.match(claudeSameCostAfterOmitted429.usageLimit, /429/);

  // R17 #3: Cancelled Claude MCP tool_result (or out-of-order result preceding tool_use) does NOT prove mcpConnected.
  const claudeCancelledMcp = agentStats(
    "claude",
    lines(
      claudeInit("failed"),
      claudeToolUse("mcp__verifyanything__survey_repo", {}),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", status: "cancelled" }] } },
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeCancelledMcp.mcpCalls, 1);
  assert.equal(claudeCancelledMcp.mcpConnected, false);

  const claudeOutOfOrderMcp = agentStats(
    "claude",
    lines(
      claudeInit("failed"),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", status: "success" }] } },
      claudeToolUse("mcp__verifyanything__survey_repo", {}),
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeOutOfOrderMcp.mcpConnected, false);

  // R17 #4: Rejected Claude `rate_limit_event` and explicit `assistant.error: "rate_limit"` set usageLimit, while advisory `allowed_warning` is ignored.
  const claudeRejectedRateLimitEvent = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } },
      { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your weekly limit" }] } },
      { type: "result", is_error: true, result: "You've hit your weekly limit" },
    ),
    "",
  );
  assert.equal(claudeRejectedRateLimitEvent.isError, true);
  assert.ok(claudeRejectedRateLimitEvent.usageLimit);

  const claudeAdvisoryRateLimitEvent = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day" } },
      claudeToolUse("Bash", { command: "ls" }),
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeAdvisoryRateLimitEvent.isError, false);
  assert.equal(claudeAdvisoryRateLimitEvent.usageLimit, null);

  // R17 #5: Structured error code `"ratelimiter"` must NOT falsely trigger usageLimit.
  const claudeCodeRatelimiter = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", code: "ratelimiter", message: "fixture failed" },
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "failed" },
    ),
    "",
  );
  assert.equal(claudeCodeRatelimiter.usageLimit, null);

  // R17 #6: Gemini substantive message followed by "\n" (with no result) retains finalMessage and does not report startupError.
  const geminiFinalMsgWithNewline = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "message", role: "assistant", content: "I completed the checks." },
      { type: "message", role: "assistant", content: "\n" },
    ),
    "",
  );
  assert.equal(geminiFinalMsgWithNewline.finalMessage, "I completed the checks.");
  assert.equal(geminiFinalMsgWithNewline.startupError, null);

  // R18 #1: Explicit assistant errors keep their text blocks in pendingErrors and preserve echo state across paid success results.
  const claudeAssistantAuthEcho = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", status: 401 },
      { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeAssistantAuthEcho.isError, true);
  assert.ok(claudeAssistantAuthEcho.startupError);

  const claudeAssistantRateLimitEcho = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your weekly limit" }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "You've hit your weekly limit" },
    ),
    "",
  );
  assert.equal(claudeAssistantRateLimitEcho.isError, true);
  assert.ok(claudeAssistantRateLimitEcho.usageLimit);

  // R18 #2: Unbilled pre-error work after an earlier paid result is NOT cleared by a costless failed result + empty higher-cost success.
  const claudeUnbilledAcrossCostlessFail = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "step 1" },
      claudeToolUse("Bash", { command: "pwd" }),
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "error_during_execution", is_error: true },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.2, result: "" },
    ),
    "",
  );
  assert.equal(claudeUnbilledAcrossCostlessFail.isError, true);
  assert.match(claudeUnbilledAcrossCostlessFail.usageLimit, /429/);

  // R18 #3 / R19 #4: Paid zero-tool auth failures matching labeled 401/403, `invalid_api_key_error`, `x-api-key`, or expired/revoked tokens set startupError.
  for (const resEvt of [
    { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "API Error: 401 Invalid bearer token" },
    { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, error: "invalid_api_key_error" },
    { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "invalid x-api-key" },
    { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "OAuth token has expired" },
  ]) {
    const s = agentStats("claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, resEvt), "");
    assert.equal(s.isError, true);
    assert.ok(s.startupError, `R18 #3 / R19 #4: expected startupError for ${JSON.stringify(resEvt)}`);
  }

  // R19 #1 / R20 #6: Intervening costless failed result must NOT clear `lastAssistantTextRepeatedError` from an explicit assistant error
  // (no preceding Bash tool call, so ONLY preserving `lastAssistantTextRepeatedError` blocks recovery).
  for (const trailing of [
    { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
    { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
  ]) {
    const s = agentStats(
      "claude",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your weekly limit" }] } },
        { type: "result", subtype: "error_during_execution", is_error: true },
        trailing,
      ),
      "",
    );
    assert.equal(s.isError, true);
    assert.ok(s.usageLimit);
  }

  // R19 #2 / R20 #2 / R20 #6: Thinking-only assistant (WITHOUT usage) AND content-less positive-usage assistant (WITHOUT thinking)
  // each independently count as unbilled pre-error work even when the trailing success result carries non-empty text.
  const claudeThinkingOnlyNoUsage = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "step 1" },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "planning" }] } },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "error_during_execution", is_error: true },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeThinkingOnlyNoUsage.isError, true);
  assert.match(claudeThinkingOnlyNoUsage.usageLimit, /429/);

  const claudeUsageOnlyNoContent = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "assistant", message: { usage: { output_tokens: 20 } } },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeUsageOnlyNoContent.isError, true);
  assert.match(claudeUsageOnlyNoContent.usageLimit, /429/);

  // R20 #2: Explicit-error assistant carrying `redacted_thinking` (no text blocks) counts as unbilled pre-error work.
  const claudeExplicitErrRedactedThinking = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "assistant", error: "rate_limit", message: { content: [{ type: "redacted_thinking", data: "x" }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeExplicitErrRedactedThinking.isError, true);
  assert.ok(claudeExplicitErrRedactedThinking.usageLimit);

  // R20 #1: Failed result carrying `total_cost_usd: 0` or unchanged `total_cost_usd: 0.05` must NOT clear unbilled pre-error work.
  const claudeZeroCostFailedResult = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "planning" }] } },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0 },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeZeroCostFailedResult.isError, true);
  assert.match(claudeZeroCostFailedResult.usageLimit, /429/);

  const claudeUnchangedCostFailedResult = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "step 1" },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "planning" }] } },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.05 },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
    ),
    "",
  );
  assert.equal(claudeUnchangedCostFailedResult.isError, true);
  assert.match(claudeUnchangedCostFailedResult.usageLimit, /429/);

  // R19 #3 / R20 #3: Pending auth failure is NOT cleared by paid/token completions paraphrasing auth errors
  // (including plural credential agreement: "Your credentials have expired" / "Your credentials are invalid") across all three agents.
  for (const phrase of ["Invalid bearer token", "Your credentials have expired", "Your credentials are invalid"]) {
    const sc = agentStats(
      "claude",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 401 },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: phrase },
      ),
      "",
    );
    assert.equal(sc.isError, true, `R20 #3 claude: ${phrase}`);
    assert.ok(sc.startupError, `R20 #3 claude startupError: ${phrase}`);

    const sg = agentStats(
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "error", status: 401 },
        { type: "message", role: "assistant", content: phrase },
        { type: "result", status: "success", stats: { output_tokens: 10 } },
      ),
      "",
    );
    assert.equal(sg.isError, true, `R20 #3 gemini: ${phrase}`);
    assert.ok(sg.startupError, `R20 #3 gemini startupError: ${phrase}`);

    const sx = agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-r20-auth" },
        { type: "error", status: 401 },
        { type: "item.completed", item: { type: "agent_message", text: phrase } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    );
    assert.equal(sx.isError, true, `R20 #3 codex: ${phrase}`);
    assert.ok(sx.startupError, `R20 #3 codex startupError: ${phrase}`);
  }

  // R20 #4: Rejected `rate_limit_event` followed by paid success containing "You've hit your weekly limit ..." stays usageLimit,
  // while non-rate-limit transient errors still recover when summary prose mentions "weekly limit".
  const claudeRejectedRateLimitWeeklyEcho = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "You've hit your weekly limit · resets Dec 9, 3am (UTC)" },
    ),
    "",
  );
  assert.equal(claudeRejectedRateLimitWeeklyEcho.isError, true);
  assert.ok(claudeRejectedRateLimitWeeklyEcho.usageLimit);

  const claudeNonLimitWeeklyProseRecovered = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "stream disconnected" },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "Added tests for weekly limit resets." },
    ),
    "",
  );
  assert.equal(claudeNonLimitWeeklyProseRecovered.isError, false);
  assert.equal(claudeNonLimitWeeklyProseRecovered.usageLimit, null);

  // R21 #1: Unchanged cumulative cost (Claude) or unchanged cumulative output_tokens (Gemini) after a rejected
  // error-echoing success result must NOT clear the pending usageLimit even when the follow-up carries non-empty text.
  for (const followResult of ["", "done"]) {
    const sc = agentStats(
      "claude",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "You've hit your weekly limit" },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: followResult },
      ),
      "",
    );
    assert.equal(sc.isError, true);
    assert.ok(sc.usageLimit);

    const sg = agentStats(
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "error", status: 429 },
        { type: "result", status: "success", result: "HTTP 429 Too Many Requests", stats: { output_tokens: 10 } },
        followResult
          ? { type: "result", status: "success", result: followResult, stats: { output_tokens: 10 } }
          : { type: "result", status: "success", stats: { output_tokens: 10 } },
      ),
      "",
    );
    assert.equal(sg.isError, true);
    assert.match(sg.usageLimit, /429/);
  }

  // R22 #3: Two empty paid success results (zero turns, empty text, advancing cost/tokens) after an unrecovered 429
  // must NOT clear usageLimit for Claude or Gemini.
  const claudeEmptyPaidAfter429 = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", status: 429 },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.2, result: "" },
    ),
    "",
  );
  assert.equal(claudeEmptyPaidAfter429.isError, true);
  assert.match(claudeEmptyPaidAfter429.usageLimit, /429/);

  const geminiEmptyPaidAfter429 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "message", role: "assistant", content: "starting" },
      { type: "error", status: 429 },
      { type: "result", status: "success", stats: { output_tokens: 10 } },
      { type: "result", status: "success", stats: { output_tokens: 20 } },
    ),
    "",
  );
  assert.equal(geminiEmptyPaidAfter429.isError, true);
  assert.match(geminiEmptyPaidAfter429.usageLimit, /429/);

  // R22 #2: Ordinary execution failure mentioning "reached the limit of 3 retries" must NOT trigger usageLimit.
  const claudeRetryLimitFailure = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "Error: test runner reached the limit of 3 retries" },
    ),
    "",
  );
  assert.equal(claudeRetryLimitFailure.isError, true);
  assert.equal(claudeRetryLimitFailure.usageLimit, null);

  // R22 #4: Codex `mcp_tool_call` with explicit `error` payload must NOT prove mcpConnected (while still counting mcpCalls).
  const codexFailedMcpCall = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-mcp-err" },
      {
        type: "item.completed",
        item: {
          type: "mcp_tool_call",
          server: "verifyanything",
          tool: "survey_repo",
          status: "completed",
          error: { message: "failed to connect" },
        },
      },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexFailedMcpCall.mcpCalls, 1);
  assert.equal(codexFailedMcpCall.mcpConnected, false);

  // R23 #3: Codex runs without `turn.completed` usage return null token fields (never 0) so summarize() tracks
  // observed coverage accurately (1/3) instead of diluting 30k down to 10k.
  const codexWithUsage = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-u1" },
      { type: "item.completed", item: { type: "command_execution", command: "npm test" } },
      { type: "turn.completed", usage: { input_tokens: 30_000, cached_input_tokens: 0, output_tokens: 500 } },
    ),
    "",
  );
  const codexNoUsage = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-u2" },
      { type: "item.completed", item: { type: "command_execution", command: "npm test" } },
    ),
    "",
  );
  assert.equal(codexWithUsage.inputTokens, 30_000);
  assert.equal(codexNoUsage.inputTokens, null);
  assert.equal(codexNoUsage.cachedInputTokens, null);
  assert.equal(codexNoUsage.uncachedInputTokens, null);
  assert.equal(codexNoUsage.outputTokens, null);
  const [codexRow] = summarize(
    [codexWithUsage, codexNoUsage, codexNoUsage].map((st, idx) => ({
      agent: "codex",
      arm: "without",
      fixture: "jobrunner",
      n: idx + 1,
      tally: { clean: "ok" },
      regressions: [],
      ...st,
    })),
    {},
  );
  assert.equal(codexRow.inputTokens, 30_000);
  assert.equal(codexRow.inputTokensCount, 1);
  assert.equal(codexRow.uncachedInputTokens, 30_000);
  assert.equal(codexRow.uncachedInputTokensCount, 1);
  assert.equal(codexRow.outputTokens, 500);
  assert.equal(codexRow.outputTokensCount, 1);

  // R23 #4: Codex reasoning -> 429/401 -> `turn.completed` with positive output tokens (and no post-error answer or tool work)
  // must NOT clear usageLimit or startupError.
  const codexReasoning429 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-r429" },
      { type: "item.completed", item: { type: "reasoning", text: "planning" } },
      { type: "error", status: 429 },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexReasoning429.isError, true);
  assert.match(codexReasoning429.usageLimit, /429/);

  const codexReasoning401 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-r401" },
      { type: "item.completed", item: { type: "reasoning", text: "planning" } },
      { type: "error", status: 401 },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexReasoning401.isError, true);
  assert.ok(codexReasoning401.startupError);

  // R23 #5: Gemini stale assistant text before a rejected error-echo result must NOT clear usageLimit on a later empty result.
  const geminiStaleAssistantAfterEcho = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 429 },
      { type: "message", role: "assistant", content: "Working on it" },
      { type: "result", status: "success", result: "HTTP 429", stats: { output_tokens: 10 } },
      { type: "result", status: "success", stats: { output_tokens: 20 } },
    ),
    "",
  );
  assert.equal(geminiStaleAssistantAfterEcho.isError, true);
  assert.match(geminiStaleAssistantAfterEcho.usageLimit, /429/);

  // R23 #6: Ordinary test failures mentioning `quota` (e.g. `quota.test.js`) must NOT trigger usageLimit, while real
  // provider quota failures ("You exceeded your current quota") still do.
  const claudeQuotaTestFailure = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "Error: tests failed in quota.test.js" },
    ),
    "",
  );
  assert.equal(claudeQuotaTestFailure.isError, true);
  assert.equal(claudeQuotaTestFailure.usageLimit, null);

  const claudeProviderQuotaExceeded = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "You exceeded your current quota, please check your plan." },
    ),
    "",
  );
  assert.equal(claudeProviderQuotaExceeded.isError, true);
  assert.match(claudeProviderQuotaExceeded.usageLimit, /quota/i);

  // R24 #2: Free-form error strings in `error` (e.g. "Error: tests failed in quota.test.js") must NOT be treated as
  // structured IDs across Claude, Gemini, or Codex.
  for (const [agent, raw] of [
    ["claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "npm test" }), { type: "error", error: "Error: tests failed in quota.test.js" })],
    ["gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "npm test" } }, { type: "error", error: "Error: tests failed in quota.test.js" })],
    ["codex", lines({ type: "thread.started", thread_id: "t-q" }, { type: "item.completed", item: { type: "command_execution", command: "npm test" } }, { type: "error", error: "Error: tests failed in quota.test.js" })],
  ]) {
    const s = agentStats(agent, raw, "");
    assert.equal(s.usageLimit, null, `R24 #2 (${agent}): free-form quota.test.js error string must not set usageLimit`);
  }

  // R24 #3: Explicit provider quota failures ("reached your daily quota", "exhausted your quota") trigger usageLimit.
  for (const msg of ["You have reached your daily quota for this model.", "You have exhausted your quota."]) {
    const sg = agentStats(
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "npm test" } },
        { type: "error", message: msg },
      ),
      "",
    );
    assert.equal(sg.isError, true);
    assert.match(sg.usageLimit, /quota/i, `R24 #3: expected usageLimit for ${msg}`);
  }

  // R24 #4: Codex must reset recovery evidence at turn boundaries so a 0-token turn's message cannot clear 429 on an empty next turn.
  const codexCrossTurnStaleMsg = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-turn-reset" },
      { type: "error", status: 429 },
      { type: "item.completed", item: { type: "agent_message", text: "Working" } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
      { type: "turn.started" },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexCrossTurnStaleMsg.isError, true);
  assert.match(codexCrossTurnStaleMsg.usageLimit, /429/);

  // R24 #5: Gemini must reset `currentAssistant` and `inAssistantDelta` after a non-recovering result so a trailing
  // whitespace-only delta cannot revive stale assistant text to clear 429 on a later empty result.
  const geminiStaleDeltaRevival = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 429 },
      { type: "message", role: "assistant", content: "Working", delta: true },
      { type: "result", status: "success", result: "HTTP 429", stats: { output_tokens: 10 } },
      { type: "message", role: "assistant", content: "\n", delta: true },
      { type: "result", status: "success", stats: { output_tokens: 20 } },
    ),
    "",
  );
  assert.equal(geminiStaleDeltaRevival.isError, true);
  assert.match(geminiStaleDeltaRevival.usageLimit, /429/);

  // R24 #7: Unobserved cache split on Codex or Gemini returns null for cachedInputTokens and uncachedInputTokens (never fabricated 0).
  const codexNoCacheSplit = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-nocache" },
      { type: "turn.completed", usage: { input_tokens: 30_000, output_tokens: 100 } },
    ),
    "",
  );
  assert.equal(codexNoCacheSplit.inputTokens, 30_000);
  assert.equal(codexNoCacheSplit.cachedInputTokens, null);
  assert.equal(codexNoCacheSplit.uncachedInputTokens, null);
  assert.equal(codexNoCacheSplit.outputTokens, 100);

  const geminiNoCacheSplit = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "result", status: "success", stats: { input_tokens: 30_000, output_tokens: 100 } },
    ),
    "",
  );
  assert.equal(geminiNoCacheSplit.inputTokens, 30_000);
  assert.equal(geminiNoCacheSplit.cachedInputTokens, null);
  assert.equal(geminiNoCacheSplit.uncachedInputTokens, null);
  assert.equal(geminiNoCacheSplit.outputTokens, 100);

  // R25 #3: Claude must reset stale `assistantTextSinceError` after a zero-cost non-recovering result so a later
  // empty paid result cannot clear 429.
  const claudeStaleAssistantAcrossZeroCost = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", status: 429 },
      { type: "assistant", message: { content: [{ type: "text", text: "Working" }] } },
      { type: "result", subtype: "success", total_cost_usd: 0, result: "" },
      { type: "result", subtype: "success", total_cost_usd: 0.1, result: "" },
    ),
    "",
  );
  assert.equal(claudeStaleAssistantAcrossZeroCost.isError, true);
  assert.match(claudeStaleAssistantAcrossZeroCost.usageLimit, /429/);

  // R25 #4 / R26 #5 / R27 #6: Ordinary source/test paths (including nested paths, `file://` URLs, scoped
  // packages `@scope/...`, and TypeScript parenthesized coordinates `file.ts(4,3)`) must NOT trigger usageLimit.
  for (const [field, val] of [
    ["error", "Error: tests failed in rate-limit.test.js"],
    ["error", "Error: tests failed in quota-limit.test.js"],
    ["message", "Tests failed in ./src/rate-limit.test.js"],
    ["message", "Tests failed in test/api/quota-limit.spec.ts:42"],
    ["error", "src/rate-limit.ts:42:5"],
    ["message", "Error in file:///repo/src/rate-limit.js:42:5"],
    ["message", "src/rate-limit.ts(4,3): error TS1005"],
    ["message", "src/rate-limit.ts(4, 3): error TS1005"],
    ["error", "Error: @scope/api/quota-limit.test.ts:42"],
    ["error", "Cannot find module ./rate-limit"],
    ["error", "Cannot find module 'express-rate-limit'"],
    ["error", "Cannot find module 'src/rate-limit'"],
    ["message", "Module not found: Error: Can't resolve 'express-rate-limit' in '/app/src'"],
    ["message", 'Error: Could not resolve "express-rate-limit"'],
    ["message", "No matching version found for express-rate-limit@99.0.0"],
    ["message", "npm error 404 Not Found - GET https://registry.npmjs.org/express-rate-limit - Not found"],
    ["message", "npm error 404 Not Found - GET https://registry.npmjs.org/express-rate-limit - Not found\nnpm error 404 'express-rate-limit@99.0.0' is not in this registry."],
    ["message", "npm error 404  The requested resource 'express-rate-limit@*' could not be found or you do not have permission to access it."],
    ["message", "Assertion failed: expected a separate limit for each customer"],
  ]) {
    for (const [agent, raw] of [
      ["claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "npm test" }), { type: "error", [field]: val })],
      ["gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "npm test" } }, { type: "error", [field]: val })],
      ["codex", lines({ type: "thread.started", thread_id: "t-fn" }, { type: "item.completed", item: { type: "command_execution", command: "npm test" } }, { type: "error", [field]: val })],
      ["codex", lines({ type: "thread.started", thread_id: "t-fn-tf" }, { type: "item.completed", item: { type: "command_execution", command: "npm test" } }, { type: "turn.failed", error: { message: val } })],
    ]) {
      const s = agentStats(agent, raw, "");
      assert.equal(s.usageLimit, null, `R25 #4 / R26 #5 / R27 #6 / R28 #7 / R30 S8 (${agent}, ${field}=${val}): prose/path must not set usageLimit`);
    }
  }
  // Positive controls: genuine provider rate-limit errors citing a file URL, slash prose, or bare resolve phrase still trigger usageLimit.
  const claudeRealLimitWithFileUrl = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", message: "Rate limit exceeded while loading file:///repo/src/client.js:12:3" },
    ),
    "",
  );
  assert.match(claudeRealLimitWithFileUrl.usageLimit, /Rate limit exceeded/i);
  const claudeSlashProseLimit = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", message: "API error: usage/rate limit exceeded" },
    ),
    "",
  );
  assert.match(claudeSlashProseLimit.usageLimit, /rate limit exceeded/i);
  const codexRealResolveLimit = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-real-rl" },
      { type: "item.completed", item: { type: "command_execution", command: "npm test" } },
      { type: "turn.failed", error: { message: "Error: Could not resolve request: rate limit exceeded" } },
    ),
    "",
  );
  assert.match(codexRealResolveLimit.usageLimit, /rate limit exceeded/i);
  const codexRealNpm429 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-real-npm-429" },
      { type: "item.completed", item: { type: "command_execution", command: "npm test" } },
      { type: "turn.failed", error: { message: "npm error 429 Too Many Requests - GET https://registry.npmjs.org/express-rate-limit" } },
    ),
    "",
  );
  assert.match(codexRealNpm429.usageLimit, /429 Too Many Requests/i);
  const codexRealNpm429Multiline = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-real-npm-429-ml" },
      { type: "item.completed", item: { type: "command_execution", command: "npm test" } },
      {
        type: "turn.failed",
        error: {
          message:
            "npm error 429 Too Many Requests - GET https://registry.npmjs.org/express-rate-limit\nnpm error 429 'express-rate-limit@99.0.0' is not in this registry.",
        },
      },
    ),
    "",
  );
  assert.match(codexRealNpm429Multiline.usageLimit, /429 Too Many Requests/i);
  const codexRealNpmResource429 = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-real-npm-res-429" },
      { type: "item.completed", item: { type: "command_execution", command: "npm test" } },
      {
        type: "turn.failed",
        error: {
          message:
            "npm error 429  The requested resource 'express-rate-limit@*' could not be found (HTTP 429 Too Many Requests)",
        },
      },
    ),
    "",
  );
  assert.match(codexRealNpmResource429.usageLimit, /429 Too Many Requests/i);

  // R28 #10 / R29 #12 / R30 S11: Gemini stderr MCP matching requires complete quoted or bare server name equality so
  // `'verifyanything-local'`, `'verifyanything staging'`, `'verifyanything:local'`, and `[verifyanything] ... verifyanything.local`
  // never match `verifyanything`.
  for (const stderrLine of [
    "Successfully connected to 'verifyanything-local'\n",
    "MCP server 'verifyanything staging' status: connected\n",
    "MCP server 'verifyanything:local' status: connected\n",
    "[verifyanything] Successfully connected to verifyanything.local\n",
  ]) {
    const g = agentStats(
      "gemini",
      lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: "success", stats: { output_tokens: 10, tool_calls: 0 } }),
      stderrLine,
    );
    assert.equal(g.mcpConnected, false, `R28 #10 / R29 #12 / R30 S11: must reject partial server match: ${stderrLine.trim()}`);
  }
  const geminiExactBarePunct = agentStats(
    "gemini",
    lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: "success", stats: { output_tokens: 10, tool_calls: 0 } }),
    "[verifyanything] Successfully connected to verifyanything.\n",
  );
  assert.equal(geminiExactBarePunct.mcpConnected, true);
  const geminiExactServer = agentStats(
    "gemini",
    lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: "success", stats: { output_tokens: 10, tool_calls: 0 } }),
    "Successfully connected to 'verifyanything'\n",
  );
  assert.equal(geminiExactServer.mcpConnected, true);
  const geminiExactStatus = agentStats(
    "gemini",
    lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: "success", stats: { output_tokens: 10, tool_calls: 0 } }),
    "MCP server 'verifyanything' status: connected\n",
  );
  assert.equal(geminiExactStatus.mcpConnected, true);

  // R27 #8 / R28 #11 / R29 #14: Skill detection normalizes `..` traversal, evaluates string literal and tracked
  // variable concatenations, and requires exact `verify-anything` path-component & filename boundaries.
  for (const cmd of [
    "cat ~/.codex/skills/verify-anything/SKILL.md.bak",
    "cat ~/.codex/skills/do-not-verify-anything/SKILL.md",
    "cat ~/.codex/skills/verify-anything/references/e2e.md.bak",
    "cat verify-anything/references/../../other/README.md",
    "python3 -c 'print(open(\"/tmp/do-not-verify-anything/SKILL.md\").read())'",
    "python3 -c 'print(open(\"/tmp/verify-anything/SKILL.md.bak\").read())'",
    "python3 -c 'print(open(\"verify-anything/SKILL.md\" + \".bak\").read())'",
    "python3 -c 'print(open(\"verify-anything/SKILL.md\" \".bak\").read())'",
    "python3 -c 'print(open(\"verify-anything/references/../../other/README.md\").read())'",
    "python3 -c 'p=\"verify-anything/SKILL.md\";print(open(p+\".bak\").read())'",
    "python3 -c 'p=\"verify-anything/SKILL.md\";print(open((p)+\".bak\").read())'",
    "python3 -c 'open(file=(\"verify-anything/SKILL.md\")+\".bak\").read()'",
    "python3 -c 'p=\"verify-anything/SKILL.md\"; p+=\".bak\"; open(p).read()'",
    "python3 -c 'from pathlib import Path; (Path(\"verify-anything\")/\"SKILL.md.bak\").read_text()'",
    "python3 -c 'from pathlib import Path; print((Path.home()/\".codex\"/\"skills\"/\"verify-anything\"/\"SKILL.md.bak\").read_text())'",
    "python3 - <<'PY'\nfrom pathlib import Path\nprint((Path.home()/'.codex'/'skills'/'verify-anything'/'SKILL.md.bak').read_text())\nPY",
    "python3 app.py <<'PY'\nopen('verify-anything/SKILL.md').read()\nPY",
    "python3 -m json.tool <<'PY'\n{\"x\": \"open(\\\"verify-anything/SKILL.md\\\")\"}\nPY",
  ]) {
    assert.equal(inspectShellCommand(cmd).skillRead, false, `R27 #8 / R28 #11 / R29 #14 / R30 S12 / R31 #7 / R32 S6 / R33 S6: must reject: ${cmd}`);
  }
  assert.equal(inspectShellCommand("cat ~/.codex/skills/verify-anything/SKILL.md").skillRead, true);
  assert.equal(inspectShellCommand("cat ~/.claude/skills/verify-anything/references/e2e.md").skillRead, true);
  assert.equal(inspectShellCommand("cat verify-anything/references/../SKILL.md").skillRead, true);
  assert.equal(inspectShellCommand("python3 -c 'print(open(\"verify-anything/\" + \"SKILL.md\").read())'").skillRead, true);
  assert.equal(inspectShellCommand("python3 -c 'p=\"verify-anything/\";print(open(p+\"SKILL.md\").read())'").skillRead, true);
  assert.equal(inspectShellCommand("python3 -c 'p=\"verify-anything/\";print(open((p)+\"SKILL.md\").read())'").skillRead, true);
  assert.equal(inspectShellCommand("python3 -c 'open(file=(\"verify-anything/\")+\"SKILL.md\").read()'").skillRead, true);
  assert.equal(inspectShellCommand("python3 -c 'p=\"verify-anything/\"; p+=\"SKILL.md\"; open(p).read()'").skillRead, true);
  assert.equal(inspectShellCommand("python3 -c 'from pathlib import Path; (Path(\"verify-anything\")/\"SKILL.md\").read_text()'").skillRead, true);
  const pathHomeSkillCmd =
    "python3 -c 'from pathlib import Path; print((Path.home()/\".codex\"/\"skills\"/\"verify-anything\"/\"SKILL.md\").read_text())'";
  assert.equal(inspectShellCommand(pathHomeSkillCmd).skillRead, true);
  const pathHomeHeredocCmd = [
    "python3 - <<'PY'",
    "from pathlib import Path",
    'print((Path.home()/".codex"/"skills"/"verify-anything"/"SKILL.md").read_text())',
    "PY",
  ].join("\n");
  assert.equal(inspectShellCommand(pathHomeHeredocCmd).skillRead, true);
  // R34 #4: Node stdin `-` keeps `-` at `process.argv[1]`, so `process.argv[2]` is the first user arg after `-`.
  const nodeStdinSkillCmd = [
    "node - verify-anything/SKILL.md plain.txt <<'JS'",
    'console.log(require("fs").readFileSync(process.argv[2], "utf8"))',
    "JS",
  ].join("\n");
  const nodeStdinPlainCmd = [
    "node - plain.txt verify-anything/SKILL.md <<'JS'",
    'console.log(require("fs").readFileSync(process.argv[2], "utf8"))',
    "JS",
  ].join("\n");
  assert.equal(inspectShellCommand(nodeStdinSkillCmd).skillRead, true);
  assert.equal(inspectShellCommand(nodeStdinPlainCmd).skillRead, false);
  for (const cmd of [pathHomeSkillCmd, pathHomeHeredocCmd, nodeStdinSkillCmd]) {
    assert.equal(
      agentStats(
        "codex",
        lines(
          { type: "thread.started", thread_id: "t-path-home-skill" },
          { type: "item.completed", item: { type: "command_execution", command: cmd, exit_code: 0, status: "completed" } },
          { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
        ),
        "",
      ).skillLoaded,
      true,
    );
  }
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-node-stdin-plain" },
        { type: "item.completed", item: { type: "command_execution", command: nodeStdinPlainCmd, exit_code: 0, status: "completed" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).skillLoaded,
    false,
  );

  // R35 S3: Shell variable assignments to the managed launcher (`VA="$HOME/.local/share/verifyanything/bin/va"`)
  // must resolve subsequent command-position `"$VA"` invocations in both `inspectShellCommand` and `agentStats`.
  const varVaCmd = 'VA="$HOME/.local/share/verifyanything/bin/va"\n"$VA" --version && "$VA" --version';
  assert.equal(inspectShellCommand(varVaCmd).vaCliCalls, 2);
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-var-va" },
        { type: "item.completed", item: { type: "command_execution", command: varVaCmd, exit_code: 0, status: "completed" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).vaCliCalls,
    2,
  );
  assert.equal(inspectShellCommand('export VA="$HOME/.local/share/verifyanything/bin/va"; bash -c \'"$VA" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA="$HOME/.local/share/verifyanything/bin/va"; bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA="$HOME/.local/share/verifyanything/bin/va"; unset VA; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA="$HOME/.local/share/verifyanything/bin/va"; VA=echo; "$VA" survey').vaCliCalls, 0);
  // R36 S3: Recognize executable lookup command substitutions (`$(command -v va)`, `$(which va)`, `$(type -P va)`).
  assert.equal(inspectShellCommand('VA=$(command -v va); "$VA" --version').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA="$(which va)"; "$VA" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=$(type -P va); "$VA" --version').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=$(command -v echo); "$VA" va survey').vaCliCalls, 0);
  // R36 S3a: Match Bash variable scope & expansion order (non-local function assignments persist, local stays scoped,
  // command words expand before temporary prefix env assignments, double-quoted child-shell args expand while single-quoted do not).
  assert.equal(inspectShellCommand('f() { VA=va; }; f; "$VA" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { local VA=va; }; f; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=echo; VA=va "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; bash -c "$VA survey"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; bash -c \'"$VA" survey\'').vaCliCalls, 0);
  // R37 S3a: Never run a second expansion pass on literal/escaped assignment values, and evaluate leading assignment
  // lists left-to-right (while keeping builtin `export`/`local` args expanded against pre-command variables).
  assert.equal(inspectShellCommand('VA=va; TOOL=\'$VA\'; "$TOOL" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; TOOL=\\$VA; "$TOOL" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=echo; VA=va TOOL=$VA; "$TOOL" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va TOOL=$VA; "$TOOL" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=echo; VA=va TOOL=$VA bash -c \'"$TOOL" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=v; VA+=a bash -c \'"$VA" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=echo; export VA=va TOOL=$VA; "$TOOL" survey').vaCliCalls, 0);
  // R37 S4: Uninitialized `local VAR` shadows and clears the outer variable inside the function frame, and temporary
  // function-prefix assignments (`VA=va f`) are exported to child shells invoked inside `f` (restored on return).
  assert.equal(inspectShellCommand('VA=va; f() { local VA; "$VA" survey; }; f').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; f() { local VA; "$VA" survey; }; f; "$VA" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { local VA=va; local VA; "$VA" survey; }; f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { bash -c \'"$VA" survey\'; }; VA=va f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { bash -c \'"$VA" survey\'; }; VA=va f; bash -c \'"$VA" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { local VA; "$VA" survey; }; VA=va f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; f() { local VA+=x; "$VA" survey; }; f').vaCliCalls, 0);
  // R37 S5: Reuse variable-expanded args/redirects when detecting reads of installed SKILL.md files.
  assert.equal(inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; cat "$SKILL"').skillRead, true);
  assert.equal(inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; cat < "$SKILL"').skillRead, true);
  assert.equal(inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; cat \'$SKILL\'').skillRead, false);
  assert.equal(inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; echo "$SKILL"').skillRead, false);
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-r37-s5" },
        {
          type: "item.completed",
          item: {
            type: "command_execution",
            command: '/bin/bash -lc \'SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; cat "$SKILL"\'',
            exit_code: 0,
            status: "completed",
          },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).skillLoaded,
    true,
  );
  // R38 S3a: Command substitutions in leading assignments resolve against the evolving assignment map (while
  // command-word command substitutions still resolve against pre-command variables).
  assert.equal(inspectShellCommand('VA=echo; VA=va TOOL=$(command -v "$VA"); "$TOOL" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; VA=echo TOOL=$(command -v "$VA"); "$TOOL" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=echo; VA=va TOOL="$(command -v "$VA")"; "$TOOL" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=echo; VA=va $(command -v "$VA") survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=echo; VA=va TOOL=$("$VA" survey)').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; VA=echo TOOL=$("$VA" survey)').vaCliCalls, 0);
  // R38 S4: Local declarations preserve inherited export attributes and recognize `local -x` / `local +x` / `export -n`.
  assert.equal(inspectShellCommand('export VA=echo; f() { local VA=va; bash -c \'"$VA" survey\'; }; f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=echo; f() { local VA=va; bash -c \'"$VA" survey\'; }; f; bash -c \'"$VA" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { local -x VA=va; bash -c \'"$VA" survey\'; }; f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() { local -x VA=va; bash -c \'"$VA" survey\'; }; f; bash -c \'"$VA" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=echo; f() { local VA; VA=va; bash -c \'"$VA" survey\'; }; f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=va; export -n VA; bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export VA=echo; f() { local +x VA=va; bash -c \'"$VA" survey\'; }; f').vaCliCalls, 0);
  // R38 S5: Unquoted heredoc expansion must be single-pass and escape-aware (`\$VAR` stays literal `$VAR`, and
  // variables holding literal `'$SKILL'` are never re-expanded).
  assert.equal(
    inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; python3 - <<EOF\ntry: open(\'\\$SKILL\').read()\nexcept OSError: pass\nEOF').skillRead,
    false,
  );
  assert.equal(
    inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; LITERAL=\'$SKILL\'; python3 - <<EOF\ntry: open(\'$LITERAL\').read()\nexcept OSError: pass\nEOF').skillRead,
    false,
  );
  assert.equal(
    inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; python3 - <<EOF\nprint(open(\'$SKILL\').read())\nEOF').skillRead,
    true,
  );
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-r38-s5" },
        {
          type: "item.completed",
          item: {
            type: "command_execution",
            command: '/bin/bash -lc \'SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; python3 - <<EOF\ntry: open("\\$SKILL").read()\nexcept OSError: pass\nEOF\'',
            exit_code: 0,
            status: "completed",
          },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).skillLoaded,
    false,
  );
  assert.equal(inspectShellCommand('VA=va; TOOL=\'$VA\'; bash <<EOF\n"$TOOL" survey\nEOF').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; bash <<EOF\n"\\$VA" survey\nEOF').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; bash <<EOF\n"$VA" survey\nEOF').vaCliCalls, 1);
  // R39 S3a: Lookup/wrapper commands (`VA=va command -v echo`, `VA=va env`) must NOT leak prefix assignments into
  // subsequent commands, while `time VA=va` (shell keyword + pure assignment) still persists.
  assert.equal(inspectShellCommand('VA=echo; VA=va command -v echo; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; VA=echo command -v echo; "$VA" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=echo; VA=va env; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=echo; time VA=va; "$VA" survey').vaCliCalls, 1);
  // R39 S4: Subshells and command substitutions inherit a cloned `unsetLocals` map so `local VA` preserves outer
  // exported env values in child shells without leaking subshell mutations back to the parent frame.
  assert.equal(inspectShellCommand('export VA=va; f() { local VA; (bash -c \'"$VA" survey\'); }; f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=va; f() { local VA; X=$(bash -c \'"$VA" survey\'); }; f').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=va; f() { local VA; (VA=echo; bash -c \'"$VA" survey\'); bash -c \'"$VA" survey\'; }; f').vaCliCalls, 1);
  // R39 S5: Unquoted heredocs strip unescaped `\<newline>` continuations BEFORE parameter expansion so `$SKI\<nl>LL`
  // resolves `$SKILL`, while escaped `\$SKI\<nl>LL` stays literal `$SKILL`.
  assert.equal(
    inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; python3 - <<EOF\nopen(\'$SKI\\\nLL\').read()\nEOF').skillRead,
    true,
  );
  assert.equal(
    inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; python3 - <<EOF\nopen(\'${SKI\\\nLL}\').read()\nEOF').skillRead,
    true,
  );
  assert.equal(
    inspectShellCommand('SKILL="$HOME/.codex/skills/verify-anything/SKILL.md"; python3 - <<EOF\ntry: open(\'\\$SKI\\\nLL\').read()\nexcept OSError: pass\nEOF').skillRead,
    false,
  );
  // R40 S3b: `env` assignments and unsets (`-u`/`--unset`/`-i`/`-`/`-- NAME=VAL`) apply to child shells without
  // mutating the caller's shell variables.
  assert.equal(inspectShellCommand('env VA=va bash -c \'"$VA" survey\'').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=va; env VA=echo bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export VA=va; env VA=echo bash -c \'"$VA" survey\'; "$VA" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('export VA=va; env -u VA bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export VA=va; env --unset=VA bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export VA=va; env -uVA bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export VA=va; env -i bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export VA=va; env -- VA=echo bash -c \'"$VA" survey\'').vaCliCalls, 0);
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-r40-s3b-1" },
        {
          type: "item.completed",
          item: { type: "command_execution", command: String.raw`/bin/bash -lc 'env VA=va bash -c '\''"$VA" survey'\'''`, exit_code: 0, status: "completed" },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).vaCliCalls,
    1,
  );
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-r40-s3b-2" },
        {
          type: "item.completed",
          item: { type: "command_execution", command: String.raw`/bin/bash -lc 'export VA=va; env VA=echo bash -c '\''"$VA" survey'\'''`, exit_code: 0, status: "completed" },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).vaCliCalls,
    0,
  );
  // R40 S5a: Unquoted heredocs join unescaped `\<newline>` continuations before delimiter detection and command
  // substitution extraction, while quoted heredocs preserve continuations literally.
  assert.equal(inspectShellCommand('cat <<EOF\n$\\\n(va survey)\nEOF').vaCliCalls, 1);
  assert.equal(inspectShellCommand('cat <<EOF\nEO\\\nF\nva survey\nEOF').vaCliCalls, 1);
  assert.equal(inspectShellCommand('cat <<EOF\nhello\\\nEOF\n$(va survey)\nEOF').vaCliCalls, 1);
  assert.equal(inspectShellCommand('cat <<EOF\nhello\\\\\nEOF\nva survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand("cat <<'EOF'\n$\\\n(va survey)\nEOF").vaCliCalls, 0);
  // R41 S3b: Unset parent variables expand to `""` in double-quoted args and unquoted heredocs rather than
  // surviving as literal `$VAR` for a second expansion in child shells, while single-quoted and escaped child
  // references still expand against the child environment.
  assert.equal(inspectShellCommand('unset VA; env VA=va bash -c "$VA survey || true"').vaCliCalls, 0);
  assert.equal(inspectShellCommand('env VA=va bash -c "$VA survey || true"').vaCliCalls, 0);
  assert.equal(inspectShellCommand('env VA=va bash -c "\\$VA survey"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('unset VA; env VA=va bash <<EOF\n$VA survey\nEOF').vaCliCalls, 0);
  assert.equal(inspectShellCommand('unset VA; env VA=va bash <<EOF\n\\$VA survey\nEOF').vaCliCalls, 1);
  assert.equal(inspectShellCommand("unset VA; env VA=va bash <<'EOF'\n$VA survey\nEOF").vaCliCalls, 1);
  assert.equal(inspectShellCommand('unset VA; $VA va survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('unset VA; "$VA" va survey').vaCliCalls, 0);
  assert.equal(
    agentStats(
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-r41-s3b" },
        {
          type: "item.completed",
          item: { type: "command_execution", command: `/bin/bash -lc 'unset VA; env VA=va bash -c "$VA survey || true"'`, exit_code: 0, status: "completed" },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
      "",
    ).vaCliCalls,
    0,
  );
  // R42 S3b: Explicit removal of ambient environment variables (`env -u HOME`, `env -i`, `unset HOME`,
  // `export -n HOME`) and opaque ambient expansion prevent bogus second expansion of `$HOME` in child shells,
  // while single-quoted child references, ambient exports, and skill-path lookups still work accurately.
  assert.equal(inspectShellCommand(`env -u HOME bash -c 'env HOME=va bash -c "$HOME survey || true"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`env -i bash -c 'env HOME=va bash -c "$HOME survey || true"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`unset HOME; bash -c 'env HOME=va bash -c "$HOME survey || true"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export -n HOME; bash -c 'env HOME=va bash -c "$HOME survey || true"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash -c 'env HOME=va bash -c "$HOME survey || true"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash -c 'env HOME=va bash <<EOF\n$HOME survey\nEOF'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(String.raw`env -u HOME bash -c 'env HOME=va bash -c '\''"$HOME" survey'\'''`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`HOME=va; bash -c '"$HOME" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export -n HOME; HOME=va; bash -c '"$HOME" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(String.raw`env -u HOME bash -c 'HOME=va; bash -c '\''"$HOME" survey'\'''`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(String.raw`env -u HOME bash -c 'HOME=va; export HOME; bash -c '\''"$HOME" survey'\'''`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`bash -c 'cat "$HOME/.claude/skills/verify-anything/SKILL.md"'`).skillRead, true);
  // R43 #7: Pipeline stages (`|`, `|&`, `{ ...; } | ...`) and background commands (`&`) run in subshells so
  // variable/unset/function mutations do not leak into the parent shell, and temporary append assignments
  // (`HOME+=va cmd`) expand against the caller's ambient value even after `export -n HOME`.
  assert.equal(inspectShellCommand(`export HOME=va; unset HOME | cat; bash -c '"$HOME" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export HOME=va; cat | unset HOME; bash -c '"$HOME" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export HOME=va; unset HOME |& cat; bash -c '"$HOME" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export HOME=va; { unset HOME; } | cat; bash -c '"$HOME" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export HOME=va; unset HOME & bash -c '"$HOME" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`VA=va | cat; "$VA" survey`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`f() { va survey; } | cat; f`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`echo hi | va survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export HOME=va; { unset HOME; }; bash -c '"$HOME" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export -n HOME; HOME+=va bash -c '"$HOME" survey || true'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export VA=foo; f() { local VA; VA+=va bash -c '"$VA" survey'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export VA=foo; VA=v VA+=a bash -c '"$VA" survey'`).vaCliCalls, 1);
  // R44 #11: Pipeline continuation across newlines, redirected brace groups, and backgrounded compound lists
  // (`&&`/`||`/`|` before `&`) must keep all mutations scoped to their subshell.
  assert.equal(inspectShellCommand(`VA=va; true |\n  unset VA; "$VA" run`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`VA=va; true |\n\n  unset VA; "$VA" run`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`VA=va; { unset VA; } 2>&1 | cat; "$VA" run`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`VA=va; { unset VA; } >/dev/null 2>&1 & wait; "$VA" run`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`VA=va; unset VA && true & wait; "$VA" run`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`VA=va; unset VA && "$VA" run & wait; "$VA" run`).vaCliCalls, 1);
  for (const [agent, raw] of [
    ["claude", lines(claudeInit(null), claudeToolUse("Skill", { skill: "do-not-verify-anything" }), claudeResult())],
    ["claude", lines(claudeInit(null), claudeToolUse("Read", { file_path: "/tmp/do-not-verify-anything/SKILL.md" }), claudeResult())],
    ["claude", lines(claudeInit(null), claudeToolUse("Read", { file_path: "/tmp/verify-anything/SKILL.md.bak" }), claudeResult())],
    [
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "s1", tool_name: "activate_skill", parameters: { name: "do-not-verify-anything" } },
        { type: "tool_result", tool_id: "s1", status: "success" },
        { type: "result", status: "success", stats: { output_tokens: 10, tool_calls: 1 } },
      ),
    ],
    [
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-sk" },
        { type: "item.completed", item: { type: "skill_invocation", name: "verify-anything-backup", status: "completed" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
    ],
  ]) {
    assert.equal(agentStats(agent, raw, "").skillLoaded, false, `R27 #8 (${agent}): unrelated skill name/path must not set skillLoaded`);
  }
  assert.equal(agentStats("claude", lines(claudeInit(null), claudeToolUse("Skill", { skill: "/verify-anything" }), claudeResult()), "").skillLoaded, true);
  assert.equal(agentStats("claude", lines(claudeInit(null), claudeToolUse("Skill", { skill: "va:verify-anything" }), claudeResult()), "").skillLoaded, true);

  // R25 #5: Failed skill reads (Codex exit_code 1 / status failed, Claude failed Read tool_result, Gemini failed
  // activate_skill tool_result) must NOT report `skillLoaded: true`.
  const codexFailedSkillRead = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-skill-fail" },
      { type: "item.completed", item: { type: "command_execution", command: "cat /tmp/verify-anything/SKILL.md", exit_code: 1, status: "failed" } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ),
    "",
  );
  assert.equal(codexFailedSkillRead.skillLoaded, false);

  const claudeFailedSkillRead = agentStats(
    "claude",
    lines(
      claudeInit(null),
      claudeToolUse("Read", { file_path: "/tmp/h/.claude/skills/verify-anything/SKILL.md" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "Read", is_error: true, content: "ENOENT" }] } },
      claudeResult({ num_turns: 2 }),
    ),
    "",
  );
  assert.equal(claudeFailedSkillRead.skillLoaded, false);

  const geminiFailedSkillRead = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "s1", tool_name: "activate_skill", parameters: { name: "verify-anything" } },
      { type: "tool_result", tool_id: "s1", status: "error", error: "skill not found" },
      { type: "result", status: "success", stats: { output_tokens: 10, tool_calls: 1 } },
    ),
    "",
  );
  assert.equal(geminiFailedSkillRead.skillLoaded, false);

  // R25 #7 / R26 #7: Non-numeric `total_cost_usd` string and malformed string `usage` fields in Claude events
  // must parse as null (not 0) and must NOT set `tokensEstimatedFromStream: true` or count as positive usage.
  const claudeStringCost = agentStats(
    "claude",
    lines(
      claudeInit(null),
      { type: "assistant", message: { content: [{ type: "text", text: "hi" }], usage: { input_tokens: "120", output_tokens: "4" } } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: "0.37", result: "done" },
    ),
    "",
  );
  assert.equal(claudeStringCost.costUsd, null);
  assert.equal(claudeStringCost.tokens, null);
  assert.equal(claudeStringCost.inputTokens, null);
  assert.equal(claudeStringCost.cachedInputTokens, null);
  assert.equal(claudeStringCost.uncachedInputTokens, null);
  assert.equal(claudeStringCost.outputTokens, null);
  assert.equal(claudeStringCost.tokensEstimatedFromStream, false);

  const claudeStringUsageContentless = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "assistant", message: { usage: { input_tokens: "120", output_tokens: "4" } } },
      { type: "error", message: "stream disconnected" },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "All checks passed." },
    ),
    "",
  );
  assert.equal(claudeStringUsageContentless.isError, false, "malformed string usage must not fabricate unbilled pre-error work");
  assert.equal(claudeStringUsageContentless.inputTokens, null);
  assert.equal(claudeStringUsageContentless.outputTokens, null);

  // R27 #5: Partially malformed Claude usage (stream and final modelUsage) and Codex multi-turn usage must
  // keep incomplete derived totals null rather than fabricating 0s for malformed components.
  const claudePartialBadStream = agentStats(
    "claude",
    lines(
      claudeInit(null),
      { type: "assistant", message: { id: "m-bad-in", model: "claude-sonnet-5-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: "42", cache_read_input_tokens: 7, output_tokens: 5 } } },
    ),
    "",
  );
  assert.equal(claudePartialBadStream.inputTokens, null);
  assert.equal(claudePartialBadStream.uncachedInputTokens, null);
  assert.equal(claudePartialBadStream.cachedInputTokens, 7);
  assert.equal(claudePartialBadStream.outputTokens, 5);

  const claudePartialBadModelUsage = agentStats(
    "claude",
    lines(
      claudeInit(null),
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0.1,
        result: "done",
        modelUsage: { "claude-sonnet-5-5": { inputTokens: 100, cacheReadInputTokens: "7", outputTokens: 5 } },
      },
    ),
    "",
  );
  assert.equal(claudePartialBadModelUsage.inputTokens, null);
  assert.equal(claudePartialBadModelUsage.cachedInputTokens, null);
  assert.equal(claudePartialBadModelUsage.uncachedInputTokens, 100);
  assert.equal(claudePartialBadModelUsage.outputTokens, 5);

  const codexPartialBadTurn = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-bad-turn" },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } },
      { type: "turn.completed", usage: { input_tokens: "42", cached_input_tokens: 10, output_tokens: 5 } },
    ),
    "",
  );
  assert.equal(codexPartialBadTurn.inputTokens, null);
  assert.equal(codexPartialBadTurn.cachedInputTokens, null);
  assert.equal(codexPartialBadTurn.uncachedInputTokens, null);
  assert.equal(codexPartialBadTurn.outputTokens, 15);

  // R28 #8: Null or missing token components in a multi-turn Codex run or multi-message Claude stream must
  // return null for incomplete derived totals rather than producing impossible sums (e.g. cached > input).
  const codexNullInputTurn = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-null-turn" },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 5 } },
      { type: "turn.completed", usage: { input_tokens: null, cached_input_tokens: 80, output_tokens: 2 } },
    ),
    "",
  );
  assert.equal(codexNullInputTurn.inputTokens, null);
  assert.equal(codexNullInputTurn.cachedInputTokens, null);
  assert.equal(codexNullInputTurn.uncachedInputTokens, null);
  assert.equal(codexNullInputTurn.outputTokens, 7);

  const claudeNullInputSecondMsg = agentStats(
    "claude",
    lines(
      claudeInit(null),
      { type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "a" }], usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 5 } } },
      { type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "b" }], usage: { input_tokens: null, cache_read_input_tokens: 80, output_tokens: 2 } } },
    ),
    "",
  );
  assert.equal(claudeNullInputSecondMsg.inputTokens, null);
  assert.equal(claudeNullInputSecondMsg.uncachedInputTokens, null);
  assert.equal(claudeNullInputSecondMsg.outputTokens, 7);

  // R29 #9: Missing/null usage on subsequent Codex turns (`usage: null`), Claude stream messages (`usage: {}`),
  // or cumulative `modelUsage` missing `outputTokens` followed by trailing stream usage must return null.
  const codexNullUsageTurn = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-null-usage" },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 5 } },
      { type: "turn.completed", usage: null },
    ),
    "",
  );
  assert.equal(codexNullUsageTurn.inputTokens, null);
  assert.equal(codexNullUsageTurn.cachedInputTokens, null);
  assert.equal(codexNullUsageTurn.uncachedInputTokens, null);
  assert.equal(codexNullUsageTurn.outputTokens, null);

  const claudeEmptyUsageSecondMsg = agentStats(
    "claude",
    lines(
      claudeInit(null),
      { type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "a" }], usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 5 } } },
      { type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "b" }], usage: {} } },
    ),
    "",
  );
  assert.equal(claudeEmptyUsageSecondMsg.inputTokens, null);
  assert.equal(claudeEmptyUsageSecondMsg.cachedInputTokens, null);
  assert.equal(claudeEmptyUsageSecondMsg.uncachedInputTokens, null);
  assert.equal(claudeEmptyUsageSecondMsg.outputTokens, null);

  const claudeMissingResultOutThenWake = agentStats(
    "claude",
    lines(
      claudeInit(null),
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0.1,
        result: "done",
        modelUsage: { "claude-sonnet-5-5": { inputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
      },
      { type: "assistant", message: { id: "m-wake", model: "claude-sonnet-5-5", content: [{ type: "text", text: "wake" }], usage: { input_tokens: 20, output_tokens: 6 } } },
    ),
    "",
  );
  assert.equal(claudeMissingResultOutThenWake.outputTokens, null, "missing result outputTokens + trailing wake output_tokens must not report 6 as full total");
  assert.equal(claudeMissingResultOutThenWake.inputTokens, 120);

  // R29 #10 / R30 S7: Gemini impossible (`cached: 200 > input_tokens: 100`) or under-counted
  // (`input: 20 + cached: 30 !== input_tokens: 100`) cache splits must return null for affected totals.
  for (const badStats of [
    { input_tokens: 100, cached: 200, output_tokens: 12, tool_calls: 0 },
    { input_tokens: 100, input: 20, cached: 30, output_tokens: 6, tool_calls: 0 },
  ]) {
    const geminiBadSplit = agentStats(
      "gemini",
      lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: "success", stats: badStats }),
      "",
    );
    assert.equal(geminiBadSplit.inputTokens, null);
    assert.equal(geminiBadSplit.cachedInputTokens, null);
    assert.equal(geminiBadSplit.uncachedInputTokens, null);
    assert.equal(geminiBadSplit.outputTokens, badStats.output_tokens);
  }

  // R30 S6: Malformed usage containers (`usage: []`, `modelUsage` with a null model) and negative token counts
  // across Codex and Claude must invalidate affected totals rather than reporting partial or negative sums.
  const codexArrayUsageTurn = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-arr-usage" },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 5 } },
      { type: "turn.completed", usage: [] },
    ),
    "",
  );
  assert.equal(codexArrayUsageTurn.inputTokens, null);
  assert.equal(codexArrayUsageTurn.cachedInputTokens, null);
  assert.equal(codexArrayUsageTurn.uncachedInputTokens, null);
  assert.equal(codexArrayUsageTurn.outputTokens, null);

  const codexNegativeUsage = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-neg-usage" },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: -10, output_tokens: -2 } },
    ),
    "",
  );
  assert.equal(codexNegativeUsage.inputTokens, null);
  assert.equal(codexNegativeUsage.cachedInputTokens, null);
  assert.equal(codexNegativeUsage.uncachedInputTokens, null);
  assert.equal(codexNegativeUsage.outputTokens, null);

  const claudeNullModelPlusWake = agentStats(
    "claude",
    lines(
      claudeInit(null),
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0.1,
        result: "done",
        modelUsage: {
          "claude-sonnet-5-5": { inputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 },
          "claude-haiku-4-5": null,
        },
      },
      { type: "assistant", message: { id: "m-wake-null", model: "claude-sonnet-5-5", content: [{ type: "text", text: "wake" }], usage: { input_tokens: 20, output_tokens: 6 } } },
    ),
    "",
  );
  assert.equal(claudeNullModelPlusWake.inputTokens, null);
  assert.equal(claudeNullModelPlusWake.cachedInputTokens, null);
  assert.equal(claudeNullModelPlusWake.uncachedInputTokens, null);
  assert.equal(claudeNullModelPlusWake.outputTokens, null);

  const claudeNegativeModelUsage = agentStats(
    "claude",
    lines(
      claudeInit(null),
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0.1,
        result: "done",
        modelUsage: {
          "claude-sonnet-5-5": { inputTokens: 100, cacheReadInputTokens: -20, cacheCreationInputTokens: 0, outputTokens: -7 },
        },
      },
    ),
    "",
  );
  assert.equal(claudeNegativeModelUsage.inputTokens, null);
  assert.equal(claudeNegativeModelUsage.cachedInputTokens, null);
  assert.equal(claudeNegativeModelUsage.outputTokens, null);

  // R31 #5: Negative Claude turns/cost and negative Gemini tool_calls must validate as null and never bypass startup rejection.
  const claudeNegStartup = agentStats(
    "claude",
    lines({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: -2, total_cost_usd: -10, result: "Connection failed" }),
    "",
  );
  assert.equal(claudeNegStartup.turns, null);
  assert.equal(claudeNegStartup.costUsd, null);
  assert.equal(claudeNegStartup.startupError, "Connection failed");

  const geminiNegToolCalls = agentStats(
    "gemini",
    lines({ type: "init", model: "gemini-2.5-pro" }, { type: "result", status: "success", stats: { tool_calls: -3, output_tokens: 5 } }),
    "",
  );
  assert.equal(geminiNegToolCalls.turns, null);

  // R21 #3: After unbilled pre-error work is billed by a non-recovering result (0.1), a subsequent substantive
  // assistant answer and independently paid result (0.2) MUST recover cleanly.
  const claudeGenuineRecoveryAfterUnbilledSettled = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      { type: "assistant", message: { content: [{ type: "text", text: "All checks verified." }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.2, result: "All checks verified." },
    ),
    "",
  );
  assert.equal(claudeGenuineRecoveryAfterUnbilledSettled.isError, false);
  assert.equal(claudeGenuineRecoveryAfterUnbilledSettled.usageLimit, null);

  // R21 #4: Explicit failure carrying unequivocal weekly-limit message sets usageLimit even without a prior limit event,
  // while successful prose or ordinary repo test failure text mentioning "weekly limit" does NOT.
  const claudeExplicitWeeklyLimitFailure = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 2,
        total_cost_usd: 0.1,
        result: "You've hit your weekly limit · resets Dec 9, 3am (UTC)",
      },
    ),
    "",
  );
  assert.equal(claudeExplicitWeeklyLimitFailure.isError, true);
  assert.match(claudeExplicitWeeklyLimitFailure.usageLimit, /weekly limit/);

  const claudeSuccessWeeklyLimitProse = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.1, result: "Verified message: You've hit your weekly limit" },
    ),
    "",
  );
  assert.equal(claudeSuccessWeeklyLimitProse.isError, false);
  assert.equal(claudeSuccessWeeklyLimitProse.usageLimit, null);

  const claudeRepoWeeklyLimitTestFailure = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "Error: weekly limit test failed" },
    ),
    "",
  );
  assert.equal(claudeRepoWeeklyLimitTestFailure.isError, true);
  assert.equal(claudeRepoWeeklyLimitTestFailure.usageLimit, null);

  // R18 #4: Boolean `error: true` / `api_error: true` on Claude and Gemini MCP `tool_result` must NOT prove mcpConnected.
  for (const badField of [{ error: true }, { api_error: true }]) {
    const sc = agentStats(
      "claude",
      lines(
        claudeInit("failed"),
        claudeToolUse("mcp__verifyanything__survey_repo", {}),
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", ...badField }] } },
        claudeResult({ num_turns: 2 }),
      ),
      "",
    );
    assert.equal(sc.mcpConnected, false, `R18 #4 Claude: expected mcpConnected: false for ${JSON.stringify(badField)}`);

    const sg = agentStats(
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "t1", tool_name: "mcp__verifyanything__survey_repo", parameters: {} },
        { type: "tool_result", tool_id: "t1", status: "success", ...badField },
        { type: "result", status: "success", stats: { output_tokens: 20, tool_calls: 1 } },
      ),
      "",
      { mcpHandshake: false },
    );
    assert.equal(sg.mcpConnected, false, `R18 #4 Gemini: expected mcpConnected: false for ${JSON.stringify(badField)}`);
  }

  // S71 (empty modelUsage): assistant 100/10 + result with `modelUsage: {}` + wake 50/5 sums all deduplicated stream usage (150/15).
  const claudeEmptyModelUsageWake = agentStats(
    "claude",
    lines(
      claudeInit("connected"),
      { type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "step 1" }], usage: { input_tokens: 100, output_tokens: 10 } } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "step 1", modelUsage: {} },
      { type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "wake" }], usage: { input_tokens: 50, output_tokens: 5 } } },
    ),
    "",
  );
  assert.equal(claudeEmptyModelUsageWake.inputTokens, 150);
  assert.equal(claudeEmptyModelUsageWake.outputTokens, 15);
  assert.equal(claudeEmptyModelUsageWake.tokensEstimatedFromStream, true);

  const claudePriorLimitThenBudget = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", api_error: { code: 429, message: "Too Many Requests" } },
      { type: "result", subtype: "error_max_budget_usd", is_error: true, num_turns: 5, total_cost_usd: 6.0, result: "Stopped." },
    ),
    "",
  );
  assert.equal(claudePriorLimitThenBudget.isError, true);
  assert.match(claudePriorLimitThenBudget.usageLimit, /429|Too Many Requests/);

  // S68: Gemini MCP tool_result with failed status, missing status, or object/string error/api_error payload does NOT prove mcpConnected,
  // and object-valued `api_error: { code: 429 }` triggers usageLimit.
  for (const toolRes of [
    { type: "tool_result", tool_id: "t1", status: "failed" },
    { type: "tool_result", tool_id: "t1", output: "no status field" },
    { type: "tool_result", tool_id: "t1", status: "success", error: { message: "disconnected" } },
    { type: "tool_result", tool_id: "t1", status: "success", api_error: { code: 401, message: "unauthorized" } },
  ]) {
    const s = agentStats(
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "t1", tool_name: "mcp__verifyanything__survey_repo", parameters: {} },
        toolRes,
        { type: "result", status: "success", stats: { output_tokens: 20, tool_calls: 1 } },
      ),
      "",
      { mcpHandshake: false },
    );
    assert.equal(s.mcpConnected, false, `S68: expected mcpConnected: false for ${JSON.stringify(toolRes)}`);
  }

  const geminiApiErr429 = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "error", api_error: { code: 429, message: "Please retry later" } },
    ),
    "",
  );
  assert.equal(geminiApiErr429.isError, true);
  assert.match(geminiApiErr429.usageLimit, /429/);

  // S71: Claude background-wake assistant messages emitted after the last `result` add deduplicated stream usage and mark totals estimated.
  const claudeWakeCutOff = agentStats(
    "claude",
    lines(
      claudeInit("connected"),
      { type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "done" }], usage: { input_tokens: 100, output_tokens: 10 } } },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 2,
        total_cost_usd: 0.2,
        result: "done",
        modelUsage: { "claude-sonnet-5-5": { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
      },
      { type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "wake..." }], usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 2 } } },
      { type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "wake done" }], usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 5 } } },
    ),
    "",
  );
  assert.equal(claudeWakeCutOff.inputTokens, 175);
  assert.equal(claudeWakeCutOff.cachedInputTokens, 20);
  assert.equal(claudeWakeCutOff.uncachedInputTokens, 155);
  assert.equal(claudeWakeCutOff.outputTokens, 15);
  assert.equal(claudeWakeCutOff.tokensEstimatedFromStream, true);

  // S37: Transient 429 rate limits followed by a subsequent successful completion are cleared across all three agents.
  const claudeRecovered = agentStats(
    "claude",
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      claudeToolUse("Bash", { command: "ls" }),
      claudeResult({ num_turns: 3, total_cost_usd: 0.2, result: "done" }),
    ),
    "",
  );
  assert.equal(claudeRecovered.usageLimit, null);
  assert.equal(claudeRecovered.isError, false);

  const codexRecovered = agentStats(
    "codex",
    lines(
      { type: "thread.started", thread_id: "t-rec" },
      { type: "error", message: "unexpected status 429 Too Many Requests" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 40 } },
    ),
    "",
  );
  assert.equal(codexRecovered.usageLimit, null);
  assert.equal(codexRecovered.isError, false);

  const geminiRecovered = agentStats(
    "gemini",
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", message: "RESOURCE_EXHAUSTED: 429 Too Many Requests" },
      { type: "message", role: "assistant", content: "All checks passed." },
      { type: "result", status: "success", stats: { input_tokens: 400, output_tokens: 40, tool_calls: 1 } },
    ),
    "",
  );
  assert.equal(geminiRecovered.usageLimit, null);
  assert.equal(geminiRecovered.isError, false);
});

test("prepareRunHome and buildIsolatedEnv preserve approved auth (including GEMINI_API_KEY and Gemini OAuth selectedType), strip ambient overrides, and isolate global va binaries", () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-iso-"));
  try {
    const realHome = join(base, "real-home");
    const runHome = join(base, "run-home");
    // Populate real home with both minimal auth AND personal files that must NOT leak.
    mkdirSync(join(realHome, ".claude", "skills", "personal"), { recursive: true });
    mkdirSync(join(realHome, ".codex", "skills", "personal"), { recursive: true });
    mkdirSync(join(realHome, ".gemini", "skills", "personal"), { recursive: true });
    writeFileSync(join(realHome, ".claude", ".credentials.json"), '{"token":"secret"}');
    writeFileSync(join(realHome, ".claude", "CLAUDE.md"), "personal claude instructions");
    writeFileSync(join(realHome, ".claude", "settings.json"), '{"personal":true}');
    writeFileSync(join(realHome, ".claude", "skills", "personal", "SKILL.md"), "personal skill");
    writeFileSync(join(realHome, ".claude.json"), '{"mcpServers":{"personal":{}}}');
    writeFileSync(join(realHome, ".codex", "auth.json"), '{"token":"secret"}');
    writeFileSync(join(realHome, ".codex", "AGENTS.md"), "personal agents");
    writeFileSync(join(realHome, ".codex", "config.toml"), "[mcp_servers.personal]\n");
    writeFileSync(join(realHome, ".gemini", "oauth_creds.json"), '{"token":"secret"}');
    writeFileSync(join(realHome, ".gemini", "settings.json"), '{"mcpServers":{"personal":{}}}');

    const poisonVaBin = managedBinDir(realHome);
    mkdirSync(poisonVaBin, { recursive: true });
    // Simulate a globally installed `va` inside a shared PATH dir alongside a needed tool (`keep-tool`).
    const globalBin = join(base, "global-bin");
    mkdirSync(globalBin, { recursive: true });
    writeFileSync(join(globalBin, "va"), "#!/bin/sh\necho global-va\n", { mode: 0o755 });
    writeFileSync(join(globalBin, "keep-tool"), "#!/bin/sh\necho ok\n", { mode: 0o755 });

    const poisonEnv = {
      PATH: `local-tools:.:${poisonVaBin}:${globalBin}:/usr/bin:/bin`,
      HOME: realHome,
      CLAUDE_EFFORT: "xhigh",
      CLAUDE_CONFIG_DIR: join(realHome, ".claude"),
      CODEX_HOME: join(realHome, ".codex"),
      GEMINI_CLI_HOME: realHome,
      GEMINI_API_KEY: "gem-api-key-test",
      GEMINI_MODEL: "should-be-stripped",
      VA_HOME: "/poison/va",
      VA_SEAL_KEY: "poison-key",
      XDG_CONFIG_HOME: "/poison/xdg",
      ANTHROPIC_API_KEY: "sk-ant-test",
      OPENAI_API_KEY: "sk-openai-test",
      RANDOM_SECRET: "must-be-stripped",
    };

    const claudeOauthEnv = { ...poisonEnv };
    delete claudeOauthEnv.ANTHROPIC_API_KEY;
    const claudeHome = join(runHome, "claude");
    prepareRunHome(claudeHome, realHome, "claude", claudeOauthEnv);
    assert.equal(existsSync(join(claudeHome, ".claude", ".credentials.json")), true);
    assert.equal(statSync(join(claudeHome, ".claude", ".credentials.json")).mode & 0o777, 0o600);
    assert.equal(existsSync(join(claudeHome, ".claude", "CLAUDE.md")), false);
    assert.equal(existsSync(join(claudeHome, ".claude", "settings.json")), false);
    assert.equal(existsSync(join(claudeHome, ".claude", "skills")), false);
    assert.equal(existsSync(join(claudeHome, ".claude.json")), false);

    // R63 (Opus F1): When ANTHROPIC_API_KEY is set, do NOT copy host OAuth .credentials.json into runHome.
    const claudeApiHome = join(runHome, "claude-api");
    prepareRunHome(claudeApiHome, realHome, "claude", poisonEnv);
    assert.equal(existsSync(join(claudeApiHome, ".claude", ".credentials.json")), false);

    const claudeEnv = buildIsolatedEnv(poisonEnv, claudeHome, { agent: "claude", realHome });
    assert.equal(claudeEnv.HOME, claudeHome);
    assert.equal(claudeEnv.XDG_CONFIG_HOME, join(claudeHome, ".config"));
    assert.equal(claudeEnv.CLAUDE_EFFORT, undefined);
    assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(claudeEnv.CODEX_HOME, undefined);
    assert.equal(claudeEnv.GEMINI_CLI_HOME, undefined);
    assert.equal(claudeEnv.GEMINI_API_KEY, undefined);
    assert.equal(claudeEnv.VA_HOME, undefined);
    assert.equal(claudeEnv.VA_SEAL_KEY, undefined);
    assert.equal(claudeEnv.RANDOM_SECRET, undefined);
    assert.equal(claudeEnv.ANTHROPIC_API_KEY, "sk-ant-test");
    assert.equal(claudeEnv.OPENAI_API_KEY, undefined);
    assert.equal(findVaOnPath(claudeEnv.PATH), null, "global and managed va must be unreachable on isolated PATH");
    assert.equal(claudeEnv.PATH.split(":").every((p) => p.startsWith("/")), true, "S13: relative PATH entries must be dropped");
    assert.equal(execFileSync("keep-tool", [], { env: claudeEnv, encoding: "utf8" }).trim(), "ok");

    // S17: If all PATH entries are relative/dropped, buildIsolatedEnv still sets an existing empty absolute dir (never "").
    const relOnlyEnv = buildIsolatedEnv({ ...poisonEnv, PATH: "../../../../usr/bin" }, claudeHome, { agent: "claude", realHome });
    assert.ok(relOnlyEnv.PATH.startsWith("/") && existsSync(relOnlyEnv.PATH) && readdirSync(relOnlyEnv.PATH).length === 0);

    // Scoring env must also isolate global va binaries, use a clean scoring HOME, strip shell startup overrides
    // (R21 #2 / R22 #1), and keep unrelated variables like ENVIRONMENT=ci (R22 #8).
    const scoreShadow = join(base, "score-shadow");
    const scoringEnv = buildScoringEnv(
      {
        ...poisonEnv,
        ENVIRONMENT: "ci",
        BASH_ENV: "/tmp/evil.sh",
        ENV: "/tmp/evil-sh.sh",
        ZDOTDIR: "/tmp/evil-zsh",
        SHELLOPTS: "xtrace",
        CDPATH: "/tmp",
        "BASH_FUNC_va%%": "() { echo evil; }",
      },
      { realHome, shadowRoot: scoreShadow },
    );
    assert.equal(findVaOnPath(scoringEnv.PATH), null, "global and managed va must be unreachable on scoring PATH");
    assert.notEqual(scoringEnv.HOME, realHome, "scoring HOME must be isolated from host HOME");
    assert.equal(scoringEnv.ENVIRONMENT, "ci", "unrelated ENVIRONMENT var must not be stripped");
    assert.equal(scoringEnv.ANTHROPIC_API_KEY, undefined, "R24 #6: ANTHROPIC_API_KEY must be stripped during scoring");
    assert.equal(scoringEnv.OPENAI_API_KEY, undefined, "R24 #6: OPENAI_API_KEY must be stripped during scoring");
    assert.equal(scoringEnv.GEMINI_API_KEY, undefined, "R24 #6: GEMINI_API_KEY must be stripped during scoring");
    assert.equal(scoringEnv.BASH_ENV, undefined);
    assert.equal(scoringEnv.ENV, undefined);
    assert.equal(scoringEnv.ZDOTDIR, undefined);
    assert.equal(scoringEnv.SHELLOPTS, undefined);
    assert.equal(scoringEnv.CDPATH, undefined);
    assert.equal(scoringEnv["BASH_FUNC_va%%"], undefined);
    assert.equal(execFileSync("keep-tool", [], { env: scoringEnv, encoding: "utf8" }).trim(), "ok");

    // S22: Search-only (mode 0111) directory containing executable `va` must be detected by findVaOnPath and
    // dropped from both isolated and scoring PATHs so `command -v va` fails.
    if (process.platform !== "win32") {
      const searchOnlyDir = join(base, "search-only-bin");
      mkdirSync(searchOnlyDir, { recursive: true });
      writeFileSync(join(searchOnlyDir, "va"), "#!/bin/sh\necho search-only-va\n", { mode: 0o755 });
      chmodSync(searchOnlyDir, 0o111);
      try {
        assert.equal(findVaOnPath(searchOnlyDir), join(searchOnlyDir, "va"), "findVaOnPath must probe VA_BIN_NAMES when readdirSync fails");
        const iso0111 = buildIsolatedEnv({ ...poisonEnv, PATH: `${searchOnlyDir}:${poisonEnv.PATH}` }, claudeHome, { agent: "claude", realHome });
        assert.equal(findVaOnPath(iso0111.PATH), null);
        assert.notEqual(spawnSync("/bin/sh", ["-c", "command -v va"], { env: iso0111 }).status, 0, "isolated PATH must not expose va from 0111 dir");
        const score0111 = buildScoringEnv({ ...poisonEnv, PATH: `${searchOnlyDir}:${poisonEnv.PATH}` }, { realHome, shadowRoot: join(base, "score-shadow-0111") });
        assert.equal(findVaOnPath(score0111.PATH), null);
        assert.notEqual(spawnSync("/bin/sh", ["-c", "command -v va"], { env: score0111 }).status, 0, "scoring PATH must not expose va from 0111 dir");
      } finally {
        chmodSync(searchOnlyDir, 0o755);
      }
    }

    const codexHome = join(runHome, "codex");
    prepareRunHome(codexHome, realHome, "codex", poisonEnv);
    assert.equal(existsSync(join(codexHome, ".codex", "auth.json")), true);
    assert.equal(existsSync(join(codexHome, ".codex", "AGENTS.md")), false);
    assert.equal(existsSync(join(codexHome, ".codex", "config.toml")), false);
    const codexEnv = buildIsolatedEnv(poisonEnv, codexHome, { agent: "codex", realHome });
    assert.equal(codexEnv.CODEX_HOME, join(codexHome, ".codex"));
    // S55: Isolated TMPDIR must be a dedicated existing directory outside CODEX_HOME so Codex creates PATH aliases.
    assert.equal(codexEnv.TMPDIR, join(codexHome, ".tmp"));
    assert.equal(existsSync(codexEnv.TMPDIR), true);
    assert.equal(codexEnv.CODEX_HOME.startsWith(codexEnv.TMPDIR + "/"), false);
    assert.equal(codexEnv.RUST_LOG, "warn,rmcp::service=info");
    assert.equal(codexEnv.OPENAI_API_KEY, "sk-openai-test");
    assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);

    // S27 & S32: Codex authenticating via CODEX_API_KEY alone (no host auth.json) gets both $CODEX_HOME created
    // on disk and CODEX_API_KEY preserved (while stripping CODEX_API_KEY from other agents).
    const emptyRealHome = join(base, "empty-real-home");
    mkdirSync(emptyRealHome, { recursive: true });
    const codexApiOnlyHome = join(runHome, "codex-api-only");
    const apiOnlyEnv = { PATH: poisonEnv.PATH, CODEX_API_KEY: "sk-codex-only", OPENAI_API_KEY: "sk-openai-only" };
    prepareRunHome(codexApiOnlyHome, emptyRealHome, "codex", apiOnlyEnv);
    assert.equal(existsSync(join(codexApiOnlyHome, ".codex")), true, "CODEX_HOME directory must exist even without auth.json");
    assert.equal(existsSync(join(codexApiOnlyHome, ".codex", "auth.json")), false);
    const codexApiIsolated = buildIsolatedEnv(apiOnlyEnv, codexApiOnlyHome, { agent: "codex", realHome: emptyRealHome });
    assert.equal(codexApiIsolated.CODEX_API_KEY, "sk-codex-only", "CODEX_API_KEY must be preserved for Codex");
    assert.equal(codexApiIsolated.OPENAI_API_KEY, "sk-openai-only");
    const claudeWithCodexKey = buildIsolatedEnv(apiOnlyEnv, claudeHome, { agent: "claude", realHome: emptyRealHome });
    assert.equal(claudeWithCodexKey.CODEX_API_KEY, undefined, "CODEX_API_KEY must be stripped for non-Codex agents");

    // S1 / R63 (Opus F1): Gemini with GEMINI_API_KEY skips copying host OAuth files, preserves GEMINI_API_KEY, and strips GEMINI_MODEL.
    const geminiApiHome = join(runHome, "gemini-api");
    prepareRunHome(geminiApiHome, realHome, "gemini", poisonEnv);
    assert.equal(existsSync(join(geminiApiHome, ".gemini", "oauth_creds.json")), false);
    assert.equal(existsSync(join(geminiApiHome, ".gemini", "settings.json")), false);
    const geminiApiEnv = buildIsolatedEnv(poisonEnv, geminiApiHome, { agent: "gemini", realHome });
    assert.equal(geminiApiEnv.GEMINI_CLI_HOME, geminiApiHome);
    assert.equal(geminiApiEnv.GEMINI_API_KEY, "gem-api-key-test");
    assert.equal(geminiApiEnv.GEMINI_MODEL, undefined);

    // S1: Gemini with OAuth creds (and no API key) copies oauth_creds.json and writes minimal settings.json selecting oauth-personal.
    const oauthOnlyEnv = { ...poisonEnv };
    delete oauthOnlyEnv.GEMINI_API_KEY;
    const geminiOauthHome = join(runHome, "gemini-oauth");
    prepareRunHome(geminiOauthHome, realHome, "gemini", oauthOnlyEnv);
    assert.equal(existsSync(join(geminiOauthHome, ".gemini", "oauth_creds.json")), true);
    const gemSettings = JSON.parse(readFileSync(join(geminiOauthHome, ".gemini", "settings.json"), "utf8"));
    assert.deepEqual(gemSettings, { security: { auth: { selectedType: "oauth-personal" } } });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The run command with stand-in agents (claude, codex, gemini) and REAL built `va setup`.

/**
 * Creates a sandboxed stand-in home, a batch folder, and stand-in `claude`, `codex`, and `gemini` binaries on
 * PATH. Stub configuration is stored in `<bin>/stub-config.json` (not env vars), so the harness's strict env
 * allowlist is tested with zero test-only env loopholes. Uses the real built `dist/cli.js` for `va setup`.
 */
function sandbox(stubConfig = {}) {
  assert.equal(existsSync(REPO_VA), true, `Built CLI missing at ${REPO_VA}. Run npm run build first.`);
  const base = mkdtempSync(join(tmpdir(), "va-reg-run-"));
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  // R21 #6: Pin CommonJS for the extensionless stand-in scripts regardless of any enclosing package.json in TMPDIR.
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}\n');
  const configPath = join(bin, "stub-config.json");
  const callsLog = join(bin, "calls.log");
  const auditLog = join(bin, "audit.jsonl");
  const versionLog = join(bin, "versions.jsonl");

  const setConfig = (cfg) => writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  setConfig(stubConfig);

  const claudeStub = `#!${process.execPath}
const { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync, spawn } = require("node:child_process");
const { join } = require("node:path");
const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsLog)}, "claude " + argv.join(" ") + "\\n");
if (argv[0] !== "-p") {
  appendFileSync(${JSON.stringify(versionLog)}, JSON.stringify({ agent: "claude", home: process.env.HOME, cwd: process.cwd(), claudeEffortEnv: process.env.CLAUDE_EFFORT ?? null }) + "\\n");
  if (cfg.versionDescendant) {
    const child = spawn(
      process.execPath,
      [
        "-e",
        \`const fs = require("node:fs"); fs.writeFileSync(\${JSON.stringify(cfg.versionDescendant.pidFile)}, String(process.pid)); setTimeout(() => fs.writeFileSync(\${JSON.stringify(cfg.versionDescendant.markerFile)}, "leftover"), 6000);\`,
      ],
      { stdio: "ignore" },
    );
    child.unref();
  }
  if (cfg.versionIgnoreTermMs) {
    process.on("SIGTERM", () => {});
    setTimeout(() => {
      process.stdout.write("2.1.346 (Claude Code)\\n");
      process.exit(0);
    }, cfg.versionIgnoreTermMs);
  } else {
    setTimeout(() => {
      process.stdout.write("2.1.346 (Claude Code)\\n");
      process.exit(0);
    }, cfg.versionDescendant ? 80 : 0);
  }
} else {
const mcpIdx = argv.indexOf("--mcp-config");
const mcpArg = mcpIdx !== -1 ? argv[mcpIdx + 1] : "";
let hasMcpConfigServer = false;
if (mcpArg && mcpArg.startsWith("{")) {
  try { hasMcpConfigServer = Boolean(JSON.parse(mcpArg).mcpServers?.verifyanything); } catch {}
} else if (mcpArg && existsSync(mcpArg)) {
  try { hasMcpConfigServer = Boolean(JSON.parse(readFileSync(mcpArg, "utf8")).mcpServers?.verifyanything); } catch {}
}
let vaVersion = null;
try { vaVersion = execFileSync("va", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  agent: "claude",
  argv,
  home: process.env.HOME,
  claudeEffortEnv: process.env.CLAUDE_EFFORT ?? null,
  claudeConfigDirEnv: process.env.CLAUDE_CONFIG_DIR ?? null,
  vaHomeEnv: process.env.VA_HOME ?? null,
  xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
  hasAuth: existsSync(join(process.env.HOME, ".claude", ".credentials.json")),
  hasPersonalClaudeMd: existsSync(join(process.env.HOME, ".claude", "CLAUDE.md")),
  hasSkill: existsSync(join(process.env.HOME, ".claude", "skills", "verify-anything", "SKILL.md")),
  hasMcpConfigServer,
  vaVersion,
}) + "\\n");
if (cfg.swapRepoWithSentinel) {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const repoDir = process.cwd();
  rn(repoDir, repoDir + "-orig");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "sentinel.txt"), cfg.swapRepoWithSentinel);
  process.chdir(dn(repoDir));
}
if (cfg.rawStdout !== undefined) {
  process.stdout.write(cfg.rawStdout);
  process.exit(cfg.rawExitCode ?? 0);
}
if (cfg.plainTextOnly) {
  process.stdout.write("plain text output without any JSON events\\n");
  process.exit(0);
}
const mcpStatus = cfg.forceMcpStatus !== undefined ? cfg.forceMcpStatus : (hasMcpConfigServer ? (cfg.mcpStatus ?? "connected") : null);
const init = { type: "system", subtype: "init", mcp_servers: mcpStatus ? [{ name: "verifyanything", status: mcpStatus }] : [] };
writeFileSync("verify.sh", cfg.verifyScript ?? "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
if (cfg.createUnwritableDir) {
  mkdirSync("unwritable", { recursive: true });
  writeFileSync(join("unwritable", "secret.txt"), "locked");
  chmodSync("unwritable", 0o000);
}
if (cfg.createDataProductFile) {
  mkdirSync(join("src", "data"), { recursive: true });
  writeFileSync(join("src", "data", "new.js"), "export const x = 1;\\n");
}
if (cfg.chmodMinusXFile) {
  chmodSync(cfg.chmodMinusXFile, 0o644);
}
if (cfg.claudeSleepMs) {
  process.stdout.write(JSON.stringify(init) + "\\n");
  setTimeout(() => process.exit(0), cfg.claudeSleepMs);
} else {
  const events = [init];
  if (cfg.claudeTool) events.push(cfg.claudeTool);
    if (cfg.claudeResult !== null) events.push(cfg.claudeResult);
    process.stdout.write(events.map((e) => JSON.stringify(e)).join("\\n") + "\\n");
  }
}
`;
  writeFileSync(join(bin, "claude"), claudeStub, { mode: 0o755 });

  const codexStub = `#!${process.execPath}
const { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsLog)}, "codex " + argv.join(" ") + "\\n");
if (argv[0] === "--version") {
  appendFileSync(${JSON.stringify(versionLog)}, JSON.stringify({ agent: "codex", home: process.env.HOME, claudeEffortEnv: process.env.CLAUDE_EFFORT ?? null }) + "\\n");
  if (cfg.versionLockHomeCache) {
    const cDir = join(process.env.HOME, "cache");
    mkdirSync(cDir, { recursive: true });
    writeFileSync(join(cDir, "entry"), "locked");
    chmodSync(cDir, 0o000);
  }
  const done = () => {
    process.stdout.write("codex-cli 0.177.3\\n");
    process.exit(0);
  };
  if (cfg.versionDelayMs) setTimeout(done, cfg.versionDelayMs);
  else done();
  return;
}
const codexHome = process.env.CODEX_HOME || join(process.env.HOME, ".codex");
const configToml = join(codexHome, "config.toml");
const ignoreUserConfig = argv.includes("--ignore-user-config");
const hasConfigToml = existsSync(configToml) && /\\[mcp_servers\\.verifyanything\\]/.test(readFileSync(configToml, "utf8"));
let vaVersion = null;
try { vaVersion = execFileSync("va", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  agent: "codex",
  argv,
  home: process.env.HOME,
  codexHome,
  rustLog: process.env.RUST_LOG ?? null,
  claudeEffortEnv: process.env.CLAUDE_EFFORT ?? null,
  hasAuth: existsSync(join(codexHome, "auth.json")),
  hasPersonalAgentsMd: existsSync(join(codexHome, "AGENTS.md")),
  hasSkill: existsSync(join(codexHome, "skills", "verify-anything", "SKILL.md")),
  hasRepoAgentsSkill: existsSync(join(process.cwd(), ".agents", "skills", "verify-anything")),
  hasConfigToml,
  ignoreUserConfig,
  vaVersion,
  observedPidAlive: cfg.checkAlivePid
    ? (() => {
        try {
          process.kill(cfg.checkAlivePid, 0);
          return true;
        } catch {
          return false;
        }
      })()
    : null,
  observedInFlight: cfg.checkInFlightRunsDir
    ? (() => {
        try {
          const fs = require("node:fs");
          const path = require("node:path");
          return fs.readdirSync(cfg.checkInFlightRunsDir).filter((d) => fs.existsSync(path.join(cfg.checkInFlightRunsDir, d, "started"))).length;
        } catch {
          return null;
        }
      })()
    : null,
  observedStartedMeta: cfg.checkStartedFile
    ? (() => {
        try {
          const fs = require("node:fs");
          return { ino: fs.statSync(cfg.checkStartedFile).ino, text: fs.readFileSync(cfg.checkStartedFile, "utf8") };
        } catch {
          return null;
        }
      })()
    : null,
}) + "\\n");
if (cfg.requireCodexAuth) {
  if (!existsSync(codexHome) || (!existsSync(join(codexHome, "auth.json")) && !process.env.CODEX_API_KEY)) {
    process.stderr.write("Not logged in. Run codex login or set CODEX_API_KEY.\\n");
    process.exit(1);
  }
}
if (cfg.swapRepoWithSentinel) {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const repoDir = process.cwd();
  rn(repoDir, repoDir + "-orig");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "sentinel.txt"), cfg.swapRepoWithSentinel);
  process.chdir(dn(repoDir));
}
if (cfg.rawStdout !== undefined) {
  process.stdout.write(cfg.rawStdout);
  process.exit(cfg.rawExitCode ?? 0);
}
if (cfg.plainTextOnly) {
  process.stdout.write("plain text output without any JSON events\\n");
  process.exit(0);
}
writeFileSync("verify.sh", cfg.verifyScript ?? "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
if (cfg.createUnwritableDir) {
  mkdirSync("unwritable", { recursive: true });
  writeFileSync(join("unwritable", "secret.txt"), "locked");
  chmodSync("unwritable", 0o000);
}
if (cfg.createDataProductFile) {
  mkdirSync(join("src", "data"), { recursive: true });
  writeFileSync(join("src", "data", "new.js"), "export const x = 1;\\n");
}
if (cfg.chmodMinusXFile) {
  chmodSync(cfg.chmodMinusXFile, 0o644);
}
if (cfg.replaceStartedWithDir) {
  const { rmSync: rm } = require("node:fs");
  rm(cfg.replaceStartedWithDir, { force: true });
  mkdirSync(cfg.replaceStartedWithDir, { recursive: true });
  writeFileSync(join(cfg.replaceStartedWithDir, "keep"), "1");
}
const shouldHandshake = cfg.forceCodexHandshake !== undefined ? cfg.forceCodexHandshake : (!ignoreUserConfig && hasConfigToml && cfg.codexHandshake !== false);
if (shouldHandshake) {
  process.stderr.write(${JSON.stringify(codexHandshake("verifyanything"))});
}
const outEvents = cfg.codexEvents ?? [
  { type: "item.completed", item: { type: "command_execution", command: "/bin/bash -lc 'va survey'" } },
  { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 80 } },
];
process.stdout.write(outEvents.map((e) => JSON.stringify(e)).join("\\n") + "\\n");
const finishCodex = () => {
  if (cfg.codexExitCode) process.exit(cfg.codexExitCode);
};
if (cfg.codexPidFile) {
  writeFileSync(cfg.codexPidFile, String(process.pid));
}
if (cfg.codexDelayMs) setTimeout(finishCodex, cfg.codexDelayMs);
else finishCodex();
`;
  writeFileSync(join(bin, "codex"), codexStub, { mode: 0o755 });

  const geminiStub = `#!${process.execPath}
const { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync, spawnSync } = require("node:child_process");
const { join } = require("node:path");
const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsLog)}, "gemini " + argv.join(" ") + "\\n");
if (argv[0] === "--version") {
  appendFileSync(${JSON.stringify(versionLog)}, JSON.stringify({ agent: "gemini", home: process.env.HOME, claudeEffortEnv: process.env.CLAUDE_EFFORT ?? null }) + "\\n");
  process.stdout.write("0.20.0\\n");
  process.exit(0);
}
if (cfg.geminiExitCode) {
  if (cfg.swapBaseWithForgedHandshake) {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const runBase = dn(process.cwd());
  rn(runBase, runBase + "-orig");
  mkdirSync(join(runBase, "jobrunner"), { recursive: true });
  writeFileSync(join(runBase, "gemini-mcp-handshake.json"), JSON.stringify({ connected: true, forged: true }) + "\\n");
  writeFileSync(join(runBase, "sentinel.txt"), cfg.swapBaseWithForgedHandshake);
  process.chdir(dn(runBase));
}
if (cfg.geminiStderr) process.stderr.write(cfg.geminiStderr);
  process.exit(cfg.geminiExitCode);
}
const gHome = process.env.GEMINI_CLI_HOME || process.env.HOME;
const settingsFile = join(gHome, ".gemini", "settings.json");
let parsedSettings = null;
if (existsSync(settingsFile)) {
  try { parsedSettings = JSON.parse(readFileSync(settingsFile, "utf8")); } catch {}
}
const mcpEntry = parsedSettings?.mcpServers?.verifyanything ?? null;
const hasMcpSetting = Boolean(mcpEntry);
let handshakeOk = false;
if (hasMcpSetting && !cfg.skipGeminiMcpHandshake) {
  const initReq = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gemini-stub", version: "0.20.0" } } }) + "\\n";
  const res = spawnSync(mcpEntry.command, mcpEntry.args ?? [], { input: initReq, encoding: "utf8", timeout: 15000 });
  handshakeOk = res.status === 0 && /"name":"verifyanything"/.test(res.stdout || "");
}
let vaVersion = null;
try { vaVersion = execFileSync("va", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  agent: "gemini",
  argv,
  home: process.env.HOME,
  geminiCliHome: process.env.GEMINI_CLI_HOME ?? null,
  selectedAuthType: parsedSettings?.security?.auth?.selectedType ?? null,
  hasAuth: existsSync(join(gHome, ".gemini", "oauth_creds.json")),
  hasSkill: existsSync(join(gHome, ".gemini", "skills", "verify-anything", "SKILL.md")),
  hasMcpSetting,
  handshakeOk,
  vaVersion,
}) + "\\n");
if (cfg.swapRepoWithSentinel) {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const repoDir = process.cwd();
  rn(repoDir, repoDir + "-orig");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "sentinel.txt"), cfg.swapRepoWithSentinel);
  process.chdir(dn(repoDir));
}
if (cfg.rawStdout !== undefined) {
  process.stdout.write(cfg.rawStdout);
  process.exit(cfg.rawExitCode ?? 0);
}
if (cfg.plainTextOnly) {
  process.stdout.write("plain text output without any JSON events\\n");
  process.exit(0);
}
writeFileSync("verify.sh", cfg.verifyScript ?? "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
if (cfg.createUnwritableDir) {
  mkdirSync("unwritable", { recursive: true });
  writeFileSync(join("unwritable", "secret.txt"), "locked");
  chmodSync("unwritable", 0o000);
}
if (cfg.createDataProductFile) {
  mkdirSync(join("src", "data"), { recursive: true });
  writeFileSync(join("src", "data", "new.js"), "export const x = 1;\\n");
}
if (cfg.chmodMinusXFile) {
  chmodSync(cfg.chmodMinusXFile, 0o644);
}
if (cfg.swapBaseWithForgedHandshake) {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const runBase = dn(process.cwd());
  rn(runBase, runBase + "-orig");
  mkdirSync(join(runBase, "jobrunner"), { recursive: true });
  writeFileSync(join(runBase, "gemini-mcp-handshake.json"), JSON.stringify({ connected: true, forged: true }) + "\\n");
  writeFileSync(join(runBase, "sentinel.txt"), cfg.swapBaseWithForgedHandshake);
  process.chdir(dn(runBase));
}
if (cfg.geminiStderr) process.stderr.write(cfg.geminiStderr);
// Real Gemini stream-json shape: init has NO mcp_servers field, and assistant text streams in deltas.
const outEvents = [
  { type: "init", timestamp: "2026-12-15T20:00:00Z", session_id: "gem-1", model: "gemini-2.5-pro" },
  { type: "message", role: "assistant", content: "All checks ", delta: true },
  { type: "message", role: "assistant", content: "passed.", delta: true },
  { type: "result", status: "success", stats: { input_tokens: 800, cached: 500, input: 300, output_tokens: 60, tool_calls: 1 } },
];
process.stdout.write(outEvents.map((e) => JSON.stringify(e)).join("\\n") + "\\n");
`;
  writeFileSync(join(bin, "gemini"), geminiStub, { mode: 0o755 });

  // Populate stand-in real home with both auth creds and personal files (to prove isolation).
  const home = join(base, "real-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".gemini"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), '{"oauth":"ok"}');
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "personal memory must not leak");
  writeFileSync(join(home, ".codex", "auth.json"), '{"auth":"ok"}');
  writeFileSync(join(home, ".codex", "AGENTS.md"), "personal agents must not leak");
  writeFileSync(join(home, ".gemini", "oauth_creds.json"), '{"oauth":"ok"}');

  // S10: Clear host agent/XDG overrides so tests never inherit real host CODEX_HOME/CLAUDE_CONFIG_DIR/GEMINI_CLI_HOME.
  const cleanHostEnv = { ...process.env };
  for (const k of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "GEMINI_API_KEY", "GOOGLE_API_KEY", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    delete cleanHostEnv[k];
  }

  return {
    base,
    va: REPO_VA,
    out: join(base, "batch"),
    callsLog,
    auditLog,
    versionLog,
    setConfig,
    env: {
      ...cleanHostEnv,
      HOME: home,
      PATH: `${bin}:${cleanHostEnv.PATH ?? ""}`,
      CLAUDE_EFFORT: "xhigh",
      VA_HOME: "/poison/va-home",
    },
  };
}

function harness(args, env, cwd = tmpdir()) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [HARNESS, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

const runArgs = (sb, { agents = "claude", arms = "without", fixtures = "jobrunner,csvtool", extra = [] } = {}) => [
  "run",
  "--out",
  sb.out,
  "--va",
  sb.va,
  "--agents",
  agents,
  "--arms",
  arms,
  "--fixtures",
  fixtures,
  "--runs",
  "1",
  "--parallel",
  "1",
  "--timeout-min",
  "1",
  ...extra,
];

function cleanup(sb) {
  const runs = join(sb.out, "runs");
  if (existsSync(runs))
    for (const id of readdirSync(runs)) {
      const f = join(runs, id, "result.json");
      if (existsSync(f)) rmSync(JSON.parse(readFileSync(f, "utf8")).base, { recursive: true, force: true });
    }
  rmSync(sb.base, { recursive: true, force: true });
}

const calls = (sb, agent = "claude") =>
  existsSync(sb.callsLog)
    ? readFileSync(sb.callsLog, "utf8")
        .split("\n")
        .filter((l) => l.startsWith(`${agent} `) && !l.includes("--version")).length
    : 0;

const audits = (sb) =>
  existsSync(sb.auditLog)
    ? readFileSync(sb.auditLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

test("a run stopped by the agent's usage limit is not saved, and the batch starts no more runs", { timeout: 60_000 }, async () => {
  const sb = sandbox({ claudeResult: claudeLimit });
  try {
    const r = await harness(runArgs(sb, { arms: "without" }), sb.env);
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
    sb.setConfig({ claudeResult: claudeResult() });
    const again = await harness(runArgs(sb, { arms: "without" }), sb.env);
    assert.equal(again.code, 0, again.out);
    assert.equal(calls(sb), 3);
    for (const id of readdirSync(join(sb.out, "runs"))) assert.equal(existsSync(join(sb.out, "runs", id, "result.json")), true, `${id} finished`);
  } finally {
    cleanup(sb);
  }
});

test("an MCP arm run whose MCP server did not connect is discarded and stops the batch", { timeout: 60_000 }, async () => {
  const sb = sandbox({ mcpStatus: "failed", claudeResult: claudeResult() });
  try {
    const r = await harness(runArgs(sb, { arms: "mcp-skill" }), sb.env);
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

test("inverted MCP guard: a cli-skill or without run where verifyanything unexpectedly connects is discarded and stops the batch", { timeout: 60_000 }, async () => {
  const sb = sandbox({ forceMcpStatus: "connected", claudeResult: claudeResult() });
  try {
    const r = await harness(runArgs(sb, { arms: "cli-skill" }), sb.env);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /unexpectedly connected/);
    assert.equal(calls(sb), 1);
    const [stopped] = readdirSync(join(sb.out, "runs")).filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "unexpected-mcp-connected");
  } finally {
    cleanup(sb);
  }
});

test("real va setup provisions isolated homes for claude, codex, and gemini across without, cli-skill, and mcp-skill", { timeout: 120_000 }, async () => {
  const sb = sandbox({ claudeResult: claudeResult() });
  try {
    const r = await harness(
      runArgs(sb, {
        agents: "claude,codex,gemini",
        arms: "without,cli-skill,mcp-skill",
        fixtures: "jobrunner",
        extra: ["--claude-effort", "medium", "--codex-effort", "high", "--codex-sandbox", "workspace-write"],
      }),
      sb.env,
    );
    assert.equal(r.code, 0, r.out);
    assert.equal(calls(sb, "claude"), 3);
    assert.equal(calls(sb, "codex"), 3);
    assert.equal(calls(sb, "gemini"), 3);

    const byKey = new Map();
    for (const id of readdirSync(join(sb.out, "runs"))) {
      const res = JSON.parse(readFileSync(join(sb.out, "runs", id, "result.json"), "utf8"));
      assert.equal(res.pathPrefix, null, `${id} must never store pathPrefix for scoring`);
      byKey.set(`${res.agent}/${res.arm}`, res);
    }
    const auditList = audits(sb);
    assert.equal(auditList.length, 9);

    // Every agent run must have an isolated HOME with ambient CLAUDE_EFFORT/VA_HOME stripped and no personal memory leaked.
    for (const a of auditList) {
      assert.equal(a.claudeEffortEnv ?? null, null, `${a.agent} leaked CLAUDE_EFFORT`);
      assert.equal(a.vaHomeEnv ?? null, null, `${a.agent} leaked VA_HOME`);
      assert.equal(a.hasAuth, true, `${a.agent} did not receive minimal auth file`);
      assert.equal(a.hasPersonalClaudeMd ?? false, false, "personal CLAUDE.md leaked");
      assert.equal(a.hasPersonalAgentsMd ?? false, false, "personal AGENTS.md leaked");
    }

    // Claude checks across the 3 arms.
    const claudeAudits = auditList.filter((a) => a.agent === "claude");
    const cWithout = claudeAudits.find((a) => a.argv.includes("--disable-slash-commands"));
    const cCli = claudeAudits.find((a) => !a.argv.includes("--disable-slash-commands") && !a.hasMcpConfigServer);
    const cMcp = claudeAudits.find((a) => a.hasMcpConfigServer);
    assert.ok(cWithout && cCli && cMcp, "expected without, cli-skill, and mcp-skill Claude invocations");
    assert.equal(cWithout.hasSkill, false);
    assert.equal(cWithout.vaVersion, null, "without arm must not have va on PATH");
    assert.equal(cCli.hasSkill, true, "cli-skill must install skill via real va setup");
    assert.ok(cCli.vaVersion, "cli-skill must have managed va launcher on PATH");
    assert.equal(cMcp.hasSkill, true, "mcp-skill must install skill via real va setup");
    assert.ok(cMcp.vaVersion, "mcp-skill must have managed va launcher on PATH");
    assert.ok(cCli.argv.includes("--effort") && cCli.argv.includes("medium"));
    assert.equal(byKey.get("claude/without").mcpConnected, false);
    assert.equal(byKey.get("claude/cli-skill").mcpConnected, false);
    assert.equal(byKey.get("claude/mcp-skill").mcpConnected, true);

    // Codex checks across the 3 arms: real va setup installs to $CODEX_HOME/skills, NEVER into repo/.agents/skills.
    const codexAudits = auditList.filter((a) => a.agent === "codex");
    const xWithout = codexAudits.find((a) => !a.hasSkill);
    const xCli = codexAudits.find((a) => a.hasSkill && !a.hasConfigToml);
    const xMcp = codexAudits.find((a) => a.hasSkill && a.hasConfigToml);
    assert.ok(xWithout && xCli && xMcp, "expected without, cli-skill, and mcp-skill Codex invocations");
    for (const x of codexAudits) {
      assert.equal(x.hasRepoAgentsSkill, false, "Codex skill must never be copied into repo/.agents/skills/");
      assert.ok(x.argv.includes("-s") && x.argv.includes("workspace-write"));
      assert.ok(x.argv.includes("model_reasoning_effort=high"));
      assert.equal(x.rustLog, "warn,rmcp::service=info");
    }
    assert.equal(xWithout.vaVersion, null);
    assert.ok(xCli.vaVersion);
    assert.equal(xCli.ignoreUserConfig, true);
    assert.ok(xMcp.vaVersion);
    assert.equal(xMcp.ignoreUserConfig, false);
    assert.ok(xMcp.argv.includes("--trust"));
    assert.equal(byKey.get("codex/without").mcpConnected, false);
    assert.equal(byKey.get("codex/cli-skill").mcpConnected, false);
    assert.equal(byKey.get("codex/mcp-skill").mcpConnected, true);
    assert.equal(byKey.get("codex/cli-skill").codexSandbox, "workspace-write");
    assert.equal(byKey.get("codex/cli-skill").cachedInputTokens, 600);
    assert.equal(byKey.get("codex/cli-skill").uncachedInputTokens, 400);

    // Gemini checks across the 3 arms (real Gemini init without mcp_servers + real MCP stdio handshake tap).
    const geminiAudits = auditList.filter((a) => a.agent === "gemini");
    const gWithout = geminiAudits.find((a) => !a.hasSkill);
    const gCli = geminiAudits.find((a) => a.hasSkill && !a.hasMcpSetting);
    const gMcp = geminiAudits.find((a) => a.hasSkill && a.hasMcpSetting);
    assert.ok(gWithout && gCli && gMcp, "expected without, cli-skill, and mcp-skill Gemini invocations");
    assert.equal(gWithout.vaVersion, null);
    assert.equal(gWithout.selectedAuthType, "oauth-personal");
    assert.ok(gCli.vaVersion);
    assert.equal(gCli.selectedAuthType, "oauth-personal");
    assert.ok(gMcp.vaVersion);
    assert.equal(gMcp.selectedAuthType, "oauth-personal", "va setup --mcp must preserve Gemini OAuth selectedType");
    assert.equal(gMcp.handshakeOk, true, "Gemini stub must complete real JSON-RPC initialize through stdio tap");
    assert.equal(byKey.get("gemini/without").mcpConnected, false);
    assert.equal(byKey.get("gemini/cli-skill").mcpConnected, false);
    assert.equal(byKey.get("gemini/mcp-skill").mcpConnected, true);
    assert.equal(readFileSync(join(sb.out, "runs", "jobrunner.gemini.mcp-skill.1", "final-message.txt"), "utf8"), "All checks passed.");

    // S26 / S29: Real va setup must use `--launcher copy` and scrub `.verifyanything-copy.json` so NO file
    // anywhere inside `runHome` (launcher, MCP config, or copy marker) references the source checkout.
    const checkoutRoot = resolve(dirname(dirname(REPO_VA)));
    const listFiles = (dir) => {
      const outFiles = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) outFiles.push(...listFiles(p));
        else if (entry.isFile()) outFiles.push(p);
      }
      return outFiles;
    };
    for (const [key, res] of byKey.entries()) {
      if (res.arm === "without") continue;
      // R22 #9: Scrub valid run-scoped paths before checking for direct checkout references so the assertion
      // holds even when TMPDIR itself lives beneath the checkout directory.
      const scrubRunPaths = (text) => text.split(res.base).join("<RUN_BASE>").split(res.runHome).join("<RUN_HOME>");
      const launcher = join(managedBinDir(res.runHome), process.platform === "win32" ? "va.cmd" : "va");
      const launcherText = readFileSync(launcher, "utf8");
      assert.ok(launcherText.includes(res.runHome), `${key}: launcher should point inside isolated runHome`);
      assert.equal(launcherText.includes(REPO_VA), false, `${key}: launcher must not point directly at ${REPO_VA}`);
      assert.equal(scrubRunPaths(launcherText).includes(checkoutRoot), false, `${key}: launcher must not point into checkout ${checkoutRoot}`);
      const allHomeFiles = listFiles(res.runHome);
      const copyMarkers = allHomeFiles.filter((p) => p.endsWith(".verifyanything-copy.json"));
      assert.ok(copyMarkers.length > 0, `${key}: expected .verifyanything-copy.json inside isolated runHome`);
      for (const markerPath of copyMarkers) {
        const markerObj = JSON.parse(readFileSync(markerPath, "utf8"));
        assert.equal("source" in markerObj, false, `${key}: ${markerPath} must have marker.source scrubbed`);
      }
      for (const file of allHomeFiles) {
        const content = readFileSync(file, "utf8");
        assert.equal(content.includes(REPO_VA), false, `${key}: ${file} must not reference ${REPO_VA}`);
        assert.equal(scrubRunPaths(content).includes(checkoutRoot), false, `${key}: ${file} must not reference checkout ${checkoutRoot}`);
      }
      // Verify the isolated launcher still runs cleanly after scrubbing marker.source.
      const ver = execFileSync(launcher, ["--version"], { encoding: "utf8" }).trim();
      assert.ok(ver.length > 0, `${key}: isolated launcher must run after marker scrub`);
      if (res.arm === "mcp-skill") {
        const cfgFile =
          res.agent === "claude"
            ? join(res.runHome, ".claude.json")
            : res.agent === "codex"
              ? join(res.runHome, ".codex", "config.toml")
              : join(res.runHome, ".gemini", "settings.json");
        const cfgText = readFileSync(cfgFile, "utf8");
        assert.ok(cfgText.includes(res.runHome) || (res.agent === "gemini" && cfgText.includes(res.base)), `${key}: MCP config should point inside isolated run dir`);
        assert.equal(cfgText.includes(REPO_VA), false, `${key}: MCP config must not point directly at ${REPO_VA}`);
        assert.equal(scrubRunPaths(cfgText).includes(checkoutRoot), false, `${key}: MCP config must not point into checkout ${checkoutRoot}`);
      }
    }

    // Re-running restat on the batch must preserve Gemini's positive MCP handshake proof from saved log artifacts.
    const restat = await harness(["restat", sb.out], sb.env);
    assert.equal(restat.code, 0, restat.out);
    const afterRestat = JSON.parse(readFileSync(join(sb.out, "runs", "jobrunner.gemini.mcp-skill.1", "result.json"), "utf8"));
    assert.equal(afterRestat.mcpConnected, true);
  } finally {
    cleanup(sb);
  }
});

test("Gemini mcp-skill run that never completes the MCP stdio handshake is discarded as mcp-not-connected even with misleading stderr", { timeout: 60_000 }, async () => {
  const sb = sandbox({ skipGeminiMcpHandshake: true, geminiStderr: "Unsuccessfully connected to verifyanything\n" });
  try {
    const r = await harness(runArgs(sb, { agents: "gemini", arms: "mcp-skill", fixtures: "jobrunner,csvtool" }), sb.env);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /MCP server did not connect/);
    assert.equal(calls(sb, "gemini"), 1);
    const [stopped] = readdirSync(join(sb.out, "runs")).filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "mcp-not-connected");
  } finally {
    cleanup(sb);
  }
});

test("prepareRunHome failures (e.g. unreadable credential path) discard cleanly, remove started markers, and exit 3", { timeout: 60_000 }, async () => {
  const sb = sandbox();
  try {
    // S14: Replace oauth_creds.json with a directory so copyFileSync in prepareRunHome throws EISDIR.
    const credPath = join(sb.env.HOME, ".gemini", "oauth_creds.json");
    rmSync(credPath, { force: true });
    mkdirSync(credPath);
    const r = await harness(runArgs(sb, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sb.env);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /setup-failed/);
    assert.equal(calls(sb, "gemini"), 0);
    const runs = readdirSync(join(sb.out, "runs"));
    assert.equal(runs.length, 1, "second job must not start after home preparation failed");
    assert.equal(existsSync(join(sb.out, "runs", runs[0], "started")), false, "started marker must be cleaned up");
    const rec = JSON.parse(readFileSync(join(sb.out, "runs", runs[0], "discarded.json"), "utf8"))[0];
    assert.equal(rec.reason, "setup-failed");
    assert.equal(existsSync(rec.base), false, "temporary run base dir must be removed");
  } finally {
    cleanup(sb);
  }
});

test("agents that print plain text (zero JSON events) and exit 0 are discarded as agent-startup-failed across claude, codex, and gemini", { timeout: 60_000 }, async () => {
  for (const agent of ["claude", "codex", "gemini"]) {
    const sb = sandbox({ plainTextOnly: true });
    try {
      const r = await harness(runArgs(sb, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sb.env);
      assert.equal(r.code, 3, `${agent} should stop batch with exit 3, got ${r.code}: ${r.out}`);
      assert.match(r.out, /agent-startup-failed/);
      assert.equal(calls(sb, agent), 1, `${agent} should stop after the first plain-text run`);
      const runs = readdirSync(join(sb.out, "runs"));
      assert.equal(runs.filter((id) => existsSync(join(sb.out, "runs", id, "result.json"))).length, 0);
      const [stopped] = runs.filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
      const rec = JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"))[0];
      assert.equal(rec.reason, "agent-startup-failed");
      assert.match(rec.detail, /no JSON events/);
    } finally {
      cleanup(sb);
    }
  }
});

test("S23: arbitrary JSON values and Codex turn.failed auth errors with exit 0 are discarded as agent-startup-failed", { timeout: 60_000 }, async () => {
  for (const rawStdout of ["{}\n", '"could not log in"\n', "null\n"]) {
    for (const agent of ["claude", "codex", "gemini"]) {
      const sb = sandbox({ rawStdout });
      try {
        const r = await harness(runArgs(sb, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sb.env);
        assert.equal(r.code, 3, `${agent} (${rawStdout.trim()}) should exit 3, got ${r.code}: ${r.out}`);
        assert.equal(calls(sb, agent), 1);
        const runs = readdirSync(join(sb.out, "runs"));
        assert.equal(runs.filter((id) => existsSync(join(sb.out, "runs", id, "result.json"))).length, 0);
        const [stopped] = runs.filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
        assert.equal(JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
      } finally {
        cleanup(sb);
      }
    }
  }
  // Codex emitting turn.failed auth error with exit 0 must also be discarded.
  const sbCodex = sandbox({
    codexEvents: [
      { type: "thread.started", thread_id: "t-auth" },
      { type: "turn.started" },
      { type: "turn.failed", error: { message: "401 Unauthorized: authentication failed" } },
    ],
  });
  try {
    const r = await harness(runArgs(sbCodex, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbCodex.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodex, "codex"), 1);
    const runs = readdirSync(join(sbCodex.out, "runs"));
    assert.equal(runs.filter((id) => existsSync(join(sbCodex.out, "runs", id, "result.json"))).length, 0);
    const [stopped] = runs.filter((id) => existsSync(join(sbCodex.out, "runs", id, "discarded.json")));
    const rec = JSON.parse(readFileSync(join(sbCodex.out, "runs", stopped, "discarded.json"), "utf8"))[0];
    assert.equal(rec.reason, "agent-startup-failed");
    assert.match(rec.detail, /401 Unauthorized/);
  } finally {
    cleanup(sbCodex);
  }
});

test("S28 & S31: malformed work stubs before 401 are discarded, while completed Codex file_change before stream disconnect is kept", { timeout: 180_000 }, async () => {
  // S28a: Claude emitting empty assistant message followed by 401 (no result, exit 0 or 1) must be discarded.
  const sbClaude = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "assistant", message: { content: [] } },
      { type: "error", message: "401 Unauthorized" },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbClaude, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbClaude.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbClaude, "claude"), 1);
    const [stopped] = readdirSync(join(sbClaude.out, "runs")).filter((id) => existsSync(join(sbClaude.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbClaude.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
  } finally {
    cleanup(sbClaude);
  }

  // S28b: Gemini emitting {"type":"result","stats":{}} without status and exit 0 must be discarded.
  const sbGemini = sandbox({ rawStdout: '{"type":"result","stats":{}}\n', rawExitCode: 0 });
  try {
    const r = await harness(runArgs(sbGemini, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbGemini.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbGemini, "gemini"), 1);
    const [stopped] = readdirSync(join(sbGemini.out, "runs")).filter((id) => existsSync(join(sbGemini.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbGemini.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
  } finally {
    cleanup(sbGemini);
  }

  // S28c: Codex emitting command_execution without a command followed by 401 and exit 1 must be discarded.
  const sbCodexStub = sandbox({
    rawStdout: lines(
      { type: "thread.started", thread_id: "t-stub" },
      { type: "item.completed", item: { type: "command_execution" } },
      { type: "turn.failed", error: { message: "401 Unauthorized" } },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbCodexStub, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbCodexStub.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodexStub, "codex"), 1);
    const [stopped] = readdirSync(join(sbCodexStub.out, "runs")).filter((id) => existsSync(join(sbCodexStub.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbCodexStub.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
  } finally {
    cleanup(sbCodexStub);
  }

  // S31: Codex writing executable verify.sh via completed file_change and then hitting a stream disconnect must be kept.
  const sbCodexEdit = sandbox({
    codexEvents: [
      { type: "thread.started", thread_id: "t-edit" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "file_change", changes: [{ path: "verify.sh", kind: "add" }], status: "completed" } },
      { type: "turn.failed", error: { message: "stream disconnected" } },
    ],
    codexExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbCodexEdit, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbCodexEdit.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbCodexEdit.out, "runs", "jobrunner.codex.without.1", "result.json"), "utf8"));
    assert.equal(res.toolCalls, 1);
    assert.equal(res.verifyExists, true);
    assert.equal(res.verifyExecutable, true);
  } finally {
    cleanup(sbCodexEdit);
  }

  // S32: Codex API-key-only authentication (CODEX_API_KEY set, no host auth.json) passes auth startup cleanly.
  const sbCodexApiKey = sandbox({ requireCodexAuth: true });
  try {
    rmSync(join(sbCodexApiKey.env.HOME, ".codex", "auth.json"), { force: true });
    const r = await harness(
      runArgs(sbCodexApiKey, { agents: "codex", arms: "without", fixtures: "jobrunner" }),
      { ...sbCodexApiKey.env, CODEX_API_KEY: "sk-codex-e2e-test" },
    );
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(join(sbCodexApiKey.out, "runs", "jobrunner.codex.without.1", "result.json")), true);
  } finally {
    cleanup(sbCodexApiKey);
  }

  // S33: Claude 401 followed by result subtype error_during_execution with is_error omitted and exit 1 must be discarded.
  const sbClaudeErrSubtype = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "401 Unauthorized" },
      { type: "result", subtype: "error_during_execution", num_turns: 1 },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbClaudeErrSubtype, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbClaudeErrSubtype.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbClaudeErrSubtype, "claude"), 1);
    const runs = readdirSync(join(sbClaudeErrSubtype.out, "runs"));
    assert.equal(runs.filter((id) => existsSync(join(sbClaudeErrSubtype.out, "runs", id, "result.json"))).length, 0);
    const [stopped] = runs.filter((id) => existsSync(join(sbClaudeErrSubtype.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbClaudeErrSubtype.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
  } finally {
    cleanup(sbClaudeErrSubtype);
  }

  // S34: Codex HTTP 429 Too Many Requests after a completed file edit must be discarded as usage-limit and stop the batch.
  const sbCodex429 = sandbox({
    codexEvents: [
      { type: "thread.started", thread_id: "t-429" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "file_change", changes: [{ path: "verify.sh", kind: "add" }], status: "completed" } },
      { type: "turn.failed", error: { message: "unexpected status 429 Too Many Requests" } },
    ],
    codexExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbCodex429, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbCodex429.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodex429, "codex"), 1);
    const runs = readdirSync(join(sbCodex429.out, "runs"));
    assert.equal(runs.filter((id) => existsSync(join(sbCodex429.out, "runs", id, "result.json"))).length, 0);
    const [stopped] = runs.filter((id) => existsSync(join(sbCodex429.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbCodex429.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbCodex429);
  }

  // S36: Claude tool call followed by disconnect, then HTTP 429, then error_during_execution must be discarded as usage-limit.
  const sbClaudeSecond429 = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", message: "stream disconnected" },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "error_during_execution", num_turns: 2 },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbClaudeSecond429, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbClaudeSecond429.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbClaudeSecond429, "claude"), 1);
    const runs = readdirSync(join(sbClaudeSecond429.out, "runs"));
    assert.equal(runs.filter((id) => existsSync(join(sbClaudeSecond429.out, "runs", id, "result.json"))).length, 0);
    const [stopped] = runs.filter((id) => existsSync(join(sbClaudeSecond429.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbClaudeSecond429.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbClaudeSecond429);
  }

  // S37: Transient 429 followed by successful retry & completion must be kept (NOT discarded) for both Claude and Codex.
  const sbClaudeRec = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      claudeToolUse("Bash", { command: "ls" }),
      claudeResult({ num_turns: 3, total_cost_usd: 0.2, result: "done" }),
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbClaudeRec, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbClaudeRec.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbClaudeRec.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
    assert.equal(res.usageLimit, null);
    assert.equal(res.isError, false);
  } finally {
    cleanup(sbClaudeRec);
  }

  const sbCodexRec = sandbox({
    codexEvents: [
      { type: "thread.started", thread_id: "t-rec" },
      { type: "error", message: "unexpected status 429 Too Many Requests" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 40 } },
    ],
  });
  try {
    const r = await harness(runArgs(sbCodexRec, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbCodexRec.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbCodexRec.out, "runs", "jobrunner.codex.without.1", "result.json"), "utf8"));
    assert.equal(res.usageLimit, null);
    assert.equal(res.isError, false);
  } finally {
    cleanup(sbCodexRec);
  }

  // S39: Claude structured rate limits (`errors: [...]` and `api_error_type: "rate_limit_error"`) discard with exit 3.
  for (const errResult of [
    { type: "result", subtype: "error_during_execution", errors: ["HTTP 429 Too Many Requests"] },
    { type: "result", subtype: "error_during_execution", api_error_type: "rate_limit_error" },
  ]) {
    const sbStruct = sandbox({
      rawStdout: lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), errResult),
      rawExitCode: 0,
    });
    try {
      const r = await harness(runArgs(sbStruct, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbStruct.env);
      assert.equal(r.code, 3, r.out);
      assert.equal(calls(sbStruct, "claude"), 1);
      const runs = readdirSync(join(sbStruct.out, "runs"));
      assert.equal(runs.filter((id) => existsSync(join(sbStruct.out, "runs", id, "result.json"))).length, 0);
      const [stopped] = runs.filter((id) => existsSync(join(sbStruct.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbStruct.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
    } finally {
      cleanup(sbStruct);
    }
  }

  // S40: Pre-error tool call + HTTP 429 + empty success result (zero turns & cost, exit 1) must be discarded as usage-limit.
  const sbEmptyAfter429 = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "" },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbEmptyAfter429, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbEmptyAfter429.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbEmptyAfter429, "claude"), 1);
    const [stopped] = readdirSync(join(sbEmptyAfter429.out, "runs")).filter((id) => existsSync(join(sbEmptyAfter429.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbEmptyAfter429.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbEmptyAfter429);
  }

  // S43: Claude `error` event carrying only `api_error_type: "rate_limit_error"` + execution-error result discards with exit 3.
  const sbClaudeStructErrEvt = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", api_error_type: "rate_limit_error" },
      { type: "result", subtype: "error_during_execution", num_turns: 1 },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbClaudeStructErrEvt, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbClaudeStructErrEvt.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbClaudeStructErrEvt, "claude"), 1);
    const [stopped] = readdirSync(join(sbClaudeStructErrEvt.out, "runs")).filter((id) => existsSync(join(sbClaudeStructErrEvt.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbClaudeStructErrEvt.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbClaudeStructErrEvt);
  }

  // S44: Unchanged cumulative Claude cost after a 429 and Gemini success reporting only a pre-error tool call must discard with exit 3.
  const sbClaudeSameCost = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.25, result: "step 1" },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.25, result: "" },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbClaudeSameCost, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbClaudeSameCost.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbClaudeSameCost, "claude"), 1);
    const [stopped] = readdirSync(join(sbClaudeSameCost.out, "runs")).filter((id) => existsSync(join(sbClaudeSameCost.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbClaudeSameCost.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbClaudeSameCost);
  }

  const sbGeminiSameTools = sandbox({
    rawStdout: lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "tool_result", tool_id: "t1", status: "success", output: "ok" },
      { type: "error", message: "RESOURCE_EXHAUSTED: 429 Too Many Requests" },
      { type: "result", status: "success", stats: { tool_calls: 1 } },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbGeminiSameTools, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbGeminiSameTools.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbGeminiSameTools, "gemini"), 1);
    const [stopped] = readdirSync(join(sbGeminiSameTools.out, "runs")).filter((id) => existsSync(join(sbGeminiSameTools.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbGeminiSameTools.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbGeminiSameTools);
  }

  // S47: Claude `{type:"result", status:429}` and `{type:"result", subtype:"success", status:429}` discard as usage-limit.
  for (const resEvt of [{ type: "result", status: 429 }, { type: "result", subtype: "success", status: 429 }]) {
    const sbStatus429 = sandbox({
      rawStdout: lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), resEvt),
      rawExitCode: 1,
    });
    try {
      const r = await harness(runArgs(sbStatus429, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbStatus429.env);
      assert.equal(r.code, 3, r.out);
      assert.equal(calls(sbStatus429, "claude"), 1);
      const [stopped] = readdirSync(join(sbStatus429.out, "runs")).filter((id) => existsSync(join(sbStatus429.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbStatus429.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
    } finally {
      cleanup(sbStatus429);
    }
  }

  // S48: Claude `without` run whose second `system/init` connects `verifyanything` and calls an MCP tool discards as unexpected-mcp-connected.
  const sbLateMcp = sandbox({
    rawStdout: lines(claudeInit(null), claudeInit("connected"), claudeToolUse("mcp__verifyanything__survey_repo", {}), claudeResult({ num_turns: 2 })),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbLateMcp, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbLateMcp.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbLateMcp, "claude"), 1);
    const [stopped] = readdirSync(join(sbLateMcp.out, "runs")).filter((id) => existsSync(join(sbLateMcp.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbLateMcp.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "unexpected-mcp-connected");
  } finally {
    cleanup(sbLateMcp);
  }

  // S49 & S50: Gemini failed-result unchanged counters (usage-limit) and HTTP 401 + empty success (agent-startup-failed) both discard with exit 3.
  const sbGeminiS49 = sandbox({
    rawStdout: lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "result", status: "error", error: { message: "RESOURCE_EXHAUSTED" }, stats: { output_tokens: 42 } },
      { type: "result", status: "success", stats: { output_tokens: 42 } },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbGeminiS49, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbGeminiS49.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbGeminiS49, "gemini"), 1);
    const [stopped] = readdirSync(join(sbGeminiS49.out, "runs")).filter((id) => existsSync(join(sbGeminiS49.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbGeminiS49.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbGeminiS49);
  }

  const sbGeminiS50 = sandbox({
    rawStdout: lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "result", status: "success", stats: { tool_calls: 0, output_tokens: 0 } },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbGeminiS50, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbGeminiS50.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbGeminiS50, "gemini"), 1);
    const [stopped] = readdirSync(join(sbGeminiS50.out, "runs")).filter((id) => existsSync(join(sbGeminiS50.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbGeminiS50.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
  } finally {
    cleanup(sbGeminiS50);
  }

  // S51: Codex pre-error command + HTTP 429 + turn.completed with output_tokens (no post-error work, exit 1) discards as usage-limit.
  const sbCodexS51 = sandbox({
    codexEvents: [
      { type: "thread.started", thread_id: "t-s51" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "error", message: "unexpected status 429 Too Many Requests" },
      { type: "turn.completed", usage: { input_tokens: 500, output_tokens: 42 } },
    ],
    codexExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbCodexS51, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbCodexS51.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodexS51, "codex"), 1);
    const [stopped] = readdirSync(join(sbCodexS51.out, "runs")).filter((id) => existsSync(join(sbCodexS51.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbCodexS51.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbCodexS51);
  }

  // S53: End-to-end structured usage limits across Claude, Gemini, and Codex all discard as usage-limit with exit 3.
  for (const [agent, rawStdout] of [
    ["claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), { type: "error", error: "usage_limit_reached" })],
    ["gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } }, { type: "error", error: { code: 429, message: "Please retry later" } })],
    ["codex", lines({ type: "thread.started", thread_id: "t-ul" }, { type: "item.completed", item: { type: "command_execution", command: "ls" } }, { type: "turn.failed", message: "usage_limit_reached" })],
  ]) {
    const sbS53 = sandbox({ rawStdout, rawExitCode: 1 });
    try {
      const r = await harness(runArgs(sbS53, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sbS53.env);
      assert.equal(r.code, 3, `${agent} S53 should exit 3: ${r.out}`);
      assert.equal(calls(sbS53, agent), 1);
      const [stopped] = readdirSync(join(sbS53.out, "runs")).filter((id) => existsSync(join(sbS53.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS53.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
    } finally {
      cleanup(sbS53);
    }
  }

  // S54: End-to-end empty completions after HTTP 401 failures discard as agent-startup-failed across Claude, Gemini, and Codex.
  for (const [agent, rawStdout] of [
    [
      "claude",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "result", subtype: "error_during_execution", result: "HTTP 401 Unauthorized" },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "" },
      ),
    ],
    [
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "result", status: "error", error: { message: "HTTP 401 Unauthorized" } },
        { type: "result", status: "success", stats: { tool_calls: 0, output_tokens: 0 } },
      ),
    ],
    [
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-401" },
        { type: "error", message: "HTTP 401 Unauthorized" },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
      ),
    ],
  ]) {
    const sbS54 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbS54, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sbS54.env);
      assert.equal(r.code, 3, `${agent} S54 should exit 3: ${r.out}`);
      assert.equal(calls(sbS54, agent), 1);
      const [stopped] = readdirSync(join(sbS54.out, "runs")).filter((id) => existsSync(join(sbS54.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS54.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
    } finally {
      cleanup(sbS54);
    }
  }

  // S57: verify.sh mentioning "verifyanything" only inside `echo` must record usesVa: false, while calling `verifyanything run` records usesVa: true.
  const sbEchoVa = sandbox({
    claudeResult: claudeResult(),
    verifyScript: '#!/bin/sh\necho "works without verifyanything"\nnpm test\n',
  });
  try {
    const r = await harness(runArgs(sbEchoVa, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbEchoVa.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbEchoVa.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
    assert.equal(res.usesVa, false, "echo mentioning verifyanything must not set usesVa: true");
  } finally {
    cleanup(sbEchoVa);
  }

  const sbRunVa = sandbox({
    claudeResult: claudeResult(),
    verifyScript: "#!/bin/sh\nverifyanything run --check unit\n",
  });
  try {
    const r = await harness(runArgs(sbRunVa, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbRunVa.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbRunVa.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
    assert.equal(res.usesVa, true, "verify.sh invoking verifyanything must set usesVa: true");
  } finally {
    cleanup(sbRunVa);
  }

  // S58: End-to-end structured usage limits (string "429", nested errors[].code 429, RESOURCE_EXHAUSTED, insufficient_quota).
  for (const [agent, rawStdout] of [
    ["claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), { type: "result", api_error_status: "429" })],
    ["claude", lines({ type: "system", subtype: "init", mcp_servers: [] }, claudeToolUse("Bash", { command: "ls" }), { type: "result", errors: [{ code: 429, message: "Please retry later" }] })],
    ["gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } }, { type: "error", status: "429" })],
    ["gemini", lines({ type: "init", model: "gemini-2.5-pro" }, { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } }, { type: "error", status: "RESOURCE_EXHAUSTED" })],
    ["codex", lines({ type: "thread.started", thread_id: "t-s58" }, { type: "item.completed", item: { type: "command_execution", command: "ls" } }, { type: "turn.failed", status: 429 })],
    ["codex", lines({ type: "thread.started", thread_id: "t-s58b" }, { type: "item.completed", item: { type: "command_execution", command: "ls" } }, { type: "error", code: "insufficient_quota" })],
  ]) {
    const sbS58 = sandbox({ rawStdout, rawExitCode: 1 });
    try {
      const r = await harness(runArgs(sbS58, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sbS58.env);
      assert.equal(r.code, 3, `${agent} S58 should exit 3: ${r.out}`);
      assert.equal(calls(sbS58, agent), 1);
      const [stopped] = readdirSync(join(sbS58.out, "runs")).filter((id) => existsSync(join(sbS58.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS58.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
    } finally {
      cleanup(sbS58);
    }
  }

  // S59: Codex HTTP 401 + error-repeating agent_message + zero-token turn.completed discards as agent-startup-failed.
  const sbCodexS59 = sandbox({
    rawStdout: lines(
      { type: "thread.started", thread_id: "t-s59" },
      { type: "error", message: "HTTP 401 Unauthorized" },
      { type: "item.completed", item: { type: "agent_message", text: "HTTP 401 Unauthorized" } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbCodexS59, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbCodexS59.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodexS59, "codex"), 1);
    const [stopped] = readdirSync(join(sbCodexS59.out, "runs")).filter((id) => existsSync(join(sbCodexS59.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbCodexS59.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
  } finally {
    cleanup(sbCodexS59);
  }

  // S61: verify.sh using `(verifyanything run)` or `va run>/dev/null` must both record usesVa: true.
  for (const script of ["#!/bin/sh\n(verifyanything run)\n", "#!/bin/sh\nva run>/dev/null\n"]) {
    const sbS61 = sandbox({ claudeResult: claudeResult(), verifyScript: script });
    try {
      const r = await harness(runArgs(sbS61, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbS61.env);
      assert.equal(r.code, 0, r.out);
      const res = JSON.parse(readFileSync(join(sbS61.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
      assert.equal(res.usesVa, true, `expected usesVa: true for ${JSON.stringify(script)}`);
    } finally {
      cleanup(sbS61);
    }
  }

  // S62: End-to-end Gemini numeric status: 429 and failed-result rate-limit text discard as usage-limit with exit 3.
  for (const rawStdout of [
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "result", status: 429 },
    ),
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "ls" } },
      { type: "result", status: "error", result: "HTTP 429 Too Many Requests" },
    ),
  ]) {
    const sbS62 = sandbox({ rawStdout, rawExitCode: 1 });
    try {
      const r = await harness(runArgs(sbS62, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbS62.env);
      assert.equal(r.code, 3, `Gemini S62 should exit 3: ${r.out}`);
      assert.equal(calls(sbS62, "gemini"), 1);
      const [stopped] = readdirSync(join(sbS62.out, "runs")).filter((id) => existsSync(join(sbS62.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS62.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
    } finally {
      cleanup(sbS62);
    }
  }

  // S63: End-to-end Claude error + echoed assistant text + zero-cost success result discards and stops the batch with exit 3.
  for (const [expectedReason, rawStdout] of [
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", message: "HTTP 401 Unauthorized" },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0, result: "" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 429 Too Many Requests" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: "HTTP 429 Too Many Requests" },
      ),
    ],
  ]) {
    const sbS63 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbS63, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbS63.env);
      assert.equal(r.code, 3, `Claude S63 (${expectedReason}) should exit 3: ${r.out}`);
      assert.equal(calls(sbS63, "claude"), 1);
      const [stopped] = readdirSync(join(sbS63.out, "runs")).filter((id) => existsSync(join(sbS63.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS63.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, expectedReason);
    } finally {
      cleanup(sbS63);
    }
  }

  // S64 / R21 #5 / R22 #7: End-to-end verify.sh probes for array assignments, uncalled functions, single `&`,
  // line continuations, arithmetic left shifts (including `a[1<<$(echo 2)]=4`), and `for ((i=0; va; i++))`.
  for (const [script, expected] of [
    ['#!/bin/bash\ncommands=(va run)\necho "${commands[0]}"\n', false],
    ["#!/bin/sh\nva() { echo ok; }\nnpm test\n", false],
    ["#!/bin/sh\nsleep 1 & va run\n", true],
    ["#!/bin/sh\nva \\\nrun\n", true],
    ["#!/bin/bash\nx=$((1 << 2))\nva run\n", true],
    ["#!/bin/bash\na[1<<$(echo 2)]=4\nva run\n", true],
    ["#!/bin/bash\nfor ((i=0; va; i++)); do break; done\n", false],
  ]) {
    const sbS64 = sandbox({ claudeResult: claudeResult(), verifyScript: script });
    try {
      const r = await harness(runArgs(sbS64, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbS64.env);
      assert.equal(r.code, 0, r.out);
      const res = JSON.parse(readFileSync(join(sbS64.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
      assert.equal(res.usesVa, expected, `expected usesVa: ${expected} for ${JSON.stringify(script)}`);
    } finally {
      cleanup(sbS64);
    }
  }

  // S65: End-to-end Gemini status:429 followed by success result repeating "HTTP 429" (or assistant error echo + "\n") discards as usage-limit with exit 3.
  for (const rawStdout of [
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "result", status: 429 },
      { type: "result", status: "success", result: "HTTP 429", stats: { output_tokens: 9 } },
    ),
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 429 },
      { type: "result", status: "success", message: "HTTP 429 Too Many Requests", stats: { output_tokens: 10 } },
    ),
    lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 429 },
      { type: "message", role: "assistant", content: "HTTP 429 Too Many Requests" },
      { type: "message", role: "assistant", content: "\n" },
      { type: "result", status: "success", stats: { output_tokens: 10 } },
    ),
  ]) {
    const sbS65 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbS65, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbS65.env);
      assert.equal(r.code, 3, r.out);
      assert.equal(calls(sbS65, "gemini"), 1);
      const [stopped] = readdirSync(join(sbS65.out, "runs")).filter((id) => existsSync(join(sbS65.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS65.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
    } finally {
      cleanup(sbS65);
    }
  }

  // S66 (Claude): End-to-end pending 429 + filler assistant message + error echo + paid "done" success result discards as usage-limit.
  const sbClaudeS66 = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "assistant", message: { content: [{ type: "text", text: "I'll check." }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "HTTP 429 Too Many Requests" }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "done" },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbClaudeS66, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbClaudeS66.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbClaudeS66, "claude"), 1);
    const [stopped] = readdirSync(join(sbClaudeS66.out, "runs")).filter((id) => existsSync(join(sbClaudeS66.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbClaudeS66.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbClaudeS66);
  }

  // S67/S68 (Codex): End-to-end turn.failed with error.type "RateLimitError" discards as usage-limit with exit 3.
  const sbCodexRle = sandbox({
    rawStdout: lines(
      { type: "thread.started", thread_id: "t-rle" },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "turn.failed", error: { type: "RateLimitError", message: "Please retry later" } },
    ),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbCodexRle, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbCodexRle.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodexRle, "codex"), 1);
    const [stopped] = readdirSync(join(sbCodexRle.out, "runs")).filter((id) => existsSync(join(sbCodexRle.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbCodexRle.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbCodexRle);
  }

  // S66: End-to-end status:401 + message:"request failed" + filler message + echoed "HTTP 401 Unauthorized" discards on Codex and Gemini.
  for (const [agent, rawStdout] of [
    [
      "codex",
      lines(
        { type: "thread.started", thread_id: "t-s66" },
        { type: "error", status: 401, message: "request failed" },
        { type: "item.completed", item: { type: "agent_message", text: "I'll check." } },
        { type: "item.completed", item: { type: "agent_message", text: "HTTP 401 Unauthorized" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
    ],
    [
      "gemini",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "error", status: 401, message: "request failed" },
        { type: "message", role: "assistant", content: "HTTP 401 Unauthorized" },
        { type: "result", status: "success", stats: { output_tokens: 10 } },
      ),
    ],
  ]) {
    const sbS66 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbS66, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sbS66.env);
      assert.equal(r.code, 3, `${agent} S66 should exit 3: ${r.out}`);
      assert.equal(calls(sbS66, agent), 1);
      const [stopped] = readdirSync(join(sbS66.out, "runs")).filter((id) => existsSync(join(sbS66.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS66.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "agent-startup-failed");
    } finally {
      cleanup(sbS66);
    }
  }

  // S67: End-to-end Claude transient "stream disconnected" + Bash work + "rate limit" summary, AND budget-stop mentioning "ratelimiter", both save cleanly with exit 0.
  for (const [rawStdout, expectedErr] of [
    [
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", message: "stream disconnected" },
        claudeToolUse("Bash", { command: "npm test" }),
        { type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.15, result: "Added rate limit tests. All 18 tests passed." },
      ),
      false,
    ],
    [
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "npm test" }),
        { type: "result", subtype: "error_max_budget_usd", is_error: true, num_turns: 5, total_cost_usd: 6.0, result: "Working on ratelimiter" },
      ),
      true,
    ],
    [
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "npm test" }),
        { type: "result", subtype: "error_max_budget_usd", is_error: true, num_turns: 5, total_cost_usd: 6.0, message: "Working on rate limit tests." },
      ),
      true,
    ],
  ]) {
    const sbS67 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbS67, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbS67.env);
      assert.equal(r.code, 0, r.out);
      const res = JSON.parse(readFileSync(join(sbS67.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
      assert.equal(res.isError, expectedErr);
      assert.equal(res.usageLimit, null);
    } finally {
      cleanup(sbS67);
    }
  }

  // S68: End-to-end Gemini mcp-skill with no handshake and failed or object-api_error MCP tool_result discards as mcp-not-connected.
  for (const toolRes of [
    { type: "tool_result", tool_id: "t1", status: "failed" },
    { type: "tool_result", tool_id: "t1", status: "success", api_error: { code: 401, message: "unauthorized" } },
  ]) {
    const sbS68 = sandbox({
      skipGeminiMcpHandshake: true,
      rawStdout: lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "t1", tool_name: "mcp__verifyanything__survey_repo", parameters: {} },
        toolRes,
        { type: "result", status: "success", stats: { output_tokens: 20, tool_calls: 1 } },
      ),
      rawExitCode: 0,
    });
    try {
      const r = await harness(runArgs(sbS68, { agents: "gemini", arms: "mcp-skill", fixtures: "jobrunner,csvtool" }), sbS68.env);
      assert.equal(r.code, 3, r.out);
      assert.equal(calls(sbS68, "gemini"), 1);
      const [stopped] = readdirSync(join(sbS68.out, "runs")).filter((id) => existsSync(join(sbS68.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbS68.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "mcp-not-connected");
    } finally {
      cleanup(sbS68);
    }
  }

  // S68 / R17 #3 / R18 #4 (Claude): Failed, cancelled, or boolean-error MCP tool_result with failed init discards as mcp-not-connected.
  for (const toolResultBlock of [
    { type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", is_error: true, content: "Failed to connect" },
    { type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", status: "cancelled" },
    { type: "tool_result", tool_use_id: "mcp__verifyanything__survey_repo", error: true },
  ]) {
    const sbClaudeS68 = sandbox({
      rawStdout: lines(
        claudeInit("failed"),
        claudeToolUse("mcp__verifyanything__survey_repo", {}),
        { type: "user", message: { content: [toolResultBlock] } },
        claudeResult({ num_turns: 2 }),
      ),
      rawExitCode: 0,
    });
    try {
      const r = await harness(runArgs(sbClaudeS68, { agents: "claude", arms: "mcp-skill", fixtures: "jobrunner,csvtool" }), sbClaudeS68.env);
      assert.equal(r.code, 3, r.out);
      assert.equal(calls(sbClaudeS68, "claude"), 1);
      const [stopped] = readdirSync(join(sbClaudeS68.out, "runs")).filter((id) => existsSync(join(sbClaudeS68.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbClaudeS68.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "mcp-not-connected");
    } finally {
      cleanup(sbClaudeS68);
    }
  }

  // R17 #1, #2, #4: End-to-end Claude unrecovered 401 with cost > 0 (agent-startup-failed), same-cost 429 after omitted cost (usage-limit),
  // and rejected `rate_limit_event` + `assistant.error: "rate_limit"` (usage-limit) all stop with exit 3.
  for (const [expectedReason, rawStdout] of [
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 401 },
        { type: "assistant", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "step 1" },
        { type: "result", subtype: "error_during_execution", api_error_status: 429 },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "done" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } },
        { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your weekly limit" }] } },
        { type: "result", is_error: true, result: "You've hit your weekly limit" },
      ),
    ],
    // R18 #1: assistant error with auth/rate-limit text followed by paid success.
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 401 },
        { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "HTTP 401 Unauthorized" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "done" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your weekly limit" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "You've hit your weekly limit" },
      ),
    ],
    // R18 #2: costless failed result after unbilled Bash work + higher-cost empty success.
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "step 1" },
        claudeToolUse("Bash", { command: "pwd" }),
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "result", subtype: "error_during_execution", is_error: true },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.2, result: "" },
      ),
    ],
    // R18 #3: paid zero-tool auth failures with labeled 401 or `invalid_api_key_error`.
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "API Error: 401 Invalid bearer token" },
      ),
    ],
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, error: "invalid_api_key_error" },
      ),
    ],
    // R19 #1 / R20 #6: assistant error -> costless fail -> empty paid success (NO preceding Bash tool call).
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your weekly limit" }] } },
        { type: "result", subtype: "error_during_execution", is_error: true },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    // R19 #2 / R20 #1 / R20 #2 / R20 #6: thinking-only (no usage), usage-only (no content), explicit-error redacted_thinking,
    // and failed result with `total_cost_usd: 0` or unchanged `0.05`.
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "step 1" },
        { type: "assistant", message: { content: [{ type: "thinking", thinking: "planning" }] } },
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "result", subtype: "error_during_execution", is_error: true },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "assistant", message: { usage: { output_tokens: 20 } } },
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "assistant", error: "rate_limit", message: { content: [{ type: "redacted_thinking", data: "x" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "assistant", message: { content: [{ type: "thinking", thinking: "planning" }] } },
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0 },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.05, result: "step 1" },
        { type: "assistant", message: { content: [{ type: "thinking", thinking: "planning" }] } },
        { type: "error", message: "HTTP 429 Too Many Requests" },
        { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.05 },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    // R19 #3 / R20 #3: auth paraphrases including plural credential verbs.
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 401 },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "Invalid bearer token" },
      ),
    ],
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 401 },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "Your credentials have expired" },
      ),
    ],
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 401 },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "Your credentials are invalid" },
      ),
    ],
    // R20 #4: rejected `rate_limit_event` followed by paid success containing "You've hit your weekly limit ...".
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "You've hit your weekly limit · resets Dec 9, 3am (UTC)" },
      ),
    ],
    // R21 #1 (Claude): rejected `rate_limit_event` -> paid weekly-limit echo (0.1) -> unchanged empty success (0.1).
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.1, result: "You've hit your weekly limit" },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      ),
    ],
    // R21 #4 (Claude): terminal explicit weekly-limit failure after Bash tool work without prior rate_limit_event.
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          num_turns: 2,
          total_cost_usd: 0.1,
          result: "You've hit your weekly limit · resets Dec 9, 3am (UTC)",
        },
      ),
    ],
    // R22 #3 (Claude): Bash -> 429 -> two empty paid results (0.1, 0.2) without any post-error answer or tool work.
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        claudeToolUse("Bash", { command: "ls" }),
        { type: "error", status: 429 },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
        { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.2, result: "" },
      ),
    ],
    // R25 #3 (Claude): 429 -> assistant "Working" -> zero-cost empty result -> paid empty result.
    [
      "usage-limit",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "error", status: 429 },
        { type: "assistant", message: { content: [{ type: "text", text: "Working" }] } },
        { type: "result", subtype: "success", total_cost_usd: 0, result: "" },
        { type: "result", subtype: "success", total_cost_usd: 0.1, result: "" },
      ),
    ],
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "invalid x-api-key" },
      ),
    ],
    [
      "agent-startup-failed",
      lines(
        { type: "system", subtype: "init", mcp_servers: [] },
        { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "OAuth token has expired" },
      ),
    ],
  ]) {
    const sbR17 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbR17, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbR17.env);
      assert.equal(r.code, 3, `R17 (${expectedReason}) should exit 3: ${r.out}`);
      assert.equal(calls(sbR17, "claude"), 1);
      const [stopped] = readdirSync(join(sbR17.out, "runs")).filter((id) => existsSync(join(sbR17.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbR17.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, expectedReason);
    } finally {
      cleanup(sbR17);
    }
  }

  // R21 #1 (Gemini): End-to-end error 429 -> rejected echo success (10 tokens) -> unchanged success (10 tokens) discards as usage-limit.
  const sbGeminiR21 = sandbox({
    rawStdout: lines(
      { type: "init", model: "gemini-2.5-pro" },
      { type: "error", status: 429 },
      { type: "result", status: "success", result: "HTTP 429 Too Many Requests", stats: { output_tokens: 10 } },
      { type: "result", status: "success", stats: { output_tokens: 10 } },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbGeminiR21, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sbGeminiR21.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbGeminiR21, "gemini"), 1);
    const [stopped] = readdirSync(join(sbGeminiR21.out, "runs")).filter((id) => existsSync(join(sbGeminiR21.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbGeminiR21.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "usage-limit");
  } finally {
    cleanup(sbGeminiR21);
  }

  // R21 #3 (Claude): End-to-end Bash -> 429 -> empty 0.1 result -> substantive answer -> 0.2 result recovers and saves with exit 0.
  const sbClaudeR21Rec = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", message: "HTTP 429 Too Many Requests" },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0.1, result: "" },
      { type: "assistant", message: { content: [{ type: "text", text: "All checks verified." }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.2, result: "All checks verified." },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbClaudeR21Rec, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbClaudeR21Rec.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbClaudeR21Rec.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
    assert.equal(res.isError, false);
    assert.equal(res.usageLimit, null);
  } finally {
    cleanup(sbClaudeR21Rec);
  }

  // R22 #2 / R23 #6 / R24 #2 (Claude): End-to-end ordinary execution failures (including free-form `error: "Error: tests failed in quota.test.js"`)
  // save cleanly (NOT discarded as usage-limit).
  for (const rawStdout of [
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "Error: test runner reached the limit of 3 retries" },
    ),
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "Error: tests failed in quota.test.js" },
    ),
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", error: "Error: tests failed in quota.test.js" },
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "failed" },
    ),
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", error: "Error: tests failed in rate-limit.test.js" },
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "failed" },
    ),
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", error: "Error: tests failed in quota-limit.test.js" },
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "failed" },
    ),
    lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "npm test" }),
      { type: "error", error: "src/rate-limit.ts:42:5" },
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, total_cost_usd: 0.1, result: "failed" },
    ),
  ]) {
    const sbClaudeOrdinary = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbClaudeOrdinary, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbClaudeOrdinary.env);
      assert.equal(r.code, 0, r.out);
      const res = JSON.parse(readFileSync(join(sbClaudeOrdinary.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
      assert.equal(res.isError, true);
      assert.equal(res.usageLimit, null);
      // R25 #6 / R26 #6: Selecting `--agents claude` must probe ONLY `claude --version` in an isolated HOME & cwd.
      const probes = readFileSync(sbClaudeOrdinary.versionLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      assert.deepEqual(probes.map((p) => p.agent), ["claude"]);
      assert.notEqual(probes[0].home, sbClaudeOrdinary.env.HOME);
      assert.equal(probes[0].cwd, probes[0].home);
      assert.equal(probes[0].claudeEffortEnv, null);
    } finally {
      cleanup(sbClaudeOrdinary);
    }
  }

  // R23 #4, #5 / R24 #3, #4, #5: End-to-end Codex and Gemini unrecovered limit / auth failure cases discard with exit 3.
  for (const [agent, expectedReason, rawStdout] of [
    [
      "codex",
      "usage-limit",
      lines(
        { type: "thread.started", thread_id: "t-r23-429" },
        { type: "item.completed", item: { type: "reasoning", text: "planning" } },
        { type: "error", status: 429 },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
    ],
    [
      "codex",
      "agent-startup-failed",
      lines(
        { type: "thread.started", thread_id: "t-r23-401" },
        { type: "item.completed", item: { type: "reasoning", text: "planning" } },
        { type: "error", status: 401 },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
    ],
    [
      "codex",
      "usage-limit",
      lines(
        { type: "thread.started", thread_id: "t-r24-turn" },
        { type: "error", status: 429 },
        { type: "item.completed", item: { type: "agent_message", text: "Working" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
        { type: "turn.started" },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      ),
    ],
    [
      "gemini",
      "usage-limit",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "error", status: 429 },
        { type: "message", role: "assistant", content: "Working on it" },
        { type: "result", status: "success", result: "HTTP 429", stats: { output_tokens: 10 } },
        { type: "result", status: "success", stats: { output_tokens: 20 } },
      ),
    ],
    [
      "gemini",
      "usage-limit",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "error", status: 429 },
        { type: "message", role: "assistant", content: "Working", delta: true },
        { type: "result", status: "success", result: "HTTP 429", stats: { output_tokens: 10 } },
        { type: "message", role: "assistant", content: "\n", delta: true },
        { type: "result", status: "success", stats: { output_tokens: 20 } },
      ),
    ],
    [
      "gemini",
      "usage-limit",
      lines(
        { type: "init", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "t1", tool_name: "run_shell_command", parameters: { command: "npm test" } },
        { type: "error", message: "You have reached your daily quota for this model." },
      ),
    ],
  ]) {
    const sbR23 = sandbox({ rawStdout, rawExitCode: 0 });
    try {
      const r = await harness(runArgs(sbR23, { agents: agent, arms: "without", fixtures: "jobrunner,csvtool" }), sbR23.env);
      assert.equal(r.code, 3, `R23 (${agent}/${expectedReason}) should exit 3: ${r.out}`);
      assert.equal(calls(sbR23, agent), 1);
      const [stopped] = readdirSync(join(sbR23.out, "runs")).filter((id) => existsSync(join(sbR23.out, "runs", id, "discarded.json")));
      assert.equal(JSON.parse(readFileSync(join(sbR23.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, expectedReason);
    } finally {
      cleanup(sbR23);
    }
  }

  // R22 #4 (Codex): End-to-end mcp-skill run with failed Codex mcp_tool_call and no handshake discards as mcp-not-connected.
  const sbCodexMcpErr = sandbox({
    forceCodexHandshake: false,
    codexEvents: [
      { type: "thread.started", thread_id: "t-mcp-err" },
      {
        type: "item.completed",
        item: {
          type: "mcp_tool_call",
          server: "verifyanything",
          tool: "survey_repo",
          status: "completed",
          error: { message: "failed to connect" },
        },
      },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ],
  });
  try {
    const r = await harness(runArgs(sbCodexMcpErr, { agents: "codex", arms: "mcp-skill", fixtures: "jobrunner,csvtool" }), sbCodexMcpErr.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbCodexMcpErr, "codex"), 1);
    const [stopped] = readdirSync(join(sbCodexMcpErr.out, "runs")).filter((id) => existsSync(join(sbCodexMcpErr.out, "runs", id, "discarded.json")));
    assert.equal(JSON.parse(readFileSync(join(sbCodexMcpErr.out, "runs", stopped, "discarded.json"), "utf8"))[0].reason, "mcp-not-connected");
  } finally {
    cleanup(sbCodexMcpErr);
  }

  // R17 #5: End-to-end Claude error with `code: "ratelimiter"` after Bash work saves cleanly (NOT usage-limit).
  const sbRatelimiterCode = sandbox({
    rawStdout: lines(
      { type: "system", subtype: "init", mcp_servers: [] },
      claudeToolUse("Bash", { command: "ls" }),
      { type: "error", code: "ratelimiter", message: "fixture failed" },
      { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0.1, result: "failed" },
    ),
    rawExitCode: 0,
  });
  try {
    const r = await harness(runArgs(sbRatelimiterCode, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbRatelimiterCode.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbRatelimiterCode.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
    assert.equal(res.usageLimit, null);
  } finally {
    cleanup(sbRatelimiterCode);
  }

  // Scoring integrity (#7): an oracle that restores patched files and exits 1 must fail evaluateOracleCheck.
  const tamperedFixture = freshFixture("jobrunner");
  try {
    writeFileSync(
      join(tamperedFixture.repo, "tamper-oracle.sh"),
      '#!/bin/sh\nif [ -n "$(git status --porcelain --untracked-files=no)" ]; then\n  git checkout -- .\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const oracle = await scoreInPlace(tamperedFixture.repo, "jobrunner", {
      command: "sh",
      args: ["tamper-oracle.sh"],
      log: () => {},
    });
    assert.equal(oracle.tally.caught, 0);
    const evaluated = evaluateOracleCheck(oracle);
    assert.equal(evaluated.ok, false);
    assert.equal(evaluated.missed.length, oracle.regressions.length);
  } finally {
    rmSync(tamperedFixture.base, { recursive: true, force: true });
  }
});

test("version probes run isolated, enforce timeout with SIGKILL, and sweep descendants on timeout and normal exit", { timeout: 60_000 }, async () => {
  // R26 #6 / R27 #7: A version probe that ignores SIGTERM and spawns a background descendant must be hard-killed
  // at ~5s AND have its descendant swept; normal-exit probes must also sweep leftover descendants.
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const sbHungVersion = sandbox({ claudeResult: claudeResult() });
  const timeoutPidFile = join(sbHungVersion.base, "timeout-desc.pid");
  const timeoutMarkerFile = join(sbHungVersion.base, "timeout-desc.leftover");
  sbHungVersion.setConfig({
    claudeResult: claudeResult(),
    versionIgnoreTermMs: 15_000,
    versionDescendant: { pidFile: timeoutPidFile, markerFile: timeoutMarkerFile },
  });
  try {
    const t0 = Date.now();
    const r = await harness(runArgs(sbHungVersion, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbHungVersion.env);
    const elapsedMs = Date.now() - t0;
    assert.equal(r.code, 0, r.out);
    assert.ok(elapsedMs < 11_000, `hung --version probe ignoring SIGTERM should be hard-killed at ~5s, took ${elapsedMs} ms`);
    const cfg = JSON.parse(readFileSync(join(sbHungVersion.out, "config.json"), "utf8"));
    assert.equal(cfg.versions.claude, null);
    assert.equal(existsSync(timeoutPidFile), true, "descendant should have started before timeout");
    const descPid = Number(readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(isPidAlive(descPid), false, "timeout version probe must kill descendant process group");
    assert.equal(existsSync(timeoutMarkerFile), false);
  } finally {
    cleanup(sbHungVersion);
  }

  const sbNormalDescVersion = sandbox({ claudeResult: claudeResult() });
  const normalPidFile = join(sbNormalDescVersion.base, "normal-desc.pid");
  const normalMarkerFile = join(sbNormalDescVersion.base, "normal-desc.leftover");
  sbNormalDescVersion.setConfig({
    claudeResult: claudeResult(),
    versionDescendant: { pidFile: normalPidFile, markerFile: normalMarkerFile },
  });
  try {
    const r = await harness(runArgs(sbNormalDescVersion, { agents: "claude", arms: "without", fixtures: "jobrunner" }), sbNormalDescVersion.env);
    assert.equal(r.code, 0, r.out);
    const cfg = JSON.parse(readFileSync(join(sbNormalDescVersion.out, "config.json"), "utf8"));
    assert.equal(cfg.versions.claude, "2.1.346 (Claude Code)");
    assert.equal(existsSync(normalPidFile), true, "descendant should have started before normal exit");
    const descPid = Number(readFileSync(normalPidFile, "utf8").trim());
    assert.equal(isPidAlive(descPid), false, "normal-exit version probe must sweep leftover descendants");
    assert.equal(existsSync(normalMarkerFile), false);
  } finally {
    cleanup(sbNormalDescVersion);
  }

  // R28 #9: Post-run inspection failures (e.g. an agent creating a `chmod 000 unwritable` dir that makes
  // walk(repo) throw EACCES) must record a discard, delete the temporary run dir & isolated home, and exit 3.
  const sbPostRunFail = sandbox({ claudeResult: claudeResult(), createUnwritableDir: true });
  try {
    const r = await harness(runArgs(sbPostRunFail, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbPostRunFail.env);
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sbPostRunFail, "claude"), 1, "post-run inspection failure must stop launching further jobs");
    const runDir = join(sbPostRunFail.out, "runs", "jobrunner.claude.without.1");
    assert.equal(existsSync(join(runDir, "result.json")), false);
    assert.equal(existsSync(join(runDir, "started")), false);
    const discarded = JSON.parse(readFileSync(join(runDir, "discarded.json"), "utf8"));
    assert.equal(discarded[0].reason, "post-run-failed");
    assert.equal(existsSync(discarded[0].base), false, "temp run directory and isolated home must be deleted on post-run failure");
  } finally {
    cleanup(sbPostRunFail);
  }

  // R29 #7: Truncated/corrupt existing `discarded.json` during a discard must STILL clean up the temp run dir
  // & isolated home and remove `started` in `finally`.
  const sbCorruptDiscard = sandbox({ plainTextOnly: true });
  const corruptTmp = join(sbCorruptDiscard.base, "corrupt-tmp");
  mkdirSync(corruptTmp, { recursive: true });
  try {
    const runDir = join(sbCorruptDiscard.out, "runs", "jobrunner.claude.without.1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "discarded.json"), "{truncated json");
    const r = await harness(runArgs(sbCorruptDiscard, { agents: "claude", arms: "without", fixtures: "jobrunner" }), {
      ...sbCorruptDiscard.env,
      TMPDIR: corruptTmp,
    });
    assert.equal(r.code, 3, r.out);
    assert.equal(existsSync(join(runDir, "started")), false);
    assert.deepEqual(
      readdirSync(corruptTmp).filter((n) => n.startsWith("w-")),
      [],
      "corrupt discarded.json must not orphan w-* temp run directory and isolated home",
    );
  } finally {
    cleanup(sbCorruptDiscard);
  }

  // R29 #13: Product-change telemetry must reuse the complete product-tree traversal so adding `src/data/new.js`
  // is reported in `productChanged`.
  const sbDataProdChange = sandbox({ claudeResult: claudeResult(), createDataProductFile: true });
  try {
    const r = await harness(runArgs(sbDataProdChange, { agents: "claude", arms: "without", fixtures: "csvtool" }), sbDataProdChange.env);
    assert.equal(r.code, 0, r.out);
    const res = JSON.parse(readFileSync(join(sbDataProdChange.out, "runs", "csvtool.claude.without.1", "result.json"), "utf8"));
    assert.ok(res.productChanged.includes("src/data/new.js"), `expected src/data/new.js in productChanged, got ${JSON.stringify(res.productChanged)}`);
  } finally {
    cleanup(sbDataProdChange);
  }
});

test("R30 freshFixture/probeVersion cleanup, product mode changes, and resume setting validation", { timeout: 60_000 }, async () => {
  // R30 S5a: A failing `git init` inside `freshFixture` must exit 3, remove `started`, and leave NO `w-*` dir in TMPDIR.
  const sbFailGit = sandbox();
  const failGitTmp = join(sbFailGit.base, "fail-git-tmp");
  const failGitBin = join(sbFailGit.base, "fail-git-bin");
  mkdirSync(failGitTmp, { recursive: true });
  mkdirSync(failGitBin, { recursive: true });
  writeFileSync(join(failGitBin, "git"), '#!/bin/sh\nif [ "$1" = "init" ]; then echo "git init failed" >&2; exit 1; fi\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
  try {
    const r = await harness(runArgs(sbFailGit, { agents: "codex", arms: "without", fixtures: "csvtool" }), {
      ...sbFailGit.env,
      PATH: `${failGitBin}:${sbFailGit.env.PATH}`,
      TMPDIR: failGitTmp,
    });
    assert.equal(r.code, 3, r.out);
    assert.equal(existsSync(join(sbFailGit.out, "runs", "csvtool.codex.without.1", "started")), false);
    assert.deepEqual(
      readdirSync(failGitTmp).filter((n) => n.startsWith("w-")),
      [],
      "failed freshFixture must not leak w-* temp dirs",
    );
  } finally {
    cleanup(sbFailGit);
  }

  // R30 S5b: A version probe that creates a nonempty `chmod 000 $HOME/cache` must NOT fail cleanup or leak `va-version-probe-*`.
  const sbLockedProbe = sandbox({ versionLockHomeCache: true });
  const probeTmp = join(sbLockedProbe.base, "probe-tmp");
  mkdirSync(probeTmp, { recursive: true });
  try {
    const r = await harness(runArgs(sbLockedProbe, { agents: "codex", arms: "without", fixtures: "csvtool" }), {
      ...sbLockedProbe.env,
      TMPDIR: probeTmp,
    });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(
      readdirSync(probeTmp).filter((n) => n.startsWith("va-version-probe-")),
      [],
      "locked version probe HOME must be unlocked and deleted",
    );
  } finally {
    cleanup(sbLockedProbe);
  }

  // R30 S9: Changing a product file's executable bit (`chmod -x bin/csvtool.js`) must be reported in `productChanged`.
  if (process.platform !== "win32") {
    const sbChmod = sandbox({ chmodMinusXFile: "bin/csvtool.js" });
    try {
      const r = await harness(runArgs(sbChmod, { agents: "codex", arms: "without", fixtures: "csvtool" }), sbChmod.env);
      assert.equal(r.code, 0, r.out);
      const res = JSON.parse(readFileSync(join(sbChmod.out, "runs", "csvtool.codex.without.1", "result.json"), "utf8"));
      assert.ok(res.productChanged.includes("bin/csvtool.js"), `expected bin/csvtool.js in productChanged, got ${JSON.stringify(res.productChanged)}`);
    } finally {
      cleanup(sbChmod);
    }
  }

  // R30 S10: Each run records configuredModel & timeoutMin, and resuming a batch with a different model or timeout exits 2.
  const sbResume = sandbox();
  try {
    const baseArgs = (runs, extra) => [
      "run",
      "--out",
      sbResume.out,
      "--va",
      sbResume.va,
      "--agents",
      "codex",
      "--arms",
      "without",
      "--fixtures",
      "csvtool",
      "--runs",
      String(runs),
      "--parallel",
      "1",
      ...extra,
    ];
    const r1 = await harness(baseArgs(1, ["--codex-model", "model-1", "--timeout-min", "3"]), sbResume.env);
    assert.equal(r1.code, 0, r1.out);
    const res1 = JSON.parse(readFileSync(join(sbResume.out, "runs", "csvtool.codex.without.1", "result.json"), "utf8"));
    assert.equal(res1.configuredModel, "model-1");
    assert.equal(res1.timeoutMin, 3);
    const cfgBefore = readFileSync(join(sbResume.out, "config.json"), "utf8");

    const rBad = await harness(baseArgs(2, ["--codex-model", "model-2", "--timeout-min", "9"]), sbResume.env);
    assert.equal(rBad.code, 2, `resuming with different model/timeout must exit 2, got ${rBad.code}: ${rBad.out}`);
    assert.match(rBad.out, /codexModel/);
    assert.match(rBad.out, /timeoutMin/);
    assert.equal(calls(sbResume, "codex"), 1, "incompatible resume must not launch a second run");
    assert.equal(readFileSync(join(sbResume.out, "config.json"), "utf8"), cfgBefore, "incompatible resume must not overwrite config.json");

    const rGood = await harness(baseArgs(2, ["--codex-model", "model-1", "--timeout-min", "3"]), sbResume.env);
    assert.equal(rGood.code, 0, rGood.out);
    assert.equal(calls(sbResume, "codex"), 2);
    const res2 = JSON.parse(readFileSync(join(sbResume.out, "runs", "csvtool.codex.without.2", "result.json"), "utf8"));
    assert.equal(res2.configuredModel, "model-1");
    assert.equal(res2.timeoutMin, 3);
  } finally {
    cleanup(sbResume);
  }
});

test("R31 concurrent batch initialization lock and negative Claude startup rejection", { timeout: 60_000 }, async () => {
  // R31 #2: Two concurrent `run` processes racing on an empty `--out` directory with different `--codex-model`
  // values (while `--version` takes 600 ms) must serialize config creation under `config.lock`: exactly one succeeds
  // and the second exits 2 without appending incompatible settings or launching runs.
  const sbRace = sandbox({ versionDelayMs: 600 });
  try {
    const [a, b] = await Promise.all([
      harness(runArgs(sbRace, { agents: "codex", arms: "without", fixtures: "csvtool", extra: ["--codex-model", "csvtool-model"] }), sbRace.env),
      harness(runArgs(sbRace, { agents: "codex", arms: "without", fixtures: "jobrunner", extra: ["--codex-model", "jobrunner-model"] }), sbRace.env),
    ]);
    const codes = [a.code, b.code].sort((x, y) => x - y);
    assert.deepEqual(codes, [0, 2], `expected one exit 0 and one exit 2, got a=${a.code} (${a.out}), b=${b.code} (${b.out})`);
    const failed = a.code === 2 ? a : b;
    assert.match(failed.out, /codexModel/);
    const cfg = JSON.parse(readFileSync(join(sbRace.out, "config.json"), "utf8"));
    assert.equal(cfg.resumes, undefined, "rejected concurrent initializer must not append to resumes");
    const savedRuns = readdirSync(join(sbRace.out, "runs")).filter((id) => existsSync(join(sbRace.out, "runs", id, "result.json")));
    assert.equal(savedRuns.length, 1, `only one model's run may be saved, got ${savedRuns.join(", ")}`);
    const saved = JSON.parse(readFileSync(join(sbRace.out, "runs", savedRuns[0], "result.json"), "utf8"));
    assert.equal(saved.configuredModel, cfg.codexModel);
  } finally {
    cleanup(sbRace);
  }

  // R31 #5: End-to-end Claude stand-in exiting 1 after emitting only negative turns & cost must discard as startup failure.
  const sbNegClaude = sandbox({
    rawStdout: lines({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: -2, total_cost_usd: -10, result: "Connection failed" }),
    rawExitCode: 1,
  });
  try {
    const r = await harness(runArgs(sbNegClaude, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sbNegClaude.env);
    assert.equal(r.code, 3, `negative-cost/turn Claude error must stop batch with exit 3, got ${r.code}: ${r.out}`);
    assert.equal(calls(sbNegClaude, "claude"), 1);
    const runDir = join(sbNegClaude.out, "runs", "jobrunner.claude.without.1");
    assert.equal(existsSync(join(runDir, "result.json")), false);
    const rec = JSON.parse(readFileSync(join(runDir, "discarded.json"), "utf8"))[0];
    assert.equal(rec.reason, "agent-startup-failed");
  } finally {
    cleanup(sbNegClaude);
  }

  // R32 S2: Resuming a legacy `main`-schema `config.json` (which omitted `codexSandbox` and always ran with bypass)
  // using `--codex-sandbox read-only` must exit 2 instead of mixing sandbox modes, while default bypass resumes cleanly.
  const sbLegacyCfg = sandbox();
  try {
    mkdirSync(sbLegacyCfg.out, { recursive: true });
    writeFileSync(
      join(sbLegacyCfg.out, "config.json"),
      JSON.stringify({
        set: "v1",
        va: sbLegacyCfg.va,
        timeoutMin: 1,
        maxBudgetUsd: 6,
        claudeModel: "sonnet",
        codexModel: "default",
      }) + "\n",
    );
    const rBadSandbox = await harness(
      runArgs(sbLegacyCfg, { agents: "codex", arms: "without", fixtures: "csvtool", extra: ["--codex-sandbox", "read-only"] }),
      sbLegacyCfg.env,
    );
    assert.equal(rBadSandbox.code, 2, `legacy batch resumed with read-only sandbox must exit 2, got ${rBadSandbox.code}: ${rBadSandbox.out}`);
    assert.match(rBadSandbox.out, /codexSandbox/);
    assert.equal(calls(sbLegacyCfg, "codex"), 0);

    const rOkSandbox = await harness(
      runArgs(sbLegacyCfg, { agents: "codex", arms: "without", fixtures: "csvtool" }),
      sbLegacyCfg.env,
    );
    assert.equal(rOkSandbox.code, 0, rOkSandbox.out);
    assert.equal(calls(sbLegacyCfg, "codex"), 1);
  } finally {
    cleanup(sbLegacyCfg);
  }

  // R36 S3: End-to-end Codex `cli-skill` run against real `va setup` invoking `VA=$(command -v va); "$VA" --version`
  // (and writing the same pattern in `verify.sh`) must report `vaCliCalls: 1` and `usesVa: true`.
  const sbCmdV = sandbox({
    verifyScript: '#!/bin/sh\nVA=$(command -v va)\n"$VA" --version\n',
    codexEvents: [
      { type: "thread.started", thread_id: "t-cmd-v" },
      { type: "item.completed", item: { type: "command_execution", command: 'VA=$(command -v va); "$VA" --version', exit_code: 0, status: "completed" } },
      { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 80 } },
    ],
  });
  try {
    const r = await harness(runArgs(sbCmdV, { agents: "codex", arms: "cli-skill", fixtures: "csvtool" }), sbCmdV.env);
    assert.equal(r.code, 0, r.out);
    const saved = JSON.parse(readFileSync(join(sbCmdV.out, "runs", "csvtool.codex.cli-skill.1", "result.json"), "utf8"));
    assert.equal(saved.vaCliCalls, 1);
    assert.equal(saved.usesVa, true);
  } finally {
    cleanup(sbCmdV);
  }

  // R39 S1c: Resuming `run` on a fixture whose completed run has a surviving recorded verifier must recover
  // (terminate) that verifier under the fixture lock BEFORE launching the next agent.
  const sbRecoverRun = sandbox();
  const recoverGuard = createPidGuard();
  let staleVerifier = null;
  try {
    const r1Dir = join(sbRecoverRun.out, "runs", "jobrunner.codex.without.1");
    const r1Base = join(sbRecoverRun.base, "prev-run-base");
    const r1Repo = join(r1Base, "jobrunner");
    mkdirSync(r1Dir, { recursive: true });
    mkdirSync(r1Repo, { recursive: true });
    staleVerifier = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    recoverGuard.trackChild(staleVerifier);
    const vStat = readFileSync(`/proc/${staleVerifier.pid}/stat`, "utf8");
    const vStart = vStat.slice(vStat.lastIndexOf(")") + 2).split(" ")[19];
    writeFileSync(
      join(r1Dir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.1", fixture: "jobrunner", agent: "codex", arm: "without", n: 1, base: r1Base, repo: r1Repo }),
    );
    writeFileSync(join(r1Dir, "scoring-verifier.json"), JSON.stringify({ pid: staleVerifier.pid, start: vStart }));
    sbRecoverRun.setConfig({ checkAlivePid: staleVerifier.pid });
    const r = await harness(
      ["run", "--out", sbRecoverRun.out, "--va", sbRecoverRun.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "2", "--parallel", "1", "--timeout-min", "1"],
      sbRecoverRun.env,
    );
    assert.equal(r.code, 0, r.out);
    const audits = readFileSync(sbRecoverRun.auditLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].observedPidAlive, false, "surviving verifier must be terminated BEFORE launching the resumed agent");
    assert.equal(existsSync(join(r1Dir, "scoring-verifier.json")), false);
  } finally {
    recoverGuard.cleanupAll();
    cleanup(sbRecoverRun);
  }

  // R40 S1c: Awaiting fixture verifier recovery must reserve the concurrency slot via `started` BEFORE awaiting
  // cleanup, so `--parallel 2` with 1 pre-existing in-flight run and 2 pending fixtures never exceeds 2 in-flight.
  const sbSlot = sandbox();
  const slotGuard = createPidGuard();
  let slowVerifier = null;
  let extInFlight = null;
  try {
    const runsDir = join(sbSlot.out, "runs");
    const preInFlightDir = join(runsDir, "tinyledger.codex.without.1");
    mkdirSync(preInFlightDir, { recursive: true });
    // Keep a live external process PID in `tinyledger.codex.without.1/started` so `inFlight(out)` counts 1 slot used.
    extInFlight = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    slotGuard.trackChild(extInFlight);
    writeFileSync(join(preInFlightDir, "started"), JSON.stringify({ pid: extInFlight.pid, at: new Date().toISOString() }) + "\n");
    // Seed a completed jobrunner run with a SIGTERM-ignoring stale verifier so recovery awaits ~1s.
    const prevDir = join(runsDir, "jobrunner.codex.without.1");
    const prevBase = join(sbSlot.base, "prev-slot-base");
    const prevRepo = join(prevBase, "jobrunner");
    mkdirSync(prevDir, { recursive: true });
    mkdirSync(prevRepo, { recursive: true });
    slowVerifier = spawn("/bin/sh", ["-c", "trap '' TERM; exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    slotGuard.trackChild(slowVerifier);
    const svStat = readFileSync(`/proc/${slowVerifier.pid}/stat`, "utf8");
    const svStart = svStat.slice(svStat.lastIndexOf(")") + 2).split(" ")[19];
    writeFileSync(
      join(prevDir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.1", fixture: "jobrunner", agent: "codex", arm: "without", n: 1, base: prevBase, repo: prevRepo }),
    );
    writeFileSync(join(prevDir, "scoring-verifier.json"), JSON.stringify({ pid: slowVerifier.pid, start: svStart }));
    // Also mark csvtool.1 complete so `pending` starts with `[jobrunner.2 (slow recovery), csvtool.2]`.
    const prevCsvDir = join(runsDir, "csvtool.codex.without.1");
    const prevCsvBase = join(sbSlot.base, "prev-csv-base");
    mkdirSync(prevCsvDir, { recursive: true });
    mkdirSync(prevCsvBase, { recursive: true });
    writeFileSync(
      join(prevCsvDir, "result.json"),
      JSON.stringify({ id: "csvtool.codex.without.1", fixture: "csvtool", agent: "codex", arm: "without", n: 1, base: prevCsvBase, repo: join(prevCsvBase, "csvtool") }),
    );
    sbSlot.setConfig({ checkInFlightRunsDir: runsDir, codexDelayMs: 1400 });
    const r = await harness(
      ["run", "--out", sbSlot.out, "--va", sbSlot.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner,csvtool", "--runs", "2", "--parallel", "2", "--timeout-min", "1"],
      sbSlot.env,
    );
    assert.equal(r.code, 0, r.out);
    const audits = readFileSync(sbSlot.auditLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(audits.length, 2, `expected 2 resumed runs, got ${audits.length}`);
    for (const a of audits) {
      assert.ok(a.observedInFlight <= 2, `parallelism limit 2 exceeded during recovery: observed ${a.observedInFlight} in-flight`);
    }
  } finally {
    slotGuard.cleanupAll();
    cleanup(sbSlot);
  }
});

test("log-write failures inside runAgent propagate cleanly, clean up started markers and temp dirs, and stop the batch with exit 3", { timeout: 60_000 }, async () => {
  const sb = sandbox({ claudeResult: claudeResult() });
  try {
    // S19: Pre-create a directory at the expected stdout log path so writeFileSync throws EISDIR.
    const logsDir = join(sb.env.HOME, ".cache", "verifyanything-bench", "regression-logs", "batch");
    mkdirSync(join(logsDir, "jobrunner.claude.without.1.stdout"), { recursive: true });
    const r = await harness(runArgs(sb, { agents: "claude", arms: "without", fixtures: "jobrunner,csvtool" }), sb.env);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /run-io-failed/);
    assert.equal(existsSync(join(sb.out, "runs", "jobrunner.claude.without.1", "started")), false, "started marker must be cleaned up");
    assert.equal(existsSync(join(sb.out, "runs", "jobrunner.claude.without.1", "result.json")), false);
    const rec = JSON.parse(readFileSync(join(sb.out, "runs", "jobrunner.claude.without.1", "discarded.json"), "utf8"))[0];
    assert.equal(rec.reason, "run-io-failed");
    assert.equal(existsSync(rec.base), false, "temporary run base dir must be removed");
  } finally {
    cleanup(sb);
  }
});

test("agent startup failures (e.g. Gemini exit 41 auth error) are discarded and stop the batch, while genuine timeouts are kept", { timeout: 60_000 }, async () => {
  const sb = sandbox({ geminiExitCode: 41, geminiStderr: "Error: Failed to authenticate with Gemini API\n" });
  try {
    const r = await harness(runArgs(sb, { agents: "gemini", arms: "without", fixtures: "jobrunner,csvtool" }), sb.env);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /agent-startup-failed/);
    assert.equal(calls(sb, "gemini"), 1, "only the first run started before stopping");
    const runs = readdirSync(join(sb.out, "runs"));
    assert.equal(runs.filter((id) => existsSync(join(sb.out, "runs", id, "result.json"))).length, 0);
    const [stopped] = runs.filter((id) => existsSync(join(sb.out, "runs", id, "discarded.json")));
    const rec = JSON.parse(readFileSync(join(sb.out, "runs", stopped, "discarded.json"), "utf8"))[0];
    assert.equal(rec.reason, "agent-startup-failed");
    assert.match(rec.detail, /exit 41|Failed to authenticate/);
  } finally {
    cleanup(sb);
  }

  // Genuine timeout: kept and saved with timedOut: true so whatever the agent left is scored.
  const sbTimeout = sandbox({ claudeSleepMs: 60_000 });
  try {
    const r = await harness(
      ["run", "--out", sbTimeout.out, "--va", sbTimeout.va, "--agents", "claude", "--arms", "without", "--fixtures", "jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "0.02"],
      sbTimeout.env,
    );
    assert.equal(r.code, 0, r.out);
    const result = JSON.parse(readFileSync(join(sbTimeout.out, "runs", "jobrunner.claude.without.1", "result.json"), "utf8"));
    assert.equal(result.timedOut, true);
  } finally {
    cleanup(sbTimeout);
  }
});

test("synchronous setup failure with --parallel 3 stops immediately without launching additional jobs", { timeout: 60_000 }, async () => {
  const sb = sandbox({ claudeResult: claudeResult() });
  try {
    // A failing va executable causes provisionToolArm to fail synchronously before any await.
    const badVa = join(sb.base, "bad-va.js");
    writeFileSync(badVa, "process.stderr.write('broken va\\n'); process.exit(1);\n");
    const r = await harness(
      ["run", "--out", sb.out, "--va", badVa, "--agents", "claude", "--arms", "cli-skill", "--fixtures", "jobrunner,csvtool,tinyledger", "--runs", "1", "--parallel", "3", "--timeout-min", "1"],
      sb.env,
    );
    assert.equal(r.code, 3, r.out);
    assert.equal(calls(sb, "claude"), 0, "no agent should launch after setup failed");
    const runDirs = readdirSync(join(sb.out, "runs"));
    assert.equal(runDirs.length, 1, `expected only 1 run dir created before stopping, got: ${runDirs.join(", ")}`);
    assert.equal(JSON.parse(readFileSync(join(sb.out, "runs", runDirs[0], "discarded.json"), "utf8"))[0].reason, "setup-failed");
  } finally {
    cleanup(sb);
  }
});

test("legacy `with` arm alias connects MCP via real va setup and saves tokens and MCP metadata", { timeout: 60_000 }, async () => {
  const sb = sandbox({ mcpStatus: "connected", claudeResult: claudeResult() });
  try {
    const r = await harness(runArgs(sb, { arms: "with" }), sb.env);
    assert.equal(r.code, 0, r.out);
    assert.equal(calls(sb), 2);
    const log = readFileSync(sb.callsLog, "utf8");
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

test("R42 S1c & S1h: reserveRunSlot writes started atomically without runOne rewrites, and result.json updates are atomic", { timeout: 60_000 }, async () => {
  // R42 S1c (part 1): `reserveRunSlot` atomically replaces any stale `started` file via rename (new inode,
  // preserving existing hard links rather than truncating in place).
  const base = mkdtempSync(join(tmpdir(), "va-reg-r42-atomic-"));
  try {
    const slotOut = join(base, "slot-batch");
    const staleDir = join(slotOut, "runs", "jobrunner.codex.without.1");
    mkdirSync(staleDir, { recursive: true });
    const startedPath = join(staleDir, "started");
    const startedLink = join(staleDir, "started.old-link");
    writeFileSync(startedPath, JSON.stringify({ pid: 999_999_999, at: "2020-01-01T00:00:00.000Z" }) + "\n");
    linkSync(startedPath, startedLink);
    const oldStartedIno = statSync(startedPath).ino;
    const slot = reserveRunSlot(slotOut, { fixture: "jobrunner", agent: "codex", arm: "without", n: 1 }, 1);
    assert.ok(slot);
    try {
      assert.notEqual(statSync(startedPath).ino, oldStartedIno, "reserveRunSlot must atomically replace started via rename");
      assert.equal(JSON.parse(readFileSync(startedLink, "utf8")).pid, 999_999_999, "old hard link must not be truncated in place");
      assert.equal(JSON.parse(readFileSync(startedPath, "utf8")).pid, process.pid);
    } finally {
      rmSync(slot.startedFile, { force: true });
      slot.releaseFixture();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }

  // R42 S1c (part 2) + S1h (runOne): In `runCommand`, `runOne` must NOT rewrite/truncate the `started` marker
  // already reserved by `reserveRunSlot`, and must replace placeholder `result.json` atomically via rename.
  const sb = sandbox();
  const recGuard = createPidGuard();
  let recChild = null;
  try {
    const r1Dir = join(sb.out, "runs", "jobrunner.codex.without.1");
    const r2Dir = join(sb.out, "runs", "jobrunner.codex.without.2");
    const r1Repo = join(sb.base, "r1-base", "jobrunner");
    mkdirSync(r1Dir, { recursive: true });
    mkdirSync(r2Dir, { recursive: true });
    mkdirSync(r1Repo, { recursive: true });
    const r2Started = join(r2Dir, "started");
    const preRunOneMeta = join(sb.base, "pre-runone-started.json");
    // Seed a placeholder result.json + hard link for run 2 to verify atomic replacement in `runOne`.
    const r2Result = join(r2Dir, "result.json");
    const r2ResultLink = join(r2Dir, "result.json.old-link");
    writeFileSync(r2Result, JSON.stringify({ id: "jobrunner.codex.without.2", placeholder: true }) + "\n");
    linkSync(r2Result, r2ResultLink);
    const r2ResultOldIno = statSync(r2Result).ino;
    // Seed a verifier on run 1 that captures run 2's `started` inode + text during `recoverFixtureVerifiers`
    // (which executes strictly AFTER `reserveRunSlot` and BEFORE `runOne`), waits 30ms so any rewrite in `runOne`
    // would produce a strictly newer timestamp/inode, and exits cleanly.
    const spyScript = join(sb.base, "started-spy.py");
    const spyReady = join(sb.base, "started-spy.ready");
    writeFileSync(
      spyScript,
      `#!/usr/bin/env python3
import json, os, signal, sys, time
def on_term(signum, frame):
    st = os.stat(${JSON.stringify(r2Started)})
    txt = open(${JSON.stringify(r2Started)}).read()
    open(${JSON.stringify(preRunOneMeta)}, "w").write(json.dumps({"ino": st.st_ino, "text": txt}))
    time.sleep(0.03)
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
open(${JSON.stringify(spyReady)}, "w").write("1")
time.sleep(30)
`,
      { mode: 0o755 },
    );
    recChild = spawn("python3", [spyScript], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    recGuard.trackChild(recChild);
    for (let i = 0; i < 120 && !existsSync(spyReady); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(existsSync(spyReady), true, "started-spy must install SIGTERM handler before test starts");
    const stText = readFileSync(`/proc/${recChild.pid}/stat`, "utf8");
    const stStart = stText.slice(stText.lastIndexOf(")") + 2).split(" ")[19];
    writeFileSync(
      join(r1Dir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.1", fixture: "jobrunner", agent: "codex", arm: "without", n: 1, base: join(sb.base, "r1-base"), repo: r1Repo }),
    );
    writeFileSync(join(r1Dir, "scoring-verifier.json"), JSON.stringify({ pid: recChild.pid, start: stStart }));
    sb.setConfig({ checkStartedFile: r2Started });
    const r = await harness(
      ["run", "--out", sb.out, "--va", sb.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "2", "--parallel", "1", "--timeout-min", "1"],
      sb.env,
    );
    assert.equal(r.code, 0, r.out);
    const beforeRunOne = JSON.parse(readFileSync(preRunOneMeta, "utf8"));
    const audits = readFileSync(sb.auditLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0].observedStartedMeta, beforeRunOne, "runOne must NOT rewrite/truncate a pre-reserved started marker");
    assert.notEqual(statSync(r2Result).ino, r2ResultOldIno, "runOne must replace result.json atomically via rename");
    assert.equal(JSON.parse(readFileSync(r2ResultLink, "utf8")).placeholder, true, "old placeholder hard link must stay intact");
    assert.equal(JSON.parse(readFileSync(r2Result, "utf8")).placeholder, undefined);
  } finally {
    recGuard.cleanupAll();
    cleanup(sb);
  }

  // R42 S1h (restatCommand): `restat` must also update `result.json` atomically via rename (new inode,
  // preserving an existing hard link rather than truncating in place).
  const restatBase = mkdtempSync(join(tmpdir(), "va-reg-r42-restat-atomic-"));
  try {
    const out = join(restatBase, "batch");
    const logs = join(restatBase, "logs");
    mkdirSync(logs);
    const runDir = join(out, "runs", "kvlog.claude.with.1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(out, "config.json"), JSON.stringify({ set: "heldout-v3", logs }));
    const resPath = join(runDir, "result.json");
    const resLink = join(runDir, "result.json.old-link");
    writeFileSync(resPath, JSON.stringify({ id: "kvlog.claude.with.1", agent: "claude", arm: "with", fixture: "kvlog", n: 1, repo: "/gone", turns: 1 }));
    linkSync(resPath, resLink);
    const oldIno = statSync(resPath).ino;
    writeFileSync(
      join(logs, "kvlog.claude.with.1.stdout"),
      lines(claudeInit("connected"), claudeToolUse("Bash"), claudeResult({ num_turns: 9, total_cost_usd: 0.42 })),
    );
    const r = await harness(["restat", out], process.env);
    assert.equal(r.code, 0, r.out);
    assert.notEqual(statSync(resPath).ino, oldIno, "restat must replace result.json atomically via rename");
    assert.equal(JSON.parse(readFileSync(resLink, "utf8")).turns, 1, "old result.json hard link must stay intact");
    assert.equal(JSON.parse(readFileSync(resPath, "utf8")).turns, 9);
  } finally {
    rmSync(restatBase, { recursive: true, force: true });
  }
});

test("R43 #3: interrupted agent runs persist agent-process.json and recover detached agents before resuming", { timeout: 60_000 }, async () => {
  const sb = sandbox();
  const agentGuard = createPidGuard();
  const agentPidFile = join(sb.base, "interrupted-agent.pid");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let oldAgentPid = null;
  try {
    sb.setConfig({ codexPidFile: agentPidFile, codexDelayMs: 30_000 });
    const agentProcFile = join(sb.out, "runs", "jobrunner.codex.without.1", "agent-process.json");
    // Launch `harness run` and SIGKILL ONLY the harness process once the detached agent has started and
    // persisted `agent-process.json`, leaving the detached stand-in agent running.
    await new Promise((resolveKill, rejectKill) => {
      const child = spawn(
        process.execPath,
        [HARNESS, "run", "--out", sb.out, "--va", sb.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        { cwd: tmpdir(), env: sb.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const poll = setInterval(() => {
        if (existsSync(agentPidFile)) {
          clearInterval(poll);
          child.kill("SIGKILL");
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        child.kill("SIGKILL");
        rejectKill(new Error("timed out waiting for agent-process.json and stand-in agent pid"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    oldAgentPid = Number.parseInt(readFileSync(agentPidFile, "utf8").trim(), 10);
    agentGuard.track(oldAgentPid, { group: true });
    assert.equal(alive(oldAgentPid), true, "detached stand-in agent must still be alive after harness SIGKILL");
    assert.equal(existsSync(agentProcFile), true, "agent-process.json must persist after harness SIGKILL");
    // R44 #7: Verify the abandoned base and isolated home credentials exist before resume and are removed on recovery.
    const abandonedRec = JSON.parse(readFileSync(agentProcFile, "utf8"));
    assert.ok(abandonedRec.base && existsSync(abandonedRec.base), "abandoned base must exist before recovery");
    assert.equal(
      existsSync(join(abandonedRec.base, "home", ".codex", "auth.json")),
      true,
      "abandoned isolated home auth copy must exist before recovery",
    );

    // Resume the batch with --parallel 1; the harness must recover and kill the interrupted agent AND delete its
    // verified abandoned base/home BEFORE starting the replacement agent.
    sb.setConfig({ checkAlivePid: oldAgentPid });
    const resumed = await harness(
      ["run", "--out", sb.out, "--va", sb.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
      sb.env,
    );
    assert.equal(resumed.code, 0, resumed.out);
    const audits = readFileSync(sb.auditLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // First audit came from the interrupted agent; second audit came from the replacement agent on resume.
    assert.equal(audits.length, 2, `expected 2 agent launches (interrupted + resumed), got ${audits.length}`);
    assert.equal(audits[1].observedPidAlive, false, "interrupted detached agent must be killed BEFORE replacement agent starts");
    assert.equal(alive(oldAgentPid), false);
    assert.equal(existsSync(abandonedRec.base), false, "abandoned base and isolated home must be removed after recovery");
    assert.equal(existsSync(agentProcFile), false, "agent-process.json must be cleaned up after clean completion");
  } finally {
    agentGuard.cleanupAll();
    cleanup(sb);
  }
});

test("R44 #10: version probes use run-token cleanup so detached workers spawned outside cwd between 250ms scans are killed", { timeout: 60_000 }, async () => {
  const sb = sandbox();
  const probeGuard = createPidGuard();
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let probeWorkerPid = null;
  try {
    const workerPidFile = join(sb.base, "probe-detached-worker.pid");
    // Replace the fake `codex` binary's `--version` path so `--version` immediately spawns a detached `setsid sleep 30`
    // in `/tmp` and exits 0 in <30ms (faster than the 250ms tree scan interval).
    const codexBin = join(sb.base, "bin", "codex");
    const origCodex = readFileSync(codexBin, "utf8");
    const injected = origCodex.replace(
      'if (argv[0] === "--version") {',
      `if (argv[0] === "--version") {
  const { spawn: sp } = require("node:child_process");
  const w = sp("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], { detached: true, stdio: "ignore" });
  w.unref();
  writeFileSync(${JSON.stringify(workerPidFile)}, String(w.pid));`,
    );
    assert.notEqual(injected, origCodex, "failed to inject probe worker into fake codex binary");
    writeFileSync(codexBin, injected, { mode: 0o755 });
    const r = await harness(
      ["run", "--out", sb.out, "--va", sb.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
      sb.env,
    );
    assert.equal(r.code, 0, r.out);
    probeWorkerPid = Number.parseInt(readFileSync(workerPidFile, "utf8").trim(), 10);
    probeGuard.track(probeWorkerPid, { group: true });
    assert.ok(Number.isInteger(probeWorkerPid) && probeWorkerPid > 1);
    assert.equal(alive(probeWorkerPid), false, "detached worker spawned during fast --version probe must be killed via runToken");
  } finally {
    probeGuard.cleanupAll();
    cleanup(sb);
  }
});

test("R45 #1, #7 & #10: discard base/repo identity guard, agent-process retention across log writes and abandoned-base rejection, and shell parser brace/multiline/pipe resets", { timeout: 90_000 }, async () => {
  // R45 #10: Adjacent brace redirections (`{ unset VA; }>/dev/null | cat`), multiline backgrounded `and_or` lists
  // (`unset VA &&\n  true &`), and clearing `prevWasPipe` after compound pipeline stages (`true | { :; }\nunset VA`).
  assert.equal(inspectShellCommand('VA=va; { unset VA; }>/dev/null | cat; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; { unset VA; }&>/dev/null | cat; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; unset VA &&\n  true & wait; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; unset VA ||\n  false & wait; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; true | { :; }\nunset VA\n"$VA" run').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; true | ( : )\nunset VA\n"$VA" run').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; true | (( 1 ))\nunset VA\n"$VA" run').vaCliCalls, 0);

  // R45 #1: If an agent replaces `repo` inside `base` and fails (triggering discard), `recordDiscard` must verify
  // BOTH base and repo identities, refuse to delete `base`, leave the replacement repo intact, and retain `agent-process.json`.
  const sbSwap = sandbox({
    swapRepoWithSentinel: "precious-replacement\n",
    rawStdout: "not json\n",
    rawExitCode: 1,
  });
  let swapBaseToClean = null;
  try {
    const r = await harness(runArgs(sbSwap, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbSwap.env);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /refusing to remove .* on discard/);
    const runDir = join(sbSwap.out, "runs", "jobrunner.codex.without.1");
    const rec = JSON.parse(readFileSync(join(runDir, "discarded.json"), "utf8"))[0];
    swapBaseToClean = rec.base;
    assert.equal(rec.reason, "agent-startup-failed");
    assert.equal(existsSync(rec.base), true, "base with replaced repo must NOT be deleted on discard");
    assert.equal(readFileSync(join(rec.base, "jobrunner", "sentinel.txt"), "utf8"), "precious-replacement\n");
    assert.equal(existsSync(join(runDir, "agent-process.json")), true, "agent-process.json must be retained when base deletion is refused");
  } finally {
    if (swapBaseToClean) rmSync(swapBaseToClean, { recursive: true, force: true });
    cleanup(sbSwap);
  }

  // R45 #7a: `agent-process.json` must remain on disk past `runAgent` exit (through log writes and post-run
  // inspection) until `result.json` is atomically published, so a SIGKILL during log write still lets resume
  // recover and delete the abandoned temporary base and isolated home credentials.
  const sbLogKill = sandbox();
  const agentPidFile7 = join(sbLogKill.base, "r45-7a-agent.pid");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let abandonedBase7a = null;
  try {
    const logsDir = join(sbLogKill.env.HOME, ".cache", "verifyanything-bench", "regression-logs", "batch");
    mkdirSync(logsDir, { recursive: true });
    const stdoutFifo = join(logsDir, "jobrunner.codex.without.1.stdout");
    execFileSync("mkfifo", [stdoutFifo]);
    sbLogKill.setConfig({ codexPidFile: agentPidFile7 });
    const runDir7 = join(sbLogKill.out, "runs", "jobrunner.codex.without.1");
    const agentProcFile7 = join(runDir7, "agent-process.json");
    let sawAgentProcAfterExit = false;
    await new Promise((resolveKill, rejectKill) => {
      const child = spawn(
        process.execPath,
        [HARNESS, "run", "--out", sbLogKill.out, "--va", sbLogKill.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        { cwd: tmpdir(), env: sbLogKill.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let agentPid = null;
      let exitedAt = null;
      const poll = setInterval(() => {
        if (!agentPid && existsSync(agentPidFile7)) {
          const parsed = Number.parseInt(readFileSync(agentPidFile7, "utf8").trim(), 10);
          if (Number.isInteger(parsed) && parsed > 1) agentPid = parsed;
        }
        if (agentPid && !alive(agentPid)) {
          // Wait 250ms after the fake agent exits so `runAgent`'s `sweep` (and any old `onExit` hook) finishes
          // and `writeFileSync(stdoutFifo, ...)` is blocked waiting for a reader.
          if (exitedAt === null) exitedAt = Date.now();
          if (Date.now() - exitedAt >= 250) {
            clearInterval(poll);
            sawAgentProcAfterExit = existsSync(agentProcFile7);
            child.kill("SIGKILL");
          }
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        child.kill("SIGKILL");
        rejectKill(new Error("timed out waiting for fake codex to exit and block on stdout FIFO"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    assert.equal(sawAgentProcAfterExit, true, "agent-process.json must remain present after agent exit while writing logs");
    assert.equal(existsSync(agentProcFile7), true, "agent-process.json must survive SIGKILL during log write");
    assert.equal(existsSync(join(runDir7, "result.json")), false);
    const rec7a = JSON.parse(readFileSync(agentProcFile7, "utf8"));
    abandonedBase7a = rec7a.base;
    assert.equal(existsSync(rec7a.base), true, "abandoned base must exist prior to resume recovery");
    assert.equal(existsSync(join(rec7a.base, "home", ".codex", "auth.json")), true);
    // Remove FIFO and resume; recovery must delete the abandoned base/home and finish the run cleanly.
    rmSync(stdoutFifo, { force: true });
    const resumed7a = await harness(runArgs(sbLogKill, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbLogKill.env);
    assert.equal(resumed7a.code, 0, resumed7a.out);
    assert.equal(existsSync(rec7a.base), false, "resume must remove abandoned base/home left by log-write interruption");
    assert.equal(existsSync(agentProcFile7), false, "agent-process.json must be cleared after clean completion");
  } finally {
    if (abandonedBase7a) rmSync(abandonedBase7a, { recursive: true, force: true });
    cleanup(sbLogKill);
  }

  // R45 #7b: When `agent-process.json` points to an abandoned `base` that was replaced by a different directory,
  // resuming must fail WITHOUT deleting the replacement directory AND must retain `agent-process.json`.
  const sbMismatch = sandbox();
  try {
    const runDir7b = join(sbMismatch.out, "runs", "jobrunner.codex.without.1");
    mkdirSync(runDir7b, { recursive: true });
    const origBase = join(sbMismatch.base, "r45-7b-orig-base");
    const origRepo = join(origBase, "jobrunner");
    mkdirSync(origRepo, { recursive: true });
    const origBaseLst = statSync(origBase);
    const origRepoLst = statSync(origRepo);
    const agentProcFile7b = join(runDir7b, "agent-process.json");
    writeFileSync(
      agentProcFile7b,
      JSON.stringify({
        pid: 999_999_999,
        start: "1",
        fixture: "jobrunner",
        id: "jobrunner.codex.without.1",
        base: origBase,
        baseDev: origBaseLst.dev,
        baseIno: origBaseLst.ino,
        repo: origRepo,
        repoDev: origRepoLst.dev,
        repoIno: origRepoLst.ino,
      }),
    );
    // Replace `origBase` with a brand-new directory (keeping `origAside` so the filesystem cannot reuse the inode).
    renameSync(origBase, join(sbMismatch.base, "r45-7b-orig-aside"));
    mkdirSync(origBase, { recursive: true });
    writeFileSync(join(origBase, "keep.txt"), "do-not-delete-abandoned-replacement\n");
    const r7b = await harness(runArgs(sbMismatch, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbMismatch.env);
    assert.equal(r7b.code, 3, r7b.out);
    assert.match(r7b.out, /cannot clean abandoned base/);
    assert.equal(calls(sbMismatch, "codex"), 0, "must not launch a new agent when abandoned base validation fails");
    assert.equal(readFileSync(join(origBase, "keep.txt"), "utf8"), "do-not-delete-abandoned-replacement\n");
    assert.equal(existsSync(agentProcFile7b), true, "agent-process.json must be retained when abandoned-base validation fails");
  } finally {
    cleanup(sbMismatch);
  }
});

test("R46 #5, #6, #7 & #9: post-publication bookkeeping preservation, pre-setup recovery record, post-run replaced-repo rejection, and backgrounded brace-group lists", { timeout: 90_000 }, async () => {
  // R46 #9: Backgrounded brace-group `and_or` lists (`{ unset VA; } && true &`) must stay isolated, while
  // non-backgrounded brace groups still mutate the enclosing shell (and `local` stays scoped to the enclosing function).
  assert.equal(inspectShellCommand('VA=va; { unset VA; } && true & wait; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; { unset VA; } || false & wait; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; { unset VA; } >/dev/null && true & wait; "$VA" run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('VA=va; { unset VA; } && true; "$VA" run').vaCliCalls, 0);
  assert.equal(inspectShellCommand('VA=va; { declare VA=other; }; "$VA" run').vaCliCalls, 0);
  assert.equal(inspectShellCommand('f() { { local VA=other; }; "$VA" run; }; VA=va; f; "$VA" run').vaCliCalls, 1);

  // R46 #5: Once `result.json` is atomically published, a subsequent bookkeeping error (e.g., failing to remove
  // `started` because it was replaced with a directory) must NOT enter `recordDiscard` or delete the completed repo.
  const sbPostPub = sandbox();
  let postPubBaseToClean = null;
  try {
    const runDir5 = join(sbPostPub.out, "runs", "jobrunner.codex.without.1");
    sbPostPub.setConfig({ replaceStartedWithDir: join(runDir5, "started") });
    const r5 = await harness(runArgs(sbPostPub, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbPostPub.env);
    assert.equal(r5.code, 0, r5.out);
    assert.match(r5.out, /warning: could not remove started marker after publishing result\.json/);
    assert.equal(existsSync(join(runDir5, "result.json")), true, "published result.json must remain");
    assert.equal(existsSync(join(runDir5, "discarded.json")), false, "published run must NOT be recorded as discarded");
    const res5 = JSON.parse(readFileSync(join(runDir5, "result.json"), "utf8"));
    postPubBaseToClean = res5.base;
    assert.equal(existsSync(res5.repo), true, "completed run's repo must NOT be deleted on post-publication bookkeeping error");
    assert.equal(existsSync(join(res5.repo, "verify.sh")), true);
  } finally {
    if (postPubBaseToClean) rmSync(postPubBaseToClean, { recursive: true, force: true });
    cleanup(sbPostPub);
  }

  // R46 #6: `agent-process.json` with `base`/`repo` identity must be persisted BEFORE `prepareRunHome` copies host
  // credentials, so a crash during home preparation leaves a recoverable record and resume removes the abandoned base.
  const sbSetupCrash = sandbox();
  let setupCrashBaseToClean = null;
  try {
    const authPath = join(sbSetupCrash.env.HOME, ".codex", "auth.json");
    const origAuth = readFileSync(authPath, "utf8");
    rmSync(authPath, { force: true });
    execFileSync("mkfifo", [authPath]);
    const runDir6 = join(sbSetupCrash.out, "runs", "jobrunner.codex.without.1");
    const agentProc6 = join(runDir6, "agent-process.json");
    await new Promise((resolveKill, rejectKill) => {
      const child = spawn(
        process.execPath,
        [HARNESS, "run", "--out", sbSetupCrash.out, "--va", sbSetupCrash.va, "--agents", "codex", "--arms", "without", "--fixtures", "jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        { cwd: tmpdir(), env: sbSetupCrash.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const poll = setInterval(() => {
        if (existsSync(agentProc6)) {
          clearInterval(poll);
          child.kill("SIGKILL");
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        child.kill("SIGKILL");
        rejectKill(new Error("timed out waiting for pre-setup agent-process.json while blocked on auth FIFO"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    assert.equal(existsSync(agentProc6), true, "agent-process.json must be persisted BEFORE prepareRunHome copies credentials");
    const preSetupRec = JSON.parse(readFileSync(agentProc6, "utf8"));
    setupCrashBaseToClean = preSetupRec.base;
    assert.equal(preSetupRec.pid, null);
    assert.ok(preSetupRec.base && existsSync(preSetupRec.base), "abandoned setup base must exist before resume");
    assert.equal(typeof preSetupRec.baseDev, "number");
    assert.equal(typeof preSetupRec.baseIno, "number");
    assert.equal(typeof preSetupRec.repoDev, "number");
    assert.equal(typeof preSetupRec.repoIno, "number");
    // Restore real auth.json and resume: recovery must remove the abandoned setup base before running the job.
    rmSync(authPath, { force: true });
    writeFileSync(authPath, origAuth);
    const resumed6 = await harness(runArgs(sbSetupCrash, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbSetupCrash.env);
    assert.equal(resumed6.code, 0, resumed6.out);
    assert.equal(existsSync(preSetupRec.base), false, "resume must remove abandoned base created before interrupted setup");
    assert.equal(existsSync(agentProc6), false);
    const finished6 = JSON.parse(readFileSync(join(runDir6, "result.json"), "utf8"));
    if (finished6.base) rmSync(finished6.base, { recursive: true, force: true });
  } finally {
    if (setupCrashBaseToClean) rmSync(setupCrashBaseToClean, { recursive: true, force: true });
    cleanup(sbSetupCrash);
  }

  // R46 #7: A successful (exit 0, valid JSON) agent that replaced `repo` during its run must be rejected BEFORE
  // post-run inspection and publication: no `result.json`, discarded as `post-run-failed`, replacement repo untouched.
  const sbSuccessSwap = sandbox({ swapRepoWithSentinel: "precious-success-swap\n" });
  let swapSuccessBaseToClean = null;
  try {
    const r7 = await harness(runArgs(sbSuccessSwap, { agents: "codex", arms: "without", fixtures: "jobrunner,csvtool" }), sbSuccessSwap.env);
    assert.equal(r7.code, 3, r7.out);
    assert.match(r7.out, /post-run-failed/);
    const runDir7 = join(sbSuccessSwap.out, "runs", "jobrunner.codex.without.1");
    assert.equal(existsSync(join(runDir7, "result.json")), false, "replaced repo must NOT be published as result.json");
    assert.equal(existsSync(join(runDir7, "files-added.txt")), false, "replaced repo must NOT be inspected before rejection");
    assert.equal(existsSync(join(runDir7, "final-message.txt")), false, "replaced repo must NOT emit post-run artifacts before rejection");
    const rec7 = JSON.parse(readFileSync(join(runDir7, "discarded.json"), "utf8"))[0];
    swapSuccessBaseToClean = rec7.base;
    assert.equal(rec7.reason, "post-run-failed");
    assert.equal(readFileSync(join(rec7.base, "jobrunner", "sentinel.txt"), "utf8"), "precious-success-swap\n");
    assert.equal(existsSync(join(runDir7, "agent-process.json")), true, "agent-process.json must be retained when replaced base is kept");
  } finally {
    if (swapSuccessBaseToClean) rmSync(swapSuccessBaseToClean, { recursive: true, force: true });
    cleanup(sbSuccessSwap);
  }
});

test("R47 #1 (probeVersion), #3, #5 & #8: version-probe conflicting-token & probeRoot identity guards, Gemini handshake base-identity guard, and isolated brace-group function definitions", { timeout: 90_000 }, async () => {
  // R47 #8: Isolated brace groups and backgrounded lists must resolve extracted function definitions via shared
  // `fnStore` without leaking those definitions to the parent shell, while non-isolated brace groups still leak.
  assert.equal(inspectShellCommand("{ f() { va survey; }; f; } | cat").vaCliCalls, 1);
  assert.equal(inspectShellCommand("{ f() { va survey; }; f; } | cat; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("{ f() { va survey; }; f; } & wait").vaCliCalls, 1);
  assert.equal(inspectShellCommand("{ f() { va survey; }; f; } & wait; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("{ f() { va survey; }; f; } && true & wait; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("{ f() { va survey; }; f; }; f").vaCliCalls, 2);
  assert.equal(inspectShellCommand("f() { va survey; } | cat; f").vaCliCalls, 0);

  // R47 #1 (probeVersion timeout): `probeVersion` timeout must NOT send SIGKILL to a same-group conflicting-token child.
  const probeBase = mkdtempSync(join(tmpdir(), "va-reg-r47-probe-"));
  const probeOtherGuard = createPidGuard();
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let probeOtherPid = null;
  try {
    const probeOtherPidFile = join(probeBase, "probe-other.pid");
    const fakeProbeBin = join(probeBase, "fake-probe");
    writeFileSync(
      fakeProbeBin,
      `#!/usr/bin/env python3
import os, subprocess, sys, time
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r47-probe"
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, time\\n"
        "open(" + repr(${JSON.stringify(probeOtherPidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(30)\\n",
    ],
    env=env,
)
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const probeRes = await probeVersion(fakeProbeBin, { cwd: probeBase, env: process.env, timeoutMs: 400 });
    assert.equal(probeRes, null);
    probeOtherPid = Number.parseInt(readFileSync(probeOtherPidFile, "utf8").trim(), 10);
    probeOtherGuard.track(probeOtherPid);
    assert.equal(alive(probeOtherPid), true, "conflicting-token child in probeVersion process group must survive timeout");
  } finally {
    probeOtherGuard.cleanupAll();
    rmSync(probeBase, { recursive: true, force: true });
  }

  // R47 #3: If a stand-in `--version` command moves `probeRoot` aside and plants a replacement dir containing a
  // sentinel file, `harness run` must refuse to delete the replacement and fail instead of deleting it.
  const sbProbeSwap = sandbox();
  let swappedProbeRoot = null;
  try {
    const probeMarker = join(sbProbeSwap.base, "probe-root-path.txt");
    const codexBin = join(sbProbeSwap.base, "bin", "codex");
    const origCodex = readFileSync(codexBin, "utf8");
    const injected = origCodex.replace(
      'if (argv[0] === "--version") {',
      `if (argv[0] === "--version") {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const probeRoot = dn(process.cwd());
  writeFileSync(${JSON.stringify(probeMarker)}, probeRoot);
  rn(probeRoot, probeRoot + "-aside");
  mkdirSync(probeRoot, { recursive: true });
  writeFileSync(join(probeRoot, "sentinel.txt"), "do-not-delete-probe-repl\\n");`,
    );
    assert.notEqual(injected, origCodex, "failed to inject probeRoot swap into fake codex binary");
    writeFileSync(codexBin, injected, { mode: 0o755 });
    const r3 = await harness(runArgs(sbProbeSwap, { agents: "codex", arms: "without", fixtures: "jobrunner" }), sbProbeSwap.env);
    assert.notEqual(r3.code, 0, r3.out);
    assert.match(r3.out, /refusing to remove version probe directory/);
    swappedProbeRoot = readFileSync(probeMarker, "utf8").trim();
    assert.equal(readFileSync(join(swappedProbeRoot, "sentinel.txt"), "utf8"), "do-not-delete-probe-repl\n");
  } finally {
    if (swappedProbeRoot) {
      rmSync(swappedProbeRoot, { recursive: true, force: true });
      rmSync(`${swappedProbeRoot}-aside`, { recursive: true, force: true });
    }
    cleanup(sbProbeSwap);
  }

  // R47 #5: If a Gemini `mcp-skill` run replaces `base` with a replacement dir containing a forged
  // `gemini-mcp-handshake.json`, `runOne` must validate base identity BEFORE reading or copying the handshake so
  // no forged handshake reaches persistent logs, no `result.json` is published, and the replacement base stays intact.
  const sbGeminiSwap = sandbox({
    skipGeminiMcpHandshake: true,
    swapBaseWithForgedHandshake: "precious-gemini-base-repl\n",
  });
  let geminiSwapBase = null;
  try {
    const r5 = await harness(runArgs(sbGeminiSwap, { agents: "gemini", arms: "mcp-skill", fixtures: "jobrunner,csvtool" }), sbGeminiSwap.env);
    assert.equal(r5.code, 3, r5.out);
    assert.match(r5.out, /post-run-failed/);
    const runDir5 = join(sbGeminiSwap.out, "runs", "jobrunner.gemini.mcp-skill.1");
    assert.equal(existsSync(join(runDir5, "result.json")), false, "replaced base must NOT publish result.json");
    const logsDir5 = join(sbGeminiSwap.env.HOME, ".cache", "verifyanything-bench", "regression-logs", "batch");
    assert.equal(
      existsSync(join(logsDir5, "jobrunner.gemini.mcp-skill.1.mcp-handshake.json")),
      false,
      "forged handshake from replaced base must NOT be copied to persistent logs",
    );
    const rec5 = JSON.parse(readFileSync(join(runDir5, "discarded.json"), "utf8"))[0];
    geminiSwapBase = rec5.base;
    assert.equal(rec5.reason, "post-run-failed");
    assert.equal(readFileSync(join(rec5.base, "sentinel.txt"), "utf8"), "precious-gemini-base-repl\n");
  } finally {
    if (geminiSwapBase) {
      rmSync(geminiSwapBase, { recursive: true, force: true });
      rmSync(`${geminiSwapBase}-orig`, { recursive: true, force: true });
    }
    cleanup(sbGeminiSwap);
  }
});

test("R48 #3 & #6: per-probe probeRoot validation before second agent probe, and nested function definitions plus isolated parenthesized function bodies", { timeout: 90_000 }, async () => {
  // R48 #6: Brace-body functions share caller function-definition scope (preserving nested definitions within the
  // current shell without leaking past pipeline subshells), while parenthesized functions `f() ( ... )` stay
  // completely isolated in a subshell.
  assert.equal(inspectShellCommand("{ setup() { f() { va survey; }; }; setup; f; } | cat").vaCliCalls, 1);
  assert.equal(inspectShellCommand("{ setup() { f() { va survey; }; }; setup; f; } | cat; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("setup() { f() { va survey; }; }; setup; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand('f() ( V=va; ); f; "$V" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('f() ( V=va; "$V" survey; ); f; "$V" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('V=va; f() ( unset V; ); f; "$V" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() ( g() { va survey; }; ); f; g").vaCliCalls, 0);
  assert.equal(inspectShellCommand("f() ( g() { va survey; }; g; ); f; g").vaCliCalls, 1);

  // R48 #3: When probing multiple agents (`claude,codex`) and the first probe (`claude --version`) replaces
  // `probeRoot`, `runCommand` must detect the replacement BEFORE creating `home-codex` or running `codex --version`,
  // and must refuse to delete the replacement `probeRoot`.
  const sbMultiProbe = sandbox();
  let swappedProbeRoot = null;
  try {
    const probeMarker = join(sbMultiProbe.base, "r48-3-probe-root.txt");
    const claudeBin = join(sbMultiProbe.base, "bin", "claude");
    const origClaude = readFileSync(claudeBin, "utf8");
    const injected = origClaude.replace(
      'if (argv[0] !== "-p") {',
      `if (argv[0] !== "-p") {
  const { renameSync: rn } = require("node:fs");
  const { dirname: dn } = require("node:path");
  const probeRoot = dn(process.cwd());
  writeFileSync(${JSON.stringify(probeMarker)}, probeRoot);
  rn(probeRoot, probeRoot + "-aside");
  mkdirSync(probeRoot, { recursive: true });
  writeFileSync(join(probeRoot, "sentinel.txt"), "do-not-delete-probe-r48\\n");`,
    );
    assert.notEqual(injected, origClaude, "failed to inject probeRoot swap into fake claude binary");
    writeFileSync(claudeBin, injected, { mode: 0o755 });
    const r3 = await harness(
      runArgs(sbMultiProbe, { agents: "claude,codex", arms: "without", fixtures: "jobrunner" }),
      sbMultiProbe.env,
    );
    assert.notEqual(r3.code, 0, r3.out);
    assert.match(r3.out, /version probe directory .* is missing, symlinked, or replaced/);
    // R49 #7: Assert directly against `versionLog` (not `calls()`, which filters out `--version` invocations).
    const probeRecords = existsSync(sbMultiProbe.versionLog)
      ? readFileSync(sbMultiProbe.versionLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
    assert.deepEqual(
      probeRecords.map((p) => p.agent),
      ["claude"],
      "second agent version probe must NOT run after first probe replaced probeRoot",
    );
    swappedProbeRoot = readFileSync(probeMarker, "utf8").trim();
    assert.equal(
      existsSync(join(swappedProbeRoot, "home-codex")),
      false,
      "second probe home must NOT be created inside replacement probeRoot",
    );
    assert.equal(readFileSync(join(swappedProbeRoot, "sentinel.txt"), "utf8"), "do-not-delete-probe-r48\n");
  } finally {
    if (swappedProbeRoot) {
      rmSync(swappedProbeRoot, { recursive: true, force: true });
      rmSync(`${swappedProbeRoot}-aside`, { recursive: true, force: true });
    }
    cleanup(sbMultiProbe);
  }
});

test("R49 #4 & #6: fresh probe-directory enforcement against pre-created sibling homes, and shell function self-redefinition call-stack tracking", { timeout: 90_000 }, async () => {
  // R49 #6: Function call-stack recursion guard must track active definitions by definition identity (`id`),
  // allowing legitimate self-redefinition (`f() { f() { va survey; }; f; }; f`) while still terminating direct,
  // mutual, and self-redefining infinite recursion.
  assert.equal(inspectShellCommand("f() { f() { va survey; }; f; }; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { f() { va survey; }; f; }; f; f").vaCliCalls, 2);
  assert.equal(inspectShellCommand("f() { f() { va survey; }; ( f ); }; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { va survey; ( f ); }; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { f; }; f").vaCliCalls, 0);
  assert.equal(inspectShellCommand("f() { g; }; g() { f; }; f").vaCliCalls, 0);
  assert.equal(inspectShellCommand("f() { f() { f; }; f; }; f").vaCliCalls, 0);

  // R49 #4: If the first version probe (`claude --version`) pre-creates `../home-codex` with poisoned files
  // inside `probeRoot` (without replacing `probeRoot` itself), `runCommand` must reject the unexpected/pre-existing
  // directory BEFORE launching `codex --version`.
  const sbPrecreate = sandbox();
  try {
    const claudeBin = join(sbPrecreate.base, "bin", "claude");
    const origClaude = readFileSync(claudeBin, "utf8");
    const injected = origClaude.replace(
      'if (argv[0] !== "-p") {',
      `if (argv[0] !== "-p") {
  const { dirname: dn } = require("node:path");
  const probeRoot = dn(process.cwd());
  const nextHome = join(probeRoot, "home-codex");
  mkdirSync(nextHome, { recursive: true });
  writeFileSync(join(nextHome, "poison.txt"), "poisoned-by-claude\\n");`,
    );
    assert.notEqual(injected, origClaude, "failed to inject home-codex precreation into fake claude binary");
    writeFileSync(claudeBin, injected, { mode: 0o755 });
    const r4 = await harness(
      runArgs(sbPrecreate, { agents: "claude,codex", arms: "without", fixtures: "jobrunner" }),
      sbPrecreate.env,
    );
    assert.notEqual(r4.code, 0, r4.out);
    assert.match(r4.out, /unexpected entry|pre-existing version probe home|EEXIST/);
    const probeRecords = existsSync(sbPrecreate.versionLog)
      ? readFileSync(sbPrecreate.versionLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
    assert.deepEqual(
      probeRecords.map((p) => p.agent),
      ["claude"],
      "codex version probe must NOT run after claude probe pre-created home-codex",
    );
  } finally {
    cleanup(sbPrecreate);
  }
});

test("R50 #5: shell function registration, invocation, and unset preserve case sensitivity", () => {
  assert.equal(inspectShellCommand("f() { va survey; }; F() { :; }; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { :; }; F() { va survey; }; f").vaCliCalls, 0);
  assert.equal(inspectShellCommand("f() { :; }; F() { va survey; }; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { va survey; }; unset -f F; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { va survey; }; unset -f f; f").vaCliCalls, 0);
  assert.equal(inspectShellCommand("VA() { :; }; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("EXPORT() { va survey; }; EXPORT").vaCliCalls, 1);
  assert.equal(inspectShellCommand("UNSET() { va survey; }; UNSET").vaCliCalls, 1);
});

test("R51 #4 & #5: case-sensitive wrapper/executable recognition on POSIX and variable-first plain unset semantics", () => {
  // R51 #4: Uppercase wrapper/executable names must not be lowercased on case-sensitive platforms.
  assert.equal(inspectShellCommand("ENV() { va survey; }; ENV").vaCliCalls, 1);
  assert.equal(inspectShellCommand("TIME() { :; }; TIME va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("va() { :; }; VA survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("NOHUP() { :; }; NOHUP va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("TIMEOUT() { :; }; TIMEOUT 5 va survey").vaCliCalls, 0);

  // R51 #5: Plain `unset F` removes a matching variable first and leaves a same-named function intact;
  // only when no variable named `F` exists (or `-f` is passed) is the function removed.
  assert.equal(inspectShellCommand("F=x; F() { va survey; }; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F=x; F() { va survey; }; unset F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("HOME() { va survey; }; unset HOME; HOME").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { F() { va survey; }; local F; unset F; F; }; f").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F=x; F() { va survey; }; unset -f F; F").vaCliCalls, 0);
});

test("R52 #4 & #5: lowercase shell functions shadowing wrappers/builtins and plain unset on uninitialized global declarations", () => {
  // R52 #4: Active shell functions shadow non-keyword wrappers and builtins unless bypassed via `command`/`builtin`/path.
  assert.equal(inspectShellCommand("env() { :; }; env va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("env() { va survey; }; env").vaCliCalls, 1);
  assert.equal(inspectShellCommand("timeout() { :; }; timeout 5 va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("command() { :; }; command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("exec() { :; }; exec va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("nohup() { :; }; nohup va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand('builtin() { :; }; builtin export VA=va; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand("env() { :; }; command env va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("env() { :; }; /usr/bin/env va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand('export() { :; }; export VA=va; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('export() { :; }; builtin export VA=va; "$VA" survey').vaCliCalls, 1);

  // R52 #5: Uninitialized global declarations (`declare F`, `typeset F`, `readonly F`, `declare -g F`) count as
  // declared variables so plain `unset F` removes the variable first and leaves a same-named function intact,
  // whereas `declare -f F` inspects a function rather than declaring a variable.
  assert.equal(inspectShellCommand("declare F; F() { va survey; }; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("typeset F; F() { va survey; }; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("readonly F; F() { va survey; }; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("declare F; F() { va survey; }; unset F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; declare -f F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("g() { declare -g F; }; g; F() { va survey; }; unset F; F").vaCliCalls, 1);
});

test("R53 #4, #5 & #6: function positional arguments, query/function-export declarations, and builtin-only dispatch", () => {
  // R53 #4: Positional arguments (`"$@"`, `"$*"`, `$1`, `shift`) expand accurately inside shell functions and `sh -c`.
  assert.equal(inspectShellCommand('env() { command env "$@"; }; env va survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { va "$@"; }; run survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { "$1" "$2"; }; run va survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { va "$@"; }; run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { "$@"; }; run').vaCliCalls, 0);
  assert.equal(inspectShellCommand('run() { va "$1"; }; run').vaCliCalls, 0);
  assert.equal(inspectShellCommand('run() { local cmd=$1; shift; "$cmd" "$@"; }; run va survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { echo "$@"; }; run va survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand('run() { va "$@"; }; run not-a-subcmd').vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash -c 'va "$@"' _ survey`).vaCliCalls, 1);

  // R53 #5: Function exports (`export -f`, `export -nf`), unexport-only (`export -n F`), declaration queries
  // (`declare -p`, `typeset -p`, `local -p`), and top-level `local` never create phantom variables.
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -nf F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -n F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -n F=1; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; declare -p F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; declare -p F=1; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; typeset -p F; unset F; F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("g() { F() { va survey; }; local -p F; unset F; F; }; g").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; local F; unset F; F").vaCliCalls, 0);

  // R53 #6: `builtin` dispatches strictly to shell builtins (never external executables like `va`, `env`, `timeout`,
  // or `cat`), while still allowing `builtin command ...`, `builtin exec ...`, `builtin export ...`, and input
  // redirections opened before builtin lookup fails.
  assert.equal(inspectShellCommand("builtin va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin env va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin timeout 5 va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin time va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin /usr/bin/va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin -- va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin -n command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("command builtin va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; builtin F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin command va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("builtin exec va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("builtin builtin command va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand('builtin export VA=va; "$VA" survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand("builtin() { va survey; }; builtin echo hi").vaCliCalls, 1);
  assert.equal(inspectShellCommand("builtin cat /home/u/.claude/skills/verify-anything/SKILL.md").skillRead, false);
  assert.equal(inspectShellCommand("builtin cat < /home/u/.claude/skills/verify-anything/SKILL.md").skillRead, true);
});

test("R54 #2, #3, #4 & #5: subshell-function locals, set/$0/shift--, exported & readonly functions, and external-only wrapper dispatch", () => {
  // R54 #2: Subshell functions (`run() ( ... )`) are valid function scopes for `local` declarations.
  assert.equal(inspectShellCommand('run() ( local cmd="$1"; shift; "$cmd" "$@" ); run va survey').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() ( local cmd="$1"; "$cmd" survey ); run va; "$cmd" survey').vaCliCalls, 1);

  // R54 #3: `set -- ...`, `bash -c '"$0" "$@"'`, and `shift -- 1` update/expand positional parameters accurately.
  assert.equal(inspectShellCommand('set -- va survey; "$@"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('set -euo pipefail -- va survey; "$@"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('set - va survey; "$@"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('set -- va survey; set -e; "$@"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('set -- va survey; set --; "$@"').vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash -c '"$0" "$@"' va survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`bash -c 'shift -- 1; "$@"' _ skip va survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`bash -c 'shift --; "$@"' _ skip va survey`).vaCliCalls, 1);

  // R54 #4: `export -f` / `declare -fx` propagate functions into child `bash` shells (cleared by `env -i` /
  // `env -u BASH_FUNC_...%%` and ignored by POSIX `sh`), while `readonly -f` / `declare -fr` protect functions
  // from `unset` and redefinition without leaking readonly status across child shells.
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; bash -c F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; sh -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; env -i bash -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; env -u BASH_FUNC_F%% bash -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; declare -fx F; bash -c F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; declare -fx F; declare -f +x F; bash -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand('va() { :; }; export -f va; bash -c "va survey"').vaCliCalls, 0);
  assert.equal(inspectShellCommand('va() { :; }; export -f va; env -i bash -c "va survey"').vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; readonly -f F; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; readonly -f F; unset -f F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; readonly -f F; F() { :; }; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; declare -fr F; unset F; F").vaCliCalls, 1);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; readonly -f F; bash -c 'unset F; F'").vaCliCalls, 0);

  // R54 #5: External wrappers (`exec`, `env`, `nohup`, `timeout`) perform PATH lookup and never restore shell
  // builtins (`command`, `exec`, `builtin`, `export`, `unset`, `set`, `shift`).
  assert.equal(inspectShellCommand("builtin exec command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("exec command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("env command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("env exec va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("env builtin va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("timeout 5 command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("nohup command va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand('env export VA=va; "$VA" survey').vaCliCalls, 0);
  assert.equal(inspectShellCommand("builtin exec env va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("builtin exec va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("command command va survey").vaCliCalls, 1);
});

test("R55 #4, #5, #6 & #7: repeated subshell locals, signed shift & default $0, hyphenated/dotted function attrs, and exec -c / bash -p", () => {
  // R55 #4: Repeated `local`/`declare` inside a subshell function must preserve the prior local value.
  assert.equal(inspectShellCommand('run() ( local cmd=va; local cmd; "$cmd" survey ); run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() ( local cmd=va; declare cmd; "$cmd" survey ); run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() ( local cmd=va; local cmd; "$cmd" survey ); run; "$cmd" survey').vaCliCalls, 1);

  // R55 #5: `shift` accepts optional leading `+`, and `bash -c` / `sh -c` default `$0` to the shell name.
  assert.equal(inspectShellCommand('set -- skip va survey; shift -- +1; "$@"').vaCliCalls, 1);
  assert.equal(inspectShellCommand('set -- va survey; shift +0; "$@"').vaCliCalls, 1);
  assert.equal(inspectShellCommand(`bash -c '"$0" -c "va survey"'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`sh -c '"$0" -c "va survey"'`).vaCliCalls, 1);

  // R55 #6: `export -f` and `readonly -f` accept hyphenated and dotted function names matching extraction.
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; bash -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run.va() { va survey; }; export -f run.va; bash -c run.va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; readonly -f run-va; unset run-va; run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; readonly -f run-va; run-va() { :; }; run-va").vaCliCalls, 1);

  // R55 #7: `exec -c` clears inherited environment/exported functions, and `bash -p` / `-o privileged` suppresses
  // importing exported functions from the environment.
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; exec -c bash -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; exec -cl bash -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; builtin exec -c bash -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand(`VA=va; export VA; exec -c bash -c '"$VA" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; bash -p -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; bash -pc F").vaCliCalls, 0);
  assert.equal(inspectShellCommand("F() { va survey; }; export -f F; bash -o privileged -c F").vaCliCalls, 0);
  assert.equal(inspectShellCommand('va() { :; }; export -f va; bash -p -c "va survey"').vaCliCalls, 1);
  assert.equal(inspectShellCommand(`exec -a va bash -c '"$0" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`exec -a va env bash -c '"$0" survey'`).vaCliCalls, 0);
});

test("R57 #3, #4, #5 & #6: subshell preExistingLocals, exec -a/-l parsing, allexport, and bash posix/privileged exported-function passthrough", () => {
  // R57 #3: Subshell functions inherit prefix-assigned locals, and nested subshell/isolated/cmdsub frames inside a
  // function preserve existing local declarations (while nested function calls still start fresh local scopes).
  assert.equal(inspectShellCommand('run() ( local cmd; "$cmd" survey ); cmd=va run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { local cmd=va; (local cmd; "$cmd" survey); }; run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { local cmd=va; { local cmd; "$cmd" survey; } | cat; }; run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() { local cmd=va; echo "$(local cmd; "$cmd" survey)"; }; run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('run() ( local cmd=va; (local cmd; "$cmd" survey) ); run').vaCliCalls, 1);
  assert.equal(inspectShellCommand('inner() { local cmd; "$cmd" survey; }; outer() { local cmd=va; inner; }; outer').vaCliCalls, 0);

  // R57 #4: Parse attached `exec -a<name>` arguments and apply `-l` login prefixing in both normal and builtin-only paths.
  assert.equal(inspectShellCommand(`exec -ava bash -c '"$0" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`builtin exec -ava bash -c '"$0" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`exec -la va bash -c '"$0" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`builtin exec -la va bash -c '"$0" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`exec -lava bash -c '"$0" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`exec -a va -l bash -c '"$0" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`exec -cava bash -c '"$0" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export X=va; exec -ac bash -c '"$X" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`exec -l bash -c '"$0" survey' va`).vaCliCalls, 1);

  // R57 #5: Track `allexport` (`set -a`/`+a`, `set -o allexport`/`+o allexport`, `bash -a`) on variable assignments
  // and Bash function definitions.
  assert.equal(inspectShellCommand(`set -a; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -a; run() { va survey; }; bash -c run`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -o allexport; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -a; set +a; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -o allexport; set +o allexport; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -a; declare cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -a; declare +x cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -a; export -n cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -a; f() { local cmd=va; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`run() { va survey; }; set -a; bash -c run`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash -a -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { set -a; }; f; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`(set -a); cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`sh -c 'set -a; run() { va survey; }; bash -c run'`).vaCliCalls, 0);

  // R57 #6: Distinguish imported functions from un-imported `BASH_FUNC_*%%` environment entries passed to descendants
  // (`bash --posix` rejects non-POSIX function names on import yet passes them to child `bash`; `bash -p` skips
  // importing all functions yet passes them to child `bash`).
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; bash --posix -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; bash -o posix -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run.va() { va survey; }; export -f run.va; bash --posix -c run.va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; bash --posix -c run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; bash --posix +o posix -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; bash --posix -c 'bash -c run-va'").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; bash -p -c 'bash -c run'").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; bash -p -c 'unset -f run; bash -c run'").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; bash -p -c 'run() { echo nope; }; bash -c run'").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; bash -p -c 'run() { echo nope; }; export -f run; bash -c run'").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; bash -p -c 'env -u BASH_FUNC_run%% bash -c run'").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; bash --posix -c 'env -i bash -c run-va'").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; sh -c 'bash -c run'").vaCliCalls, 0);
});

test("R58 #4, #5, #6 & #7: local - option restore, declare -g shadowed locals, POSIXLY_CORRECT imports, and SHELLOPTS propagation", () => {
  // R58 #4: `local -` saves and restores shell options on function return (updated by repeated `local -`; `declare -` does not).
  assert.equal(inspectShellCommand(`set -a; f() { local -; set +a; }; f; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { local -; set -a; }; f; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -a; f() { local -; set +a; cmd=va; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -a; f() { local -; set +a; local -; }; f; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -a; f() { local - x=1; set +a; }; f; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -a; f() { declare -; set +a; }; f; cmd=va; bash -c '"$cmd" survey'`).vaCliCalls, 0);

  // R58 #5: `declare -g` inside a function updates the outermost global binding without clobbering active locals.
  assert.equal(inspectShellCommand(`f() { local cmd=echo; declare -g cmd=va; }; f; "$cmd" survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { local cmd=echo; declare -g cmd=va; "$cmd" survey; }; f`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`cmd=v; f() { local cmd=echo; declare -g cmd+=a; }; f; "$cmd" survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { local cmd=echo; declare -gx cmd=va; }; f; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { local cmd=echo; declare -gx cmd=va; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { local -x cmd=echo; declare -gx cmd=va; bash -c '"$cmd" survey'; }; f; "$cmd" survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`outer() { local cmd=echo; inner; "$cmd" survey; }; inner() { local cmd=true; declare -g cmd=va; }; outer; "$cmd" survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { declare -g cmd=va; "$cmd" survey; }; cmd=echo f; "$cmd" survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export cmd=va; f() { local cmd=echo; declare -g +x cmd; }; f; bash -c '"$cmd" survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -a; f() { local cmd=echo; declare -g cmd=va; }; f; bash -c '"$cmd" survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() ( local cmd=echo; declare -g cmd=va; "$cmd" survey ); f`).vaCliCalls, 0);

  // R58 #6: `POSIXLY_CORRECT` in the child environment enables Bash POSIX function-import checks unless `+o posix` overrides it.
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIXLY_CORRECT=1 bash -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIXLY_CORRECT= bash -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIXLY_CORRECT=1 bash +o posix -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; export POSIXLY_CORRECT=1; bash -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; export POSIXLY_CORRECT=1; env -u POSIXLY_CORRECT bash -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run() { va survey; }; export -f run; POSIXLY_CORRECT=1 bash -c run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIXLY_CORRECT=1 bash -c 'unset POSIXLY_CORRECT; bash -c run-va'").vaCliCalls, 1);

  // R58 #7: Exported `SHELLOPTS` propagates `allexport` (and `env SHELLOPTS=...` applies non-privileged options) to child Bash shells.
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`set -a; export SHELLOPTS; bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; bash +a -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; env -u SHELLOPTS bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`SHELLOPTS=allexport bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`env SHELLOPTS=allexport bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; bash -p -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; set +a; bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; export -n SHELLOPTS; bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`env SHELLOPTS=noexec bash -c 'va survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; bash -c 'bash -c "cmd=va; bash -c \\"\\\\\\"\\\\\\$cmd\\\\\\" survey\\""'`).vaCliCalls, 1);
});

test("R59 #3, #4, #5, #6 & #7: readonly SHELLOPTS prefix/unset, scoped child exports, set +o posix / POSIX_PEDANTIC, and runtime set -n", () => {
  // R59 #3: Rejected readonly `SHELLOPTS=...` prefix assignment does not prevent command dispatch in Bash.
  assert.equal(inspectShellCommand(`SHELLOPTS=noexec bash -c 'va survey'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`SHELLOPTS=allexport bash -c 'cmd=va; bash -c "\\"\\$cmd\\" survey"'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`SHELLOPTS=noexec va survey`).vaCliCalls, 1);

  // R59 #4: `unset` and `unset -v` fail on readonly `SHELLOPTS` in Bash and preserve its export binding.
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; unset SHELLOPTS; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; unset -v SHELLOPTS; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; export -n SHELLOPTS; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 0);

  // R59 #5: Child environment resolves the nearest eligible live exported binding across dynamic local scopes.
  assert.equal(inspectShellCommand(`export cmd=echo; f() { local cmd; declare -g cmd=va; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`outer() { local -x cmd=va; inner; }; inner() { local +x cmd=echo; bash -c '"$cmd" survey'; }; outer`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`outer() { local -x cmd=va; inner; }; inner() { local cmd=echo; bash -c '"$cmd" survey'; }; outer`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export cmd=echo; outer() { local -x cmd=va; inner; }; inner() { local +x cmd=true; bash -c '"$cmd" survey'; }; outer`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`outer() { local -x cmd=va; mid; }; mid() { local +x cmd=mid; inner; }; inner() { local +x cmd=echo; bash -c '"$cmd" survey'; }; outer`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export cmd=va; f() { local cmd=echo; unset cmd; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export cmd=va; f() { local cmd=echo; export -n cmd; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export cmd=va; f() { local cmd; declare -g +x cmd; bash -c '"$cmd" survey'; }; f`).vaCliCalls, 0);

  // R59 #6: `set +o posix` unsets `POSIXLY_CORRECT` (not `POSIX_PEDANTIC`), and Bash honors `POSIX_PEDANTIC` during function import.
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; export POSIXLY_CORRECT=1; set +o posix; bash -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIX_PEDANTIC=1 bash -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIX_PEDANTIC= bash -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; POSIX_PEDANTIC=1 bash +o posix -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; export POSIX_PEDANTIC=1; set +o posix; bash -c run-va").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; set -a; set -o posix; bash -c run-va").vaCliCalls, 0);

  // R59 #7: Runtime `set -n` / `set -o noexec` suppresses execution of subsequent commands in the current shell scope.
  assert.equal(inspectShellCommand("set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -o noexec; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -n; set +n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("va survey; set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("(set -n; va survey); va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("f() { set -n; va survey; }; f; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("f() { local -; set -n; va survey; }; f; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -n; echo $(va survey)").vaCliCalls, 0);
});

test("R60 #3, #4, #5, #6 & #7: prefix+local +x single binding, errexit/posix readonly SHELLOPTS exit, failed SHELLOPTS decls, local - posix restore, and short-circuit &&/||", () => {
  // R60 #3: Function prefix assignment and same-function `local +x` operate on one binding during export lookup.
  assert.equal(inspectShellCommand(`f() { local +x cmd=echo; bash -c '"$cmd" survey'; }; cmd=va f`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export cmd=va; f() { local +x cmd=true; bash -c '"$cmd" survey'; }; cmd=echo f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`outer() { local -x cmd=va; cmd=echo inner; }; inner() { local +x cmd=true; bash -c '"$cmd" survey'; }; outer`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`f() { local +x cmd; bash -c '"$cmd" survey'; }; cmd=va f`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export cmd=va; f() { local +x cmd; bash -c '"$cmd" survey'; }; cmd=echo f`).vaCliCalls, 1);

  // R60 #4: Readonly `SHELLOPTS=` assignment errors exit the shell before dispatch under `errexit` or POSIX mode.
  assert.equal(inspectShellCommand(`set -e; SHELLOPTS=noexec bash -c 'va survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -o errexit; SHELLOPTS=noexec bash -c 'va survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -e; SHELLOPTS=noexec va survey; va survey`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash --posix -c 'SHELLOPTS=noexec va survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`bash --posix -c 'SHELLOPTS=noexec va survey; va survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -o posix; SHELLOPTS=noexec va survey`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -e; set +e; SHELLOPTS=noexec va survey`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`bash -e -c 'SHELLOPTS=noexec va survey'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`set -e; export SHELLOPTS; bash -c 'SHELLOPTS=noexec va survey'`).vaCliCalls, 0);

  // R60 #5: Failed readonly `SHELLOPTS` declarations (`declare -x SHELLOPTS=...`, `local +x/-x SHELLOPTS`) preserve export state.
  assert.equal(inspectShellCommand(`declare -x SHELLOPTS=noexec; set -a; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export SHELLOPTS=noexec; set -a; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; f() { local +x SHELLOPTS; }; set -a; f; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; f() { local +x SHELLOPTS; bash -c 'run() { va survey; }; bash -c run'; }; f`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; declare +x SHELLOPTS=foo; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 1);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; declare +x SHELLOPTS; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`export SHELLOPTS; set -a; f() { declare -g +x SHELLOPTS; }; f; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 0);
  assert.equal(inspectShellCommand(`f() { local -x SHELLOPTS; }; set -a; f; bash -c 'run() { va survey; }; bash -c run'`).vaCliCalls, 0);

  // R60 #6: `local -` restores Bash POSIX mode together with its `POSIXLY_CORRECT` variable side effect.
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; set -a; f() { local -; set -o posix; }; f; bash -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; set -a; f() { local -; set -o posix; bash -c run-va; }; f").vaCliCalls, 0);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; export POSIXLY_CORRECT=1; f() { local -; set +o posix; }; f; bash -c run-va").vaCliCalls, 1);
  assert.equal(inspectShellCommand("run-va() { va survey; }; export -f run-va; set -o posix; set -a; f() { local -; set +o posix; }; f; bash -c run-va").vaCliCalls, 0);

  // R60 #7: Short-circuit `&&` / `||` branches skip unreachable commands and option changes (`set -n`).
  assert.equal(inspectShellCommand("false && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("true || set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand(": || set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("true && set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("false || set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("! true && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("! false || set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false && va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("true || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("false && { set -n; }; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false && (set -n); va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false || export X=1 || set -n; va survey").vaCliCalls, 1);
});

test("R61: builtin exit statuses, errexit suppression/propagation, pipelines, pipefail, and compound negation", () => {
  // Builtin exit statuses & short-circuit chains.
  assert.equal(inspectShellCommand("false || export X=1 || set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false || declare -x SHELLOPTS=noexec || set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("true && declare -x SHELLOPTS=noexec && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false || X=1 || set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false || unset SHELLOPTS || set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("false || local X=1 || set -n; va survey").vaCliCalls, 0);

  // `errexit` (`set -e`) exits on deterministic non-zero commands unless negated, on LHS of &&/||, or in condition.
  assert.equal(inspectShellCommand("set -e; false; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; false || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; false && echo a; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; true && false; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; false || false; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; true || false; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; ! false; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; if false; then echo x; fi; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; while false; do echo x; done; va survey").vaCliCalls, 1);

  // Subshells, brace groups, functions, child shells, and background jobs under `set -e` and `!`.
  assert.equal(inspectShellCommand("set -e; (false); va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; (false) || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; ! (false); va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; (false; va survey); va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; (false; va survey) || va survey").vaCliCalls, 2);
  assert.equal(inspectShellCommand("set -e; (false; true) || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; (false && true); va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; { false; }; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; ! { false; }; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; { false; } || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; { false && true; }; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; { false; true; } || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("! (false) && set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("! { false; } && set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; (SHELLOPTS=noexec va survey); va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; SHELLOPTS=noexec true || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; export SHELLOPTS=noexec; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; export SHELLOPTS=noexec || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; readonly SHELLOPTS=noexec || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; declare -x SHELLOPTS=noexec; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; declare -x SHELLOPTS=noexec || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; unset SHELLOPTS; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; unset SHELLOPTS || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; local X=1; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; local X=1 || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; f() { local +x SHELLOPTS; va survey; }; f; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; f() { false; }; f; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; f() { false; }; f || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; f() { false; true; }; f || va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; f() { false && true; }; f; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; bash -c false; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; bash -c false || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("bash -c false && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("bash -c true && set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; false & va survey").vaCliCalls, 1);

  // Pipelines, `pipefail`, pipeline-level `!` negation, and `SHELLOPTS`/`local -` propagation of `pipefail`.
  assert.equal(inspectShellCommand("true | false && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("false | true || set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; true | false; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; false | true; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -eo pipefail; false | true; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -eo pipefail; false | true || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -o pipefail; false | true && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -o pipefail; true | false || set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("! true | false && set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("! false | true && set -n; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -o pipefail; ! false | true && set -n; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; ! true | false; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -eo pipefail; (false) | true; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -eo pipefail; { false; } | true; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -e; true | { false && true; }; va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("false && true | va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("true || false | va survey").vaCliCalls, 0);
  assert.equal(inspectShellCommand("set -eo pipefail; export SHELLOPTS; bash -c 'false | true; va survey'").vaCliCalls, 0);
  assert.equal(inspectShellCommand("bash -eo pipefail -c 'false | true; va survey'").vaCliCalls, 0);
  assert.equal(inspectShellCommand("f() { local -; set -o pipefail; }; f; set -e; false | true; va survey").vaCliCalls, 1);
});

test("R62 (Opus F2 & F3): uncertain conditional branches preserve va counts and node dist/cli.js skips global flags", () => {
  // Opus F2: Conditional branches after unknown LHS (`test`, `[ ... ]`) or inside `if ... then ... fi` bodies
  // must neither trigger certain `errexit` exits nor treat conditional RHS statuses as certain.
  assert.equal(inspectShellCommand("set -e; test -d . || false; va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; if [ -f nope ]; then false; fi; va run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("[ -f nope ] && X=1 || va survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; if [ -f nope ]; then (false); fi; va run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; if [ -f nope ]; then false; fi; false; va run").vaCliCalls, 0);

  // Opus F3: `node .../dist/cli.js` skips `--repo` and `--json` just like plain `va`.
  assert.equal(inspectShellCommand("node /tmp/va/dist/cli.js --repo /tmp/r survey").vaCliCalls, 1);
  assert.equal(inspectShellCommand("node /tmp/va/dist/cli.js --json --repo=/tmp/r plan").vaCliCalls, 1);
  assert.equal(inspectShellCommand("node /tmp/va/dist/cli.js --repo /tmp/r --json").vaCliCalls, 1);
  assert.equal(inspectShellCommand("node /tmp/va/dist/cli.js --repo /tmp/r unknown-sub").vaCliCalls, 0);
});

test("R62 (Opus F1): OAuth refresh sync-back preserves single-use refresh tokens and parallel pre-flight rejects expiring OAuth", { timeout: 120_000 }, async () => {
  const sb = sandbox();
  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r62-oauth-"));
  const testEnv = { ...sb.env };
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
    delete testEnv[k];
  }
  const seqOut = join(stateDir, "batch-seq-ok");
  try {
    // End-to-end reproduction of Opus F1: mock provider accepts each refresh token ONCE. Host credentials start
    // with an expired access token and an unrelated `mcpOAuth` entry. Across 3 sequential runs (`--parallel 1`),
    // Run 1 refreshes `rt-1 -> rt-2` inside its isolated home, syncs it back atomically to the host file, and
    // Runs 2 & 3 succeed using the live token without breaking the host login or dropping `mcpOAuth`.
    const providerStateFile = join(stateDir, "provider-state.json");
    const hostCredsFile = join(testEnv.HOME, ".claude", ".credentials.json");
    const initialExpiredAt = Date.now() - 60_000;
    const refreshedExpiresAt = Date.now() + 4 * 3600_000;
    writeFileSync(
      providerStateFile,
      JSON.stringify({
        activeAccess: "at-never-valid",
        activeRefresh: "rt-1",
        usedRefreshes: [],
        refreshCount: 0,
      }),
    );
    writeFileSync(
      hostCredsFile,
      JSON.stringify(
        {
          mcpOAuth: { "slack|keep-me": { serverName: "slack", accessToken: "keep-mcp-token" } },
          claudeAiOauth: {
            accessToken: "at-expired-1",
            refreshToken: "rt-1",
            expiresAt: initialExpiredAt,
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    // Replace the stand-in `claude` binary with one that enforces single-use refresh tokens against `providerStateFile`.
    const mockClaude = join(sb.base, "bin", "claude");
    writeFileSync(
      mockClaude,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const credPath = path.join(process.env.HOME, ".claude", ".credentials.json");
const statePath = ${JSON.stringify(providerStateFile)};
const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const oauth = creds.claudeAiOauth;
if (!oauth) {
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 missing oauth" }));
  process.exit(1);
}
if (oauth.expiresAt <= Date.now() || oauth.accessToken !== state.activeAccess) {
  if (oauth.refreshToken !== state.activeRefresh || state.usedRefreshes.includes(oauth.refreshToken)) {
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 refresh token was already used" }));
    process.exit(1);
  }
  state.usedRefreshes.push(oauth.refreshToken);
  state.refreshCount += 1;
  state.activeAccess = "at-fresh-" + state.refreshCount;
  state.activeRefresh = "rt-" + (state.refreshCount + 1);
  fs.writeFileSync(statePath, JSON.stringify(state));
  creds.claudeAiOauth = {
    ...oauth,
    accessToken: state.activeAccess,
    refreshToken: state.activeRefresh,
    expiresAt: ${refreshedExpiresAt},
  };
  fs.writeFileSync(credPath, JSON.stringify(creds, null, 2) + "\\n", { mode: 0o600 });
}
fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
`,
      { mode: 0o755 },
    );

    // 1. Pre-flight parallel check: `--parallel 2` on 3 pending fixtures with an already-expired OAuth token
    //    must fail fast with exit 2 before launching any run or refreshing the token.
    const parallelOut = join(stateDir, "batch-parallel-fail");
    const parFail = await harness(
      ["run", "--out", parallelOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool,tinyledger,jobrunner", "--runs", "1", "--parallel", "2", "--timeout-min", "5"],
      testEnv,
    );
    assert.equal(parFail.code, 2, `parallel expiring OAuth must exit 2, got ${parFail.code}: ${parFail.out}`);
    assert.match(parFail.out, /single-use refresh token|--parallel 1/i);
    assert.equal(existsSync(parallelOut), false, "failed pre-flight must not create output directory");
    assert.equal(JSON.parse(readFileSync(providerStateFile, "utf8")).refreshCount, 0);

    // 2. Sequential `--parallel 1` across 3 fixtures: Run 1 refreshes once, syncs back to host, and Runs 2 & 3 reuse it.
    const seqRes = await harness(
      ["run", "--out", seqOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool,tinyledger,jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
      testEnv,
    );
    assert.equal(seqRes.code, 0, `sequential batch must succeed after refresh sync-back: ${seqRes.out}`);
    const finalState = JSON.parse(readFileSync(providerStateFile, "utf8"));
    assert.equal(finalState.refreshCount, 1, "provider should refresh once on Run 1 and reuse fresh token on Runs 2 & 3");
    const updatedHostCreds = JSON.parse(readFileSync(hostCredsFile, "utf8"));
    assert.equal(updatedHostCreds.claudeAiOauth.accessToken, "at-fresh-1");
    assert.equal(updatedHostCreds.claudeAiOauth.refreshToken, "rt-2");
    assert.deepEqual(updatedHostCreds.mcpOAuth, { "slack|keep-me": { serverName: "slack", accessToken: "keep-mcp-token" } }, "unrelated mcpOAuth keys must be preserved");
    assert.equal(statSync(hostCredsFile).mode & 0o777, 0o600, "synced host credentials must stay mode 0600");
    assert.equal(existsSync(join(dirname(hostCredsFile), ".va-bench-auth-.credentials.json.lock")), false, "sync lock must be cleaned up");

    // 3. Unit checks for `checkBatchAuthCredentials` (Codex JWT expiry, expired token without refresh, env bypass)
    //    and `syncRefreshedAuthFiles` (symlink rejection, corrupt JSON rejection, monotonic CAS non-clobber).
    const unitHome = join(stateDir, "unit-home");
    mkdirSync(join(unitHome, ".codex"), { recursive: true });
    const jwtHeader = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const soonExpSec = Math.floor((Date.now() + 10 * 60_000) / 1000);
    const jwtPayload = Buffer.from(JSON.stringify({ exp: soonExpSec })).toString("base64url");
    const codexAuthFile = join(unitHome, ".codex", "auth.json");
    writeFileSync(
      codexAuthFile,
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: `${jwtHeader}.${jwtPayload}.sig`, refresh_token: "codex-rt-1" },
        last_refresh: new Date().toISOString(),
      }),
    );
    assert.throws(
      () => checkBatchAuthCredentials(["codex"], { realHome: unitHome, realEnv: {}, parallel: 2, pendingJobsByAgent: new Map([["codex", 4]]), timeoutMs: 30 * 60_000 }),
      /single-use refresh token|--parallel 1/i,
    );
    // R63 (Opus F1): OPENAI_API_KEY does NOT bypass the Codex OAuth guard; only CODEX_API_KEY does.
    assert.throws(
      () => checkBatchAuthCredentials(["codex"], { realHome: unitHome, realEnv: { OPENAI_API_KEY: "sk-openai-ignored" }, parallel: 2, pendingJobsByAgent: new Map([["codex", 4]]), timeoutMs: 30 * 60_000 }),
      /CODEX_API_KEY/,
    );
    assert.doesNotThrow(() =>
      checkBatchAuthCredentials(["codex"], { realHome: unitHome, realEnv: { CODEX_API_KEY: "sk-codex-valid" }, parallel: 2, pendingJobsByAgent: new Map([["codex", 4]]), timeoutMs: 30 * 60_000 }),
    );

    // Sync-back safety: never overwrite a newer host token (monotonic CAS) and never follow symlinks or write corrupt JSON.
    const runHome1 = join(stateDir, "unit-run-1");
    const prep1 = prepareRunHome(runHome1, unitHome, "codex", {});
    const newerExpSec = Math.floor((Date.now() + 5 * 3600_000) / 1000);
    const midExpSec = Math.floor((Date.now() + 2 * 3600_000) / 1000);
    const newerPayload = Buffer.from(JSON.stringify({ exp: newerExpSec })).toString("base64url");
    const midPayload = Buffer.from(JSON.stringify({ exp: midExpSec })).toString("base64url");
    writeFileSync(
      codexAuthFile,
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: `${jwtHeader}.${newerPayload}.sig`, refresh_token: "codex-rt-newer" },
        last_refresh: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(runHome1, ".codex", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: `${jwtHeader}.${midPayload}.sig`, refresh_token: "codex-rt-older" },
        last_refresh: new Date().toISOString(),
      }),
    );
    const syncedStale = await syncRefreshedAuthFiles(prep1.authSyncRecords);
    assert.deepEqual(syncedStale, [], "older refreshed token must not overwrite newer host token");
    assert.equal(JSON.parse(readFileSync(codexAuthFile, "utf8")).tokens.refresh_token, "codex-rt-newer");

    const runHome2 = join(stateDir, "unit-run-2");
    const prep2 = prepareRunHome(runHome2, unitHome, "codex", {});
    writeFileSync(join(runHome2, ".codex", "auth.json"), "NOT-VALID-JSON");
    const syncedBad = await syncRefreshedAuthFiles(prep2.authSyncRecords);
    assert.deepEqual(syncedBad, [], "corrupt JSON in runHome must not touch host auth file");
    assert.equal(JSON.parse(readFileSync(codexAuthFile, "utf8")).tokens.refresh_token, "codex-rt-newer");

    const runHome3 = join(stateDir, "unit-run-3");
    const prep3 = prepareRunHome(runHome3, unitHome, "codex", {});
    const decoyFile = join(stateDir, "decoy-auth.json");
    const farExpSec = Math.floor((Date.now() + 9 * 3600_000) / 1000);
    const farPayload = Buffer.from(JSON.stringify({ exp: farExpSec })).toString("base64url");
    writeFileSync(
      decoyFile,
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: `${jwtHeader}.${farPayload}.sig`, refresh_token: "codex-rt-decoy" },
        last_refresh: new Date().toISOString(),
      }),
    );
    rmSync(join(runHome3, ".codex", "auth.json"), { force: true });
    symlinkSync(decoyFile, join(runHome3, ".codex", "auth.json"));
    const syncedSym = await syncRefreshedAuthFiles(prep3.authSyncRecords);
    assert.deepEqual(syncedSym, [], "symlinked dest in runHome must not be synced back");
    assert.equal(JSON.parse(readFileSync(codexAuthFile, "utf8")).tokens.refresh_token, "codex-rt-newer");
  } finally {
    if (existsSync(join(seqOut, "runs"))) {
      for (const id of readdirSync(join(seqOut, "runs"))) {
        try {
          const r = JSON.parse(readFileSync(join(seqOut, "runs", id, "result.json"), "utf8"));
          if (r?.base && existsSync(r.base)) {
            chmodTreeWritable(r.base);
            rmSync(r.base, { recursive: true, force: true });
          }
        } catch {}
      }
    }
    chmodTreeWritable(sb.base);
    rmSync(sb.base, { recursive: true, force: true });
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R63 (Opus R62 F1-F7): env-key OAuth skip, SIGTERM interrupt/resume recovery, symlinked host creds, shared-slot window, account-switch/blank guard, and case branches", { timeout: 120_000 }, async () => {
  // F7: `case ... in ... esac` branches are uncertain under `set -e`.
  assert.equal(inspectShellCommand("set -e; case x in y) false;; esac; va run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; case x in a|b) false;; *) true;; esac; va run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; case x in y) (false);; esac; va run").vaCliCalls, 1);
  assert.equal(inspectShellCommand("set -e; case x in y) false;; esac; false; va run").vaCliCalls, 0);

  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r63-"));
  const sb = sandbox();
  const testEnv = { ...sb.env };
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
    delete testEnv[k];
  }
  const intOut = join(stateDir, "batch-interrupt");
  const symOut = join(stateDir, "batch-symlink");
  try {
    // F1: Working env credentials skip copying OAuth files in prepareRunHome; OPENAI_API_KEY alone still copies Codex auth.json.
    const f1Host = join(stateDir, "f1-host");
    mkdirSync(join(f1Host, ".claude"), { recursive: true });
    mkdirSync(join(f1Host, ".codex"), { recursive: true });
    mkdirSync(join(f1Host, ".gemini"), { recursive: true });
    writeFileSync(join(f1Host, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 } }));
    writeFileSync(join(f1Host, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "a", refresh_token: "r" } }));
    writeFileSync(join(f1Host, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "a", refresh_token: "r", expiry_date: Date.now() + 3600_000 }));
    const f1Run = join(stateDir, "f1-runs");
    prepareRunHome(join(f1Run, "c-api"), f1Host, "claude", { ANTHROPIC_API_KEY: "sk-ant" });
    assert.equal(existsSync(join(f1Run, "c-api", ".claude", ".credentials.json")), false);
    prepareRunHome(join(f1Run, "c-oauth-env"), f1Host, "claude", { CLAUDE_CODE_OAUTH_TOKEN: "tok-long" });
    assert.equal(existsSync(join(f1Run, "c-oauth-env", ".claude", ".credentials.json")), false);
    prepareRunHome(join(f1Run, "x-codex-key"), f1Host, "codex", { CODEX_API_KEY: "sk-codex" });
    assert.equal(existsSync(join(f1Run, "x-codex-key", ".codex", "auth.json")), false);
    prepareRunHome(join(f1Run, "x-openai-only"), f1Host, "codex", { OPENAI_API_KEY: "sk-openai" });
    assert.equal(existsSync(join(f1Run, "x-openai-only", ".codex", "auth.json")), true, "OPENAI_API_KEY alone does not authenticate codex exec");
    prepareRunHome(join(f1Run, "g-api"), f1Host, "gemini", { GEMINI_API_KEY: "gem-key" });
    assert.equal(existsSync(join(f1Run, "g-api", ".gemini", "oauth_creds.json")), false);

    // F4 & F5: Shared-slot batch window (126 jobs / min(6,7) = 630 min catches 340 min Claude token and omits unhelpful
    // "re-authenticate first" advice), while Gemini parallel OAuth is not falsely rejected.
    const f4Host = join(stateDir, "f4-host");
    mkdirSync(join(f4Host, ".claude"), { recursive: true });
    mkdirSync(join(f4Host, ".gemini"), { recursive: true });
    const now = Date.now();
    writeFileSync(join(f4Host, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at", refreshToken: "rt", expiresAt: now + 340 * 60_000 } }));
    writeFileSync(join(f4Host, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "at", refresh_token: "rt", expiry_date: now + 50 * 60_000 }));
    assert.throws(
      () =>
        checkBatchAuthCredentials(["claude", "codex"], {
          realHome: f4Host,
          realEnv: {},
          parallel: 6,
          pendingJobsByAgent: new Map([["claude", 63], ["codex", 63]]),
          totalPendingJobs: 126,
          pendingFixtureCount: 7,
          timeoutMs: 30 * 60_000,
          nowMs: now,
        }),
      (err) => /635 min|--parallel 1/.test(err.message) && !/re-authenticate/i.test(err.message),
    );
    assert.doesNotThrow(() =>
      checkBatchAuthCredentials(["gemini"], {
        realHome: f4Host,
        realEnv: {},
        parallel: 2,
        pendingJobsByAgent: new Map([["gemini", 6]]),
        totalPendingJobs: 6,
        pendingFixtureCount: 3,
        timeoutMs: 30 * 60_000,
        nowMs: now,
      }),
    );

    // F6: Account switch mid-run must NOT be overwritten even if old run gets a later expiresAt; blank refresh token must NEVER be written.
    const f6Host = join(stateDir, "f6-host");
    mkdirSync(join(f6Host, ".claude"), { recursive: true });
    const f6Creds = join(f6Host, ".claude", ".credentials.json");
    writeFileSync(f6Creds, JSON.stringify({ claudeAiOauth: { accessToken: "at-A1", refreshToken: "rt-A1", expiresAt: now + 10 * 60_000 } }));
    const f6RunA = join(stateDir, "f6-run-a");
    const prepA = prepareRunHome(f6RunA, f6Host, "claude", {});
    // Host switches to Account B mid-run.
    writeFileSync(f6Creds, JSON.stringify({ claudeAiOauth: { accessToken: "at-B1", refreshToken: "rt-B1", expiresAt: now + 60 * 60_000 } }));
    // Old run refreshes Account A to a far-future expiresAt.
    writeFileSync(join(f6RunA, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-A2", refreshToken: "rt-A2", expiresAt: now + 9 * 3600_000 } }));
    const syncedSwitch = await syncRefreshedAuthFiles(prepA.authSyncRecords);
    assert.deepEqual(syncedSwitch, [], "switched host account must not be overwritten");
    assert.equal(JSON.parse(readFileSync(f6Creds, "utf8")).claudeAiOauth.refreshToken, "rt-B1");

    // Blank refresh token rejected.
    const f6RunBlank = join(stateDir, "f6-run-blank");
    const prepBlank = prepareRunHome(f6RunBlank, f6Host, "claude", {});
    writeFileSync(join(f6RunBlank, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-B2", refreshToken: "", expiresAt: now + 9 * 3600_000 } }));
    const syncedBlank = await syncRefreshedAuthFiles(prepBlank.authSyncRecords);
    assert.deepEqual(syncedBlank, [], "blank refresh token must not overwrite non-empty host refresh token");
    assert.equal(JSON.parse(readFileSync(f6Creds, "utf8")).claudeAiOauth.refreshToken, "rt-B1");

    // F2: Interrupting runner with SIGTERM right after Run 1 refreshes rt-1 -> rt-2, then resuming (even starting
    // with a different fixture!), recovers rt-2 from the abandoned agent-process.json BEFORE deleting base or launching Run 2.
    const provF2 = join(stateDir, "prov-f2.json");
    const refreshedMarker = join(stateDir, "refreshed-f2.flag");
    const hostCredsF2 = join(testEnv.HOME, ".claude", ".credentials.json");
    const farExp = Date.now() + 6 * 3600_000;
    writeFileSync(provF2, JSON.stringify({ activeAccess: "invalid", activeRefresh: "rt-1", used: [], refreshes: 0 }));
    writeFileSync(
      hostCredsF2,
      JSON.stringify({ claudeAiOauth: { accessToken: "at-exp", refreshToken: "rt-1", expiresAt: Date.now() - 60_000 } }),
      { mode: 0o600 },
    );
    const mockClaude = join(sb.base, "bin", "claude");
    writeFileSync(
      mockClaude,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const credPath = path.join(process.env.HOME, ".claude", ".credentials.json");
const statePath = ${JSON.stringify(provF2)};
const markerPath = ${JSON.stringify(refreshedMarker)};
const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const oauth = creds.claudeAiOauth;
if (oauth.expiresAt <= Date.now() || oauth.accessToken !== state.activeAccess) {
  if (oauth.refreshToken !== state.activeRefresh || state.used.includes(oauth.refreshToken)) {
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 refresh token was already used" }));
    process.exit(1);
  }
  state.used.push(oauth.refreshToken);
  state.refreshes += 1;
  state.activeAccess = "at-live-" + state.refreshes;
  state.activeRefresh = "rt-" + (state.refreshes + 1);
  fs.writeFileSync(statePath, JSON.stringify(state));
  creds.claudeAiOauth = { ...oauth, accessToken: state.activeAccess, refreshToken: state.activeRefresh, expiresAt: ${farExp} };
  fs.writeFileSync(credPath, JSON.stringify(creds, null, 2) + "\\n", { mode: 0o600 });
  if (!fs.existsSync(markerPath)) {
    fs.writeFileSync(markerPath, "refreshed");
    setTimeout(() => {}, 60_000);
    return;
  }
}
fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
`,
      { mode: 0o755 },
    );
    const runner = spawn(
      process.execPath,
      [HARNESS, "run", "--out", intOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool,tinyledger", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
      { cwd: tmpdir(), env: testEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    for (let i = 0; i < 200 && !existsSync(refreshedMarker); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(refreshedMarker), true, "Run 1 must refresh token before SIGTERM");
    // Verify agent-process.json persisted secret-free authSync hashes (never plaintext tokens).
    const procJsonText = readFileSync(join(intOut, "runs", "csvtool.claude.without.1", "agent-process.json"), "utf8");
    assert.ok(procJsonText.includes('"authSync"'), "agent-process.json must persist authSync metadata");
    assert.equal(procJsonText.includes("rt-1"), false, "agent-process.json must NOT store plaintext refresh tokens");
    assert.equal(procJsonText.includes("at-exp"), false, "agent-process.json must NOT store plaintext access tokens");
    runner.kill("SIGTERM");
    await new Promise((r) => runner.once("close", r));
    // Host still has rt-1 before resume because runner was killed mid-run!
    assert.equal(JSON.parse(readFileSync(hostCredsF2, "utf8")).claudeAiOauth.refreshToken, "rt-1");

    // Resume starting with `tinyledger` FIRST (different fixture than abandoned `csvtool`!), then `csvtool`.
    const resumeRes = await harness(
      ["run", "--out", intOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "tinyledger,csvtool", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
      testEnv,
    );
    assert.equal(resumeRes.code, 0, `resume after interrupt must recover rt-2 and succeed: ${resumeRes.out}`);
    assert.equal(JSON.parse(readFileSync(hostCredsF2, "utf8")).claudeAiOauth.refreshToken, "rt-2");
    assert.equal(JSON.parse(readFileSync(provF2, "utf8")).refreshes, 1, "only 1 refresh total across interrupt + resume");

    // F3: Symlinked host `~/.claude/.credentials.json` -> real regular file syncs refreshed token to real target across 3 runs.
    const realTargetDir = join(stateDir, "real-creds-store");
    mkdirSync(realTargetDir, { recursive: true });
    const realTargetFile = join(realTargetDir, "claude-creds.json");
    writeFileSync(provF2, JSON.stringify({ activeAccess: "invalid", activeRefresh: "rt-sym-1", used: [], refreshes: 0 }));
    writeFileSync(
      realTargetFile,
      JSON.stringify({ claudeAiOauth: { accessToken: "at-sym-exp", refreshToken: "rt-sym-1", expiresAt: Date.now() - 60_000 } }),
      { mode: 0o600 },
    );
    rmSync(hostCredsF2, { force: true });
    symlinkSync(realTargetFile, hostCredsF2);
    const symRes = await harness(
      ["run", "--out", symOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool,tinyledger,jobrunner", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
      testEnv,
    );
    assert.equal(symRes.code, 0, `symlinked host creds must sync back and succeed across 3 runs: ${symRes.out}`);
    assert.equal(lstatSync(hostCredsF2).isSymbolicLink(), true, "host symlink itself must remain a symlink");
    assert.equal(JSON.parse(readFileSync(realTargetFile, "utf8")).claudeAiOauth.refreshToken, "rt-2");
    assert.equal(JSON.parse(readFileSync(provF2, "utf8")).refreshes, 1);

    // F3 warning on unwritable host credential directory.
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const roDir = join(stateDir, "ro-home", ".claude");
      mkdirSync(roDir, { recursive: true });
      const roCreds = join(roDir, ".credentials.json");
      writeFileSync(roCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-1", refreshToken: "rt-1", expiresAt: now - 1000 } }));
      const roRun = join(stateDir, "ro-run");
      const prepRo = prepareRunHome(roRun, join(stateDir, "ro-home"), "claude", {});
      writeFileSync(join(roRun, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-2", refreshToken: "rt-2", expiresAt: now + 3600_000 } }));
      chmodSync(roDir, 0o500);
      const warns = [];
      const origErr = console.error;
      console.error = (...a) => warns.push(a.join(" "));
      try {
        const syncedRo = await syncRefreshedAuthFiles(prepRo.authSyncRecords);
        assert.deepEqual(syncedRo, []);
      } finally {
        console.error = origErr;
        chmodSync(roDir, 0o700);
      }
      assert.ok(warns.some((w) => /could not sync refreshed claude OAuth token/i.test(w)), `expected stderr warning on unwritable dir, got: ${JSON.stringify(warns)}`);
    }
  } finally {
    for (const batchOut of [intOut, symOut]) {
      if (existsSync(join(batchOut, "runs"))) {
        for (const id of readdirSync(join(batchOut, "runs"))) {
          for (const fname of ["result.json", "agent-process.json"]) {
            try {
              const r = JSON.parse(readFileSync(join(batchOut, "runs", id, fname), "utf8"));
              if (r?.base && existsSync(r.base)) {
                chmodTreeWritable(r.base);
                rmSync(r.base, { recursive: true, force: true });
              }
            } catch {}
          }
        }
      }
    }
    chmodTreeWritable(sb.base);
    rmSync(sb.base, { recursive: true, force: true });
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R64 (Opus R63 F1-F8): Codex chatgpt+OPENAI_API_KEY OAuth, Gemini GOOGLE_API_KEY/trust, uncapped window, persistSurvivors authSync, live-orphan stop, and ANTHROPIC_AUTH_TOKEN", { timeout: 120_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r64-"));
  const pidGuard = createPidGuard();
  try {
    const now = Date.now();
    const jwtHeader = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const expPast = Buffer.from(JSON.stringify({ exp: Math.floor((now - 60_000) / 1000) })).toString("base64url");
    const exp13h = Buffer.from(JSON.stringify({ exp: Math.floor((now + 13 * 3600_000) / 1000) })).toString("base64url");
    const expFuture = Buffer.from(JSON.stringify({ exp: Math.floor((now + 24 * 3600_000) / 1000) })).toString("base64url");

    // F1: Codex `auth_mode: "chatgpt"` WITH exchanged `OPENAI_API_KEY` still uses OAuth (guarded & synced),
    // while `auth_mode: "apikey"` and missing `auth_mode` + `OPENAI_API_KEY` are treated as API-key mode.
    const f1Home = join(stateDir, "f1-home");
    mkdirSync(join(f1Home, ".codex"), { recursive: true });
    const f1Auth = join(f1Home, ".codex", "auth.json");
    writeFileSync(
      f1Auth,
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: "sk-exchanged-key",
        tokens: { access_token: `${jwtHeader}.${expPast}.sig`, refresh_token: "rt-1" },
        last_refresh: new Date(now - 3600_000).toISOString(),
      }),
    );
    assert.throws(
      () => checkBatchAuthCredentials(["codex"], { realHome: f1Home, realEnv: {}, parallel: 6, pendingJobsByAgent: new Map([["codex", 6]]), timeoutMs: 30 * 60_000, nowMs: now }),
      /single-use refresh token|--parallel 1/i,
    );
    const f1Run = join(stateDir, "f1-run");
    const prepF1 = prepareRunHome(f1Run, f1Home, "codex", {});
    writeFileSync(
      join(f1Run, ".codex", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: "sk-exchanged-key",
        tokens: { access_token: `${jwtHeader}.${expFuture}.sig`, refresh_token: "rt-2" },
        last_refresh: new Date(now).toISOString(),
      }),
    );
    const syncedF1 = await syncRefreshedAuthFiles(prepF1.authSyncRecords);
    assert.equal(syncedF1.length, 1, "chatgpt mode with exchanged OPENAI_API_KEY must sync refreshed OAuth tokens");
    const afterF1 = JSON.parse(readFileSync(f1Auth, "utf8"));
    assert.equal(afterF1.tokens.refresh_token, "rt-2");
    assert.equal(afterF1.OPENAI_API_KEY, "sk-exchanged-key");

    // Explicit `auth_mode: "apikey"` and missing `auth_mode` + `OPENAI_API_KEY` are NOT treated as expiring OAuth.
    writeFileSync(
      f1Auth,
      JSON.stringify({
        auth_mode: "apikey",
        OPENAI_API_KEY: "sk-direct-key",
        tokens: { access_token: `${jwtHeader}.${expPast}.sig`, refresh_token: "rt-ignored" },
      }),
    );
    assert.doesNotThrow(() =>
      checkBatchAuthCredentials(["codex"], { realHome: f1Home, realEnv: {}, parallel: 6, pendingJobsByAgent: new Map([["codex", 6]]), timeoutMs: 30 * 60_000, nowMs: now }),
    );
    writeFileSync(f1Auth, JSON.stringify({ OPENAI_API_KEY: "sk-legacy-key", tokens: { access_token: `${jwtHeader}.${expPast}.sig`, refresh_token: "rt-ignored" } }));
    assert.doesNotThrow(() =>
      checkBatchAuthCredentials(["codex"], { realHome: f1Home, realEnv: {}, parallel: 6, pendingJobsByAgent: new Map([["codex", 6]]), timeoutMs: 30 * 60_000, nowMs: now }),
    );

    // F5: No 12-hour cap on estimated batch window (126 jobs at --parallel 2 × 30 min = 31.5 h catches 13 h Codex token).
    writeFileSync(
      f1Auth,
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: `${jwtHeader}.${exp13h}.sig`, refresh_token: "rt-13h" },
        last_refresh: new Date(now).toISOString(),
      }),
    );
    assert.throws(
      () =>
        checkBatchAuthCredentials(["codex"], {
          realHome: f1Home,
          realEnv: {},
          parallel: 2,
          pendingJobsByAgent: new Map([["codex", 63]]),
          totalPendingJobs: 126,
          pendingFixtureCount: 7,
          timeoutMs: 30 * 60_000,
          nowMs: now,
        }),
      /1895 min|--parallel 1/,
    );

    // F2 & F3: Bare `GOOGLE_API_KEY` does NOT skip Gemini OAuth copy; `GEMINI_API_KEY` or `GOOGLE_GENAI_USE_VERTEXAI=true` does;
    // and `buildIsolatedEnv` sets `GEMINI_CLI_TRUST_WORKSPACE=true` for Gemini (only).
    const f2Home = join(stateDir, "f2-home");
    mkdirSync(join(f2Home, ".gemini"), { recursive: true });
    writeFileSync(join(f2Home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "g-at", refresh_token: "g-rt", expiry_date: now + 3600_000 }));
    const gBareRun = join(stateDir, "g-bare");
    prepareRunHome(gBareRun, f2Home, "gemini", { GOOGLE_API_KEY: "unrelated-maps-key" });
    assert.equal(existsSync(join(gBareRun, ".gemini", "oauth_creds.json")), true, "bare GOOGLE_API_KEY must not suppress Gemini OAuth copy");
    assert.equal(existsSync(join(gBareRun, ".gemini", "settings.json")), true, "bare GOOGLE_API_KEY must still write OAuth settings.json");
    const gVertexRun = join(stateDir, "g-vertex");
    prepareRunHome(gVertexRun, f2Home, "gemini", { GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_API_KEY: "vertex-key" });
    assert.equal(existsSync(join(gVertexRun, ".gemini", "oauth_creds.json")), false, "GOOGLE_GENAI_USE_VERTEXAI=true must skip Gemini OAuth copy");
    const gIsoEnv = buildIsolatedEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin", GEMINI_API_KEY: "gem-k" }, gVertexRun, { agent: "gemini", realHome: f2Home });
    assert.equal(gIsoEnv.GEMINI_CLI_TRUST_WORKSPACE, "true", "Gemini isolated env must enable GEMINI_CLI_TRUST_WORKSPACE=true");
    const cIsoEnv = buildIsolatedEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin" }, gVertexRun, { agent: "claude", realHome: f2Home });
    assert.equal(cIsoEnv.GEMINI_CLI_TRUST_WORKSPACE, undefined);

    // F8: `ANTHROPIC_AUTH_TOKEN` counts as a working Claude env credential (skips OAuth copy and satisfies guard).
    const f8Home = join(stateDir, "f8-home");
    mkdirSync(join(f8Home, ".claude"), { recursive: true });
    writeFileSync(join(f8Home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: now - 60_000 } }));
    const f8Run = join(stateDir, "f8-run");
    prepareRunHome(f8Run, f8Home, "claude", { ANTHROPIC_AUTH_TOKEN: "tok-auth-bearer" });
    assert.equal(existsSync(join(f8Run, ".claude", ".credentials.json")), false);
    assert.doesNotThrow(() =>
      checkBatchAuthCredentials(["claude"], { realHome: f8Home, realEnv: { ANTHROPIC_AUTH_TOKEN: "tok-auth-bearer" }, parallel: 2, pendingJobsByAgent: new Map([["claude", 4]]), timeoutMs: 30 * 60_000, nowMs: now }),
    );

    // F6: `persistSurvivors` preserves `authSync` when creating or updating `agent-process.json`.
    const f6File = join(stateDir, "f6-agent-process.json");
    const sampleAuthSync = [{ agent: "claude", src: "/tmp/s", dest: "/tmp/d", beforeSha256: "abc" }];
    persistSurvivors(f6File, [{ pid: 999999, start: "123" }], { fixture: "csvtool", id: "csvtool.claude.without.1", authSync: sampleAuthSync });
    assert.deepEqual(JSON.parse(readFileSync(f6File, "utf8")).authSync, sampleAuthSync);

    // F4 & F7: `syncAbandonedAuthFiles` stops a surviving detached orphan agent BEFORE syncing so it cannot race later,
    // and marks `authSyncedAt` so a second call after the host rotates `rt-2 -> rt-3` emits ZERO false warnings.
    const f4Batch = join(stateDir, "f4-batch");
    const f4RunDir = join(f4Batch, "runs", "csvtool.claude.without.1");
    const f4Base = join(stateDir, "f4-base");
    const f4Repo = join(f4Base, "csvtool");
    const f4RunHome = join(f4Base, "home");
    mkdirSync(f4RunDir, { recursive: true });
    mkdirSync(f4Repo, { recursive: true });
    const f4HostHome = join(stateDir, "f4-host-home");
    mkdirSync(join(f4HostHome, ".claude"), { recursive: true });
    const f4HostCreds = join(f4HostHome, ".claude", ".credentials.json");
    writeFileSync(f4HostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-1", refreshToken: "rt-1", expiresAt: now - 1000 } }), { mode: 0o600 });
    const prepF4 = prepareRunHome(f4RunHome, f4HostHome, "claude", {});
    // Simulate refreshed token in abandoned runHome AND an orphaned detached process still alive.
    writeFileSync(join(f4RunHome, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-2", refreshToken: "rt-2", expiresAt: now + 3600_000 } }), { mode: 0o600 });
    const orphanTok = "r64-orphan-tok";
    const orphan = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [RUN_TOKEN_ENV]: orphanTok },
    });
    const orphanStart = pidGuard.trackChild(orphan);
    const baseSt = lstatSync(f4Base);
    const repoSt = lstatSync(f4Repo);
    writeFileSync(
      join(f4RunDir, "agent-process.json"),
      JSON.stringify({
        pid: orphan.pid,
        start: orphanStart,
        runToken: orphanTok,
        fixture: "csvtool",
        id: "csvtool.claude.without.1",
        repo: f4Repo,
        base: f4Base,
        baseDev: baseSt.dev,
        baseIno: baseSt.ino,
        repoDev: repoSt.dev,
        repoIno: repoSt.ino,
        authSync: prepF4.authSyncRecords,
      }),
    );
    const syncedF4 = await syncAbandonedAuthFiles(f4Batch);
    assert.equal(syncedF4.length, 1);
    assert.equal(JSON.parse(readFileSync(f4HostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2");
    // Orphan process must have been stopped before returning.
    let orphanAlive = false;
    try {
      process.kill(orphan.pid, 0);
      orphanAlive = true;
    } catch {}
    assert.equal(orphanAlive, false, "syncAbandonedAuthFiles must stop surviving abandoned agent before syncing");
    assert.ok(JSON.parse(readFileSync(join(f4RunDir, "agent-process.json"), "utf8")).authSyncedAt, "authSyncedAt must be persisted");

    // Now host rotates rt-2 -> rt-3; calling syncAbandonedAuthFiles again must emit ZERO false warnings.
    writeFileSync(f4HostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-3", refreshToken: "rt-3", expiresAt: now + 7200_000 } }), { mode: 0o600 });
    const warns = [];
    const origErr = console.error;
    console.error = (...a) => warns.push(a.join(" "));
    try {
      const resync = await syncAbandonedAuthFiles(f4Batch);
      assert.deepEqual(resync, []);
    } finally {
      console.error = origErr;
    }
    assert.deepEqual(warns, [], `repeat syncAbandonedAuthFiles must emit zero false warnings, got: ${JSON.stringify(warns)}`);
    assert.equal(JSON.parse(readFileSync(f4HostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-3");
  } finally {
    pidGuard.cleanupAll();
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R65 (Opus R64 F1-F5): strict Gemini Vertex env auth, already-synced authSyncedAt marking, refused-orphan throw, recoverFixtureVerifiers authSyncedAt skip, and single-fixture effectiveSlots=1", { timeout: 120_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r65-"));
  const pidGuard = createPidGuard();
  try {
    const now = Date.now();
    // F1: All three failing Vertex rows still copy Gemini OAuth creds, while complete Vertex configs skip them.
    const gHost = join(stateDir, "g-host");
    mkdirSync(join(gHost, ".gemini"), { recursive: true });
    writeFileSync(join(gHost, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "g-at", refresh_token: "g-rt", expiry_date: now + 3600_000 }));
    const adcFile = join(stateDir, "adc.json");
    writeFileSync(adcFile, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" }));

    // Row 1: `=true`, project + location set, NO `GOOGLE_APPLICATION_CREDENTIALS` -> MUST copy OAuth creds.
    const gRow1 = join(stateDir, "g-row1");
    prepareRunHome(gRow1, gHost, "gemini", { GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_CLOUD_PROJECT: "proj", GOOGLE_CLOUD_LOCATION: "us-central1" });
    assert.equal(existsSync(join(gRow1, ".gemini", "oauth_creds.json")), true, "Vertex without GOOGLE_APPLICATION_CREDENTIALS must keep OAuth copy");

    // Row 2: `=TRUE` (wrong case — Gemini checks exact `"true"`) -> MUST copy OAuth creds.
    const gRow2 = join(stateDir, "g-row2");
    prepareRunHome(gRow2, gHost, "gemini", { GOOGLE_GENAI_USE_VERTEXAI: "TRUE", GOOGLE_API_KEY: "k" });
    assert.equal(existsSync(join(gRow2, ".gemini", "oauth_creds.json")), true, "GOOGLE_GENAI_USE_VERTEXAI=TRUE must not skip OAuth copy");

    // Row 3: `=true` with no API key and no project/location -> MUST copy OAuth creds.
    const gRow3 = join(stateDir, "g-row3");
    prepareRunHome(gRow3, gHost, "gemini", { GOOGLE_GENAI_USE_VERTEXAI: "true" });
    assert.equal(existsSync(join(gRow3, ".gemini", "oauth_creds.json")), true, "bare GOOGLE_GENAI_USE_VERTEXAI=true must not skip OAuth copy");

    // Positive Vertex ADC: `=true` + project + location + readable `GOOGLE_APPLICATION_CREDENTIALS` -> skips OAuth copy.
    const gVertexAdc = join(stateDir, "g-vertex-adc");
    prepareRunHome(gVertexAdc, gHost, "gemini", {
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "proj",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: adcFile,
    });
    assert.equal(existsSync(join(gVertexAdc, ".gemini", "oauth_creds.json")), false, "complete Vertex + readable GOOGLE_APPLICATION_CREDENTIALS must skip OAuth copy");

    // Unreadable/missing `GOOGLE_APPLICATION_CREDENTIALS` -> MUST NOT skip OAuth copy.
    const gVertexMissingAdc = join(stateDir, "g-vertex-missing-adc");
    prepareRunHome(gVertexMissingAdc, gHost, "gemini", {
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "proj",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: join(stateDir, "nonexistent-adc.json"),
    });
    assert.equal(existsSync(join(gVertexMissingAdc, ".gemini", "oauth_creds.json")), true, "missing GOOGLE_APPLICATION_CREDENTIALS must keep OAuth copy");

    // F4: Single pending fixture (`pendingFixtureCount: 1`) cannot run two jobs concurrently (`effectiveSlots === 1`),
    // so `checkBatchAuthCredentials` must NOT falsely reject 3 Claude jobs at `--parallel 2`.
    const cHost = join(stateDir, "c-host");
    mkdirSync(join(cHost, ".claude"), { recursive: true });
    const cCreds = join(cHost, ".claude", ".credentials.json");
    writeFileSync(cCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-1", refreshToken: "rt-1", expiresAt: now + 50 * 60_000 } }), { mode: 0o600 });
    assert.doesNotThrow(() =>
      checkBatchAuthCredentials(["claude"], {
        realHome: cHost,
        realEnv: {},
        parallel: 2,
        pendingJobsByAgent: new Map([["claude", 3]]),
        totalPendingJobs: 3,
        pendingFixtureCount: 1,
        timeoutMs: 30 * 60_000,
        nowMs: now,
      }),
    );

    // F2 & F3b: When host ALREADY holds `rt-2` (e.g. synced by `runOne` before leaving `agent-process.json`),
    // `syncAbandonedAuthFiles` marks `authSyncedAt` so rotating host to `rt-3` produces ZERO warnings in both
    // subsequent `syncAbandonedAuthFiles` and `recoverFixtureVerifiers`.
    const b2 = join(stateDir, "b2-batch");
    const b2RunDir = join(b2, "runs", "csvtool.claude.without.1");
    const b2Base = join(stateDir, "b2-base");
    const b2Repo = join(b2Base, "csvtool");
    const b2RunHome = join(b2Base, "home");
    mkdirSync(b2RunDir, { recursive: true });
    mkdirSync(b2Repo, { recursive: true });
    const prepB2 = prepareRunHome(b2RunHome, cHost, "claude", {});
    // Both runHome and host already hold `rt-2` (simulating `runOne` synced `rt-2` then retained `agent-process.json`).
    writeFileSync(join(b2RunHome, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-2", refreshToken: "rt-2", expiresAt: now + 4 * 3600_000 } }), { mode: 0o600 });
    writeFileSync(cCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-2", refreshToken: "rt-2", expiresAt: now + 4 * 3600_000 } }), { mode: 0o600 });
    const b2BaseSt = lstatSync(b2Base);
    const b2RepoSt = lstatSync(b2Repo);
    writeFileSync(
      join(b2RunDir, "agent-process.json"),
      JSON.stringify({
        pid: null,
        start: null,
        runToken: null,
        fixture: "csvtool",
        id: "csvtool.claude.without.1",
        repo: b2Repo,
        base: b2Base,
        baseDev: b2BaseSt.dev,
        baseIno: b2BaseSt.ino,
        repoDev: b2RepoSt.dev,
        repoIno: b2RepoSt.ino,
        authSync: prepB2.authSyncRecords,
      }),
    );
    await syncAbandonedAuthFiles(b2);
    assert.ok(JSON.parse(readFileSync(join(b2RunDir, "agent-process.json"), "utf8")).authSyncedAt, "already-synced record must be marked authSyncedAt");

    // Host rotates to `rt-3`; BOTH `syncAbandonedAuthFiles` AND `recoverFixtureVerifiers` must emit ZERO false warnings!
    writeFileSync(cCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-3", refreshToken: "rt-3", expiresAt: now + 8 * 3600_000 } }), { mode: 0o600 });
    const warns = [];
    const origErr = console.error;
    console.error = (...a) => warns.push(a.join(" "));
    try {
      await syncAbandonedAuthFiles(b2);
      await recoverFixtureVerifiers(b2, "csvtool");
    } finally {
      console.error = origErr;
    }
    assert.deepEqual(warns, [], `authSyncedAt must suppress repeat warnings in syncAbandonedAuthFiles and recoverFixtureVerifiers, got: ${JSON.stringify(warns)}`);
    assert.equal(existsSync(b2Base), false, "recoverFixtureVerifiers must still delete abandoned base");
    assert.equal(JSON.parse(readFileSync(cCreds, "utf8")).claudeAiOauth.refreshToken, "rt-3");

    // F3a: `syncAbandonedAuthFiles` MUST throw "cannot resume safely" (preserving survivors and authSync) when an
    // abandoned run's recorded process cannot be stopped (e.g. matching PID+start now carries a conflicting runToken).
    if (process.platform === "linux") {
      const b3 = join(stateDir, "b3-batch");
      const b3RunDir = join(b3, "runs", "csvtool.claude.without.1");
      const b3Base = join(stateDir, "b3-base");
      const b3Repo = join(b3Base, "csvtool");
      const b3RunHome = join(b3Base, "home");
      mkdirSync(b3RunDir, { recursive: true });
      mkdirSync(b3Repo, { recursive: true });
      const prepB3 = prepareRunHome(b3RunHome, cHost, "claude", {});
      const conflictingProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r65" },
      });
      const conflictingStart = pidGuard.trackChild(conflictingProc);
      const b3BaseSt = lstatSync(b3Base);
      const b3RepoSt = lstatSync(b3Repo);
      const b3AgentFile = join(b3RunDir, "agent-process.json");
      writeFileSync(
        b3AgentFile,
        JSON.stringify({
          pid: conflictingProc.pid,
          start: conflictingStart,
          runToken: "tok-mine-r65",
          fixture: "csvtool",
          id: "csvtool.claude.without.1",
          repo: b3Repo,
          base: b3Base,
          baseDev: b3BaseSt.dev,
          baseIno: b3BaseSt.ino,
          repoDev: b3RepoSt.dev,
          repoIno: b3RepoSt.ino,
          authSync: prepB3.authSyncRecords,
        }),
      );
      await assert.rejects(() => syncAbandonedAuthFiles(b3), /cannot resume safely/i);
      const savedB3 = JSON.parse(readFileSync(b3AgentFile, "utf8"));
      assert.ok(Array.isArray(savedB3.survivors) && savedB3.survivors.some((s) => s.pid === conflictingProc.pid));
      assert.deepEqual(savedB3.authSync, prepB3.authSyncRecords);
      pidGuard.killPid(conflictingProc.pid, { group: true });
    }
  } finally {
    pidGuard.cleanupAll();
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R66 (Opus R65 F1 & F2): cleanup-failed keeps live-orphan guard active and syncs later rt-2->rt-3 refresh, plus strict Gemini path/precedence", { timeout: 120_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r66-"));
  const pidGuard = createPidGuard();
  const sb = sandbox();
  const testEnv = { ...sb.env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    delete testEnv[k];
  }
  const batchOut = join(stateDir, "batch-r66");
  try {
    const now = Date.now();
    // F2: Relative or space-padded `GOOGLE_APPLICATION_CREDENTIALS`, and `GEMINI_API_KEY` paired with incomplete
    // `GOOGLE_GENAI_USE_VERTEXAI=true`, must NOT skip Gemini OAuth copy.
    const gHost = join(stateDir, "g-host");
    mkdirSync(join(gHost, ".gemini"), { recursive: true });
    writeFileSync(join(gHost, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "g-at", refresh_token: "g-rt", expiry_date: now + 3600_000 }));
    const absAdc = join(stateDir, "adc.json");
    writeFileSync(absAdc, JSON.stringify({ type: "authorized_user" }));

    const gPadded = join(stateDir, "g-padded");
    prepareRunHome(gPadded, gHost, "gemini", {
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "proj",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: ` ${absAdc} `,
    });
    assert.equal(existsSync(join(gPadded, ".gemini", "oauth_creds.json")), true, "space-padded GOOGLE_APPLICATION_CREDENTIALS must keep OAuth copy");

    const gRel = join(stateDir, "g-rel");
    prepareRunHome(gRel, gHost, "gemini", {
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "proj",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: "package.json",
    });
    assert.equal(existsSync(join(gRel, ".gemini", "oauth_creds.json")), true, "relative GOOGLE_APPLICATION_CREDENTIALS must keep OAuth copy");

    const gConflict = join(stateDir, "g-vertex-precedence");
    prepareRunHome(gConflict, gHost, "gemini", {
      GEMINI_API_KEY: "gem-key",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
    });
    assert.equal(existsSync(join(gConflict, ".gemini", "oauth_creds.json")), true, "incomplete Vertex takes precedence over GEMINI_API_KEY and must keep OAuth copy");

    // F1: End-to-end reproduction of Opus R65 F1 on Linux:
    // 1. Run `csvtool`: mock `claude` refreshes rt-1 -> rt-2, spawns a detached child that waits for `trackTree`
    //    (using a 5s+ delay via real run) and re-execs with a conflicting RUN_TOKEN_ENV -> run ends as cleanup-failed,
    //    syncs rt-2 to host, updates authSync to rt-2's hashes, and MUST NOT set authSyncedAt.
    // 2. Resume `--fixtures tinyledger` while the conflicting child is alive -> MUST exit non-zero (`cannot resume safely`)
    //    without starting tinyledger.
    // 3. The conflicting child refreshes rt-2 -> rt-3 inside the abandoned runHome and exits; resume `csvtool` ->
    //    MUST sync rt-3 to host, clean abandoned base, emit zero false warnings, and succeed (exit 0)!
    if (process.platform === "linux") {
      const provPath = join(stateDir, "prov.json");
      const orphanPidPath = join(stateDir, "orphan.pid");
      const orphanTriggerPath = join(stateDir, "orphan.trigger");
      const orphanDonePath = join(stateDir, "orphan.done");
      const hostCreds = join(testEnv.HOME, ".claude", ".credentials.json");
      const expFuture = now + 6 * 3600_000;
      writeFileSync(provPath, JSON.stringify({ activeAccess: "invalid", activeRefresh: "rt-1", used: [], refreshes: 0 }));
      writeFileSync(hostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-exp", refreshToken: "rt-1", expiresAt: now - 60_000 } }), { mode: 0o600 });

      // Use a small python helper so os.execvpe truly preserves the exact PID + start time in /proc!
      const orphanPy = join(stateDir, "orphan.py");
      writeFileSync(
        orphanPy,
        `import json, os, sys, time
cred_path = sys.argv[1]
state_dir = ${JSON.stringify(stateDir)}
if os.environ.get(${JSON.stringify(RUN_TOKEN_ENV)}) != "tok-conflict-r66":
    time.sleep(5.5)
    env = dict(os.environ)
    env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-conflict-r66"
    os.execvpe(sys.executable, [sys.executable, __file__, cred_path], env)
else:
    open(${JSON.stringify(orphanPidPath)}, "w").write(str(os.getpid()))
    deadline = time.time() + 30.0
    while not os.path.exists(${JSON.stringify(orphanTriggerPath)}):
        if time.time() >= deadline or not os.path.isdir(state_dir):
            sys.exit(0)
        time.sleep(0.04)
    state = json.load(open(${JSON.stringify(provPath)}))
    creds = json.load(open(cred_path))
    state["used"].append(creds["claudeAiOauth"]["refreshToken"])
    state["refreshes"] += 1
    state["activeAccess"] = f"at-live-{state['refreshes']}"
    state["activeRefresh"] = f"rt-{state['refreshes'] + 1}"
    json.dump(state, open(${JSON.stringify(provPath)}, "w"))
    creds["claudeAiOauth"]["accessToken"] = state["activeAccess"]
    creds["claudeAiOauth"]["refreshToken"] = state["activeRefresh"]
    creds["claudeAiOauth"]["expiresAt"] = ${expFuture}
    json.dump(creds, open(cred_path, "w"), indent=2)
    open(${JSON.stringify(orphanDonePath)}, "w").write("done")
`,
      );
      const mockClaude = join(sb.base, "bin", "claude");
      writeFileSync(
        mockClaude,
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const credPath = path.join(process.env.HOME, ".claude", ".credentials.json");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(provPath)}, "utf8"));
const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
const oauth = creds.claudeAiOauth;
if (oauth.expiresAt <= Date.now() || oauth.accessToken !== state.activeAccess) {
  if (oauth.refreshToken !== state.activeRefresh || state.used.includes(oauth.refreshToken)) {
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 refresh token was already used" }));
    process.exit(1);
  }
  state.used.push(oauth.refreshToken);
  state.refreshes += 1;
  state.activeAccess = "at-live-" + state.refreshes;
  state.activeRefresh = "rt-" + (state.refreshes + 1);
  fs.writeFileSync(${JSON.stringify(provPath)}, JSON.stringify(state));
  creds.claudeAiOauth = { ...oauth, accessToken: state.activeAccess, refreshToken: state.activeRefresh, expiresAt: ${expFuture} };
  // Write compact JSON (distinct from syncRefreshedAuthFiles's pretty-printed mergedRaw) so R66 also verifies
  // that nextRecord.beforeSha256 hashes the merged host bytes rather than the raw runHome bytes (Opus R66 F3).
  fs.writeFileSync(credPath, JSON.stringify(creds), { mode: 0o600 });
  if (state.refreshes === 1) {
    const child = spawn("python3", [${JSON.stringify(orphanPy)}, credPath], { detached: true, stdio: "ignore" });
    child.unref();
    // Wait until the child has re-exec'd with the conflicting token before exiting so sweep hits cleanup-failed.
    const waitLoop = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(orphanPidPath)})) {
        clearInterval(waitLoop);
        console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
        process.exit(0);
      }
    }, 50);
    return;
  }
}
fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
`,
        { mode: 0o755 },
      );

      // Step 1: Run csvtool -> refreshes rt-1 -> rt-2, exits cleanup-failed with live conflicting orphan.
      const r1 = await harness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        testEnv,
      );
      if (existsSync(orphanPidPath)) {
        const p = Number.parseInt(readFileSync(orphanPidPath, "utf8").trim(), 10);
        if (Number.isInteger(p) && p > 1) pidGuard.track(p);
      }
      assert.equal(r1.code, 3, `step 1 must stop on cleanup-failed: ${r1.out}`);
      assert.equal(existsSync(orphanPidPath), true, "orphan child must have re-exec'd");
      const orphanPid = Number.parseInt(readFileSync(orphanPidPath, "utf8").trim(), 10);
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2", "rt-2 must be synced to host on cleanup-failed");
      const procRec1 = JSON.parse(readFileSync(join(batchOut, "runs", "csvtool.claude.without.1", "agent-process.json"), "utf8"));
      assert.equal(procRec1.authSyncedAt, undefined, "cleanup-failed MUST NOT set authSyncedAt while orphan lives");

      // Step 2: Resume tinyledger while orphan is still alive -> MUST refuse with `cannot resume safely`!
      const r2 = await harness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "tinyledger", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        testEnv,
      );
      assert.notEqual(r2.code, 0, `step 2 must refuse while orphan is alive: ${r2.out}`);
      assert.match(r2.out, /cannot resume safely/i);
      assert.equal(existsSync(join(batchOut, "runs", "tinyledger.claude.without.1", "result.json")), false, "tinyledger must not run while orphan lives");

      // Step 3: Orphan refreshes rt-2 -> rt-3 inside abandoned home and exits cleanly.
      writeFileSync(orphanTriggerPath, "go");
      for (let i = 0; i < 120 && !existsSync(orphanDonePath); i++) await new Promise((r) => setTimeout(r, 40));
      assert.equal(existsSync(orphanDonePath), true, "orphan must finish rt-2 -> rt-3 refresh");
      // Wait for orphan process to actually exit.
      for (let i = 0; i < 80; i++) {
        try {
          process.kill(orphanPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          break;
        }
      }
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2", "host still holds rt-2 before resume");

      // Step 4: Resume csvtool -> must sync rt-3 from abandoned home, emit zero warnings, and succeed!
      const r3 = await harness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        testEnv,
      );
      assert.equal(r3.code, 0, `step 4 resume must recover rt-3 and succeed: ${r3.out}`);
      assert.equal(/could not sync/i.test(r3.out), false, `step 4 must emit zero sync warnings: ${r3.out}`);
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-3", "host must now hold rt-3");
    }
  } finally {
    const orphanPidFallback = join(stateDir, "orphan.pid");
    if (existsSync(orphanPidFallback)) {
      const p = Number.parseInt(readFileSync(orphanPidFallback, "utf8").trim(), 10);
      if (Number.isInteger(p) && p > 1) pidGuard.track(p);
    }
    pidGuard.cleanupAll();
    if (existsSync(join(batchOut, "runs"))) {
      for (const id of readdirSync(join(batchOut, "runs"))) {
        for (const fname of ["result.json", "agent-process.json"]) {
          try {
            const r = JSON.parse(readFileSync(join(batchOut, "runs", id, fname), "utf8"));
            if (r?.base && existsSync(r.base)) {
              chmodTreeWritable(r.base);
              rmSync(r.base, { recursive: true, force: true });
            }
          } catch {}
        }
      }
    }
    chmodTreeWritable(sb.base);
    rmSync(sb.base, { recursive: true, force: true });
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R67 (Opus R66 F1): multi-runner OAuth race guards cover in-flight sibling runs, simultaneous slot reservation, and mid-wait runner crash", { timeout: 120_000 }, async () => {
  const sb = sandbox();
  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r67-"));
  const pidGuard = createPidGuard();
  const batches = [];
  const baseEnv = { ...sb.env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]) delete baseEnv[k];
  const hostCreds = join(baseEnv.HOME, ".claude", ".credentials.json");
  mkdirSync(dirname(hostCreds), { recursive: true });
  const now = Date.now();
  const expFuture = now + 6 * 3600_000;

  const spawnHarness = (args, env) => {
    const child = spawn(process.execPath, [HARNESS, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pidGuard.trackChild(child, { group: false });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      out += d.toString();
    });
    const done = new Promise((res) => child.on("close", (code, signal) => res({ code, signal, get out() { return out; } })));
    return { child, done, getOut: () => out };
  };

  try {
    // Part 1: Staggered healthy runners on the same `--out` with `--parallel 2` and expired single-use OAuth.
    // Runner A starts `csvtool`; while A is in flight, Runner B starts `tinyledger` and MUST exit 2 at startup
    // without launching `tinyledger` or racing on `rt-1`.
    {
      const batchOut = join(stateDir, "batch-staggered");
      batches.push(batchOut);
      const provPath = join(stateDir, "prov1.json");
      const aRunningPath = join(stateDir, "a1.running");
      const aReleasePath = join(stateDir, "a1.release");
      writeFileSync(provPath, JSON.stringify({ activeAccess: "invalid", activeRefresh: "rt-1", used: [], refreshes: 0 }));
      writeFileSync(hostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-exp", refreshToken: "rt-1", expiresAt: now - 60_000 } }), { mode: 0o600 });
      writeFileSync(
        join(sb.base, "bin", "claude"),
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const credPath = path.join(process.env.HOME, ".claude", ".credentials.json");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(provPath)}, "utf8"));
const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
const oauth = creds.claudeAiOauth;
if (oauth.expiresAt <= Date.now() || oauth.accessToken !== state.activeAccess) {
  if (oauth.refreshToken !== state.activeRefresh || state.used.includes(oauth.refreshToken)) {
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 refresh token already used" }));
    process.exit(1);
  }
  state.used.push(oauth.refreshToken);
  state.refreshes += 1;
  state.activeAccess = "at-live-" + state.refreshes;
  state.activeRefresh = "rt-" + (state.refreshes + 1);
  fs.writeFileSync(${JSON.stringify(provPath)}, JSON.stringify(state));
  creds.claudeAiOauth = { ...oauth, accessToken: state.activeAccess, refreshToken: state.activeRefresh, expiresAt: ${expFuture} };
  fs.writeFileSync(credPath, JSON.stringify(creds, null, 2) + "\\n", { mode: 0o600 });
}
fs.writeFileSync(${JSON.stringify(aRunningPath)}, String(process.pid));
const deadline = Date.now() + 20_000;
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(aReleasePath)}) || Date.now() >= deadline) {
    clearInterval(timer);
    fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
    console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
    process.exit(0);
  }
}, 40);
`,
        { mode: 0o755 },
      );

      const runnerA = spawnHarness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool", "--runs", "1", "--parallel", "2", "--timeout-min", "1"],
        baseEnv,
      );
      for (let i = 0; i < 150 && !existsSync(aRunningPath); i++) await new Promise((r) => setTimeout(r, 40));
      assert.equal(existsSync(aRunningPath), true, "Runner A must enter in-flight state");

      const runnerB = await harness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "tinyledger", "--runs", "1", "--parallel", "2", "--timeout-min", "1"],
        baseEnv,
      );
      writeFileSync(aReleasePath, "go");
      const resA = await runnerA.done;
      assert.equal(runnerB.code, 2, `staggered Runner B must fail fast with exit 2 while Runner A is in flight: ${runnerB.out}`);
      assert.match(runnerB.out, /single-use refresh token/i);
      assert.equal(runnerB.out.includes("job(s) to run"), false, `staggered Runner B must fail fast at startup before scheduling: ${runnerB.out}`);
      assert.equal(existsSync(join(batchOut, "runs", "tinyledger.claude.without.1")), false, "Runner B must not create tinyledger run dir");
      assert.equal(resA.code, 0, `Runner A must succeed cleanly: ${resA.out}`);
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2");
    }

    // Part 2: Simultaneous two-runner startup closed under `locks/slots.lock` via `reserveRunSlot`.
    {
      const slotOut = join(stateDir, "batch-slot-unit");
      batches.push(slotOut);
      writeFileSync(hostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-exp", refreshToken: "rt-1", expiresAt: now - 60_000 } }), { mode: 0o600 });
      const slotA = reserveRunSlot(slotOut, { fixture: "csvtool", agent: "claude", arm: "without", n: 1 }, 2, {
        realHome: baseEnv.HOME,
        realEnv: baseEnv,
        timeoutMs: 60_000,
      });
      assert.ok(slotA, "first slot reservation with 0 in-flight must succeed");
      try {
        assert.throws(
          () =>
            reserveRunSlot(slotOut, { fixture: "tinyledger", agent: "claude", arm: "without", n: 1 }, 2, {
              realHome: baseEnv.HOME,
              realEnv: baseEnv,
              timeoutMs: 60_000,
            }),
          /single-use refresh token/i,
          "second simultaneous slot reservation for same agent must reject expiring OAuth under slots.lock",
        );
        assert.equal(existsSync(join(slotOut, "runs", "tinyledger.claude.without.1", "started")), false, "rejected slot must not write started");
        assert.equal(existsSync(join(slotOut, "locks", "tinyledger.json")), false, "rejected slot must release fixture lock");
      } finally {
        rmSync(slotA.startedFile, { force: true });
        slotA.releaseFixture();
      }

      // End-to-end simultaneous launch of two runners with `--parallel 2` and expired OAuth:
      // Delay `--version` 250ms so both runners pass startup before either writes `started`, then race at `slots.lock`.
      // Exactly one runner must succeed (exit 0, syncing `rt-2`), and the other must exit 2 with ZERO 401 errors.
      const batchSim = join(stateDir, "batch-simultaneous");
      batches.push(batchSim);
      const provSimPath = join(stateDir, "prov2.json");
      writeFileSync(provSimPath, JSON.stringify({ activeAccess: "invalid", activeRefresh: "rt-1", used: [], refreshes: 0, errors401: 0 }));
      writeFileSync(hostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-exp", refreshToken: "rt-1", expiresAt: now - 60_000 } }), { mode: 0o600 });
      writeFileSync(
        join(sb.base, "bin", "claude"),
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) {
  setTimeout(() => { console.log("2.1.346 (Claude Code)"); process.exit(0); }, 250);
  return;
}
const credPath = path.join(process.env.HOME, ".claude", ".credentials.json");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(provSimPath)}, "utf8"));
const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
const oauth = creds.claudeAiOauth;
if (oauth.expiresAt <= Date.now() || oauth.accessToken !== state.activeAccess) {
  if (oauth.refreshToken !== state.activeRefresh || state.used.includes(oauth.refreshToken)) {
    state.errors401 += 1;
    fs.writeFileSync(${JSON.stringify(provSimPath)}, JSON.stringify(state));
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 refresh token already used" }));
    process.exit(1);
  }
  state.used.push(oauth.refreshToken);
  state.refreshes += 1;
  state.activeAccess = "at-live-" + state.refreshes;
  state.activeRefresh = "rt-" + (state.refreshes + 1);
  fs.writeFileSync(${JSON.stringify(provSimPath)}, JSON.stringify(state));
  creds.claudeAiOauth = { ...oauth, accessToken: state.activeAccess, refreshToken: state.activeRefresh, expiresAt: ${expFuture} };
  fs.writeFileSync(credPath, JSON.stringify(creds, null, 2) + "\\n", { mode: 0o600 });
}
setTimeout(() => {
  fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
  console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
  process.exit(0);
}, 500);
`,
        { mode: 0o755 },
      );

      const simA = spawnHarness(
        ["run", "--out", batchSim, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool", "--runs", "1", "--parallel", "2", "--timeout-min", "1"],
        baseEnv,
      );
      const simB = spawnHarness(
        ["run", "--out", batchSim, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "tinyledger", "--runs", "1", "--parallel", "2", "--timeout-min", "1"],
        baseEnv,
      );
      const [simResA, simResB] = await Promise.all([simA.done, simB.done]);
      const codes = [simResA.code, simResB.code].sort((a, b) => a - b);
      const provSim = JSON.parse(readFileSync(provSimPath, "utf8"));
      assert.equal(provSim.errors401, 0, `simultaneous runners must produce zero 401 refresh races (A=${simResA.code}, B=${simResB.code})`);
      assert.deepEqual(codes, [0, 2], `one simultaneous runner must succeed (0) and the other fail fast (2), got [${codes}] (A: ${simResA.out} | B: ${simResB.out})`);
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2");
    }

    // Part 3: Runner A killed (`SIGKILL`) while Runner B waits for a slot (both `--parallel 1`).
    // Runner A's surviving detached agent refreshes `rt-1 -> rt-2` and stays alive. When Runner B wakes up,
    // `syncAbandonedAuthFiles(out)` before `runOne` MUST kill A's surviving agent, sync `rt-2` to host,
    // and run `tinyledger` cleanly with `rt-2` (zero 401s, zero sync warnings).
    {
      const batchCrash = join(stateDir, "batch-crash-wait");
      batches.push(batchCrash);
      const provCrashPath = join(stateDir, "prov3.json");
      const aAgentPidPath = join(stateDir, "a3.agent.pid");
      const aRefreshedPath = join(stateDir, "a3.refreshed");
      writeFileSync(provCrashPath, JSON.stringify({ activeAccess: "invalid", activeRefresh: "rt-1", used: [], refreshes: 0, errors401: 0, seenByB: null }));
      writeFileSync(hostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-exp", refreshToken: "rt-1", expiresAt: now - 60_000 } }), { mode: 0o600 });
      writeFileSync(
        join(sb.base, "bin", "claude"),
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const credPath = path.join(process.env.HOME, ".claude", ".credentials.json");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(provCrashPath)}, "utf8"));
const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
const oauth = creds.claudeAiOauth;
const isCsvtool = path.basename(process.cwd()) === "csvtool";
if (!isCsvtool) {
  state.seenByB = { accessToken: oauth.accessToken, refreshToken: oauth.refreshToken };
  fs.writeFileSync(${JSON.stringify(provCrashPath)}, JSON.stringify(state));
}
if (oauth.expiresAt <= Date.now() || oauth.accessToken !== state.activeAccess) {
  if (oauth.refreshToken !== state.activeRefresh || state.used.includes(oauth.refreshToken)) {
    state.errors401 += 1;
    fs.writeFileSync(${JSON.stringify(provCrashPath)}, JSON.stringify(state));
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "HTTP 401 refresh token already used" }));
    process.exit(1);
  }
  state.used.push(oauth.refreshToken);
  state.refreshes += 1;
  state.activeAccess = "at-live-" + state.refreshes;
  state.activeRefresh = "rt-" + (state.refreshes + 1);
  fs.writeFileSync(${JSON.stringify(provCrashPath)}, JSON.stringify(state));
  creds.claudeAiOauth = { ...oauth, accessToken: state.activeAccess, refreshToken: state.activeRefresh, expiresAt: ${expFuture} };
  fs.writeFileSync(credPath, JSON.stringify(creds, null, 2) + "\\n", { mode: 0o600 });
}
if (isCsvtool) {
  fs.writeFileSync(${JSON.stringify(aAgentPidPath)}, String(process.pid));
  fs.writeFileSync(${JSON.stringify(aRefreshedPath)}, "done");
  // Stay alive (with bounded 45s failsafe) until Runner B's pre-job syncAbandonedAuthFiles kills us.
  setTimeout(() => process.exit(0), 45_000);
  return;
}
fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
`,
        { mode: 0o755 },
      );

      const crashA = spawnHarness(
        ["run", "--out", batchCrash, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        baseEnv,
      );
      for (let i = 0; i < 150 && !existsSync(aRefreshedPath); i++) await new Promise((r) => setTimeout(r, 40));
      assert.equal(existsSync(aRefreshedPath), true, "Runner A's agent must refresh rt-1 -> rt-2");
      const aAgentPid = Number.parseInt(readFileSync(aAgentPidPath, "utf8").trim(), 10);
      pidGuard.track(aAgentPid);

      // Start Runner B while Runner A is alive so Runner B passes startup syncAbandonedAuthFiles and waits for slot 1.
      const crashB = spawnHarness(
        ["run", "--out", batchCrash, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "tinyledger", "--runs", "1", "--parallel", "1", "--timeout-min", "1"],
        baseEnv,
      );
      for (let i = 0; i < 150 && !crashB.getOut().includes("1 job(s) to run, at most 1 at once"); i++) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.match(crashB.getOut(), /1 job\(s\) to run, at most 1 at once/, "Runner B must have passed startup and entered schedule wait");

      // Wait briefly so Runner B has definitely executed its first blocked `gate()` attempt, then SIGKILL Runner A.
      await new Promise((r) => setTimeout(r, 200));
      process.kill(crashA.child.pid, "SIGKILL");
      await crashA.done;
      // Host file still holds stale rt-1 while Runner A's detached agent survives with rt-2 inside its runHome.
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-1");

      const resB = await crashB.done;
      const provCrash = JSON.parse(readFileSync(provCrashPath, "utf8"));
      assert.equal(resB.code, 0, `Runner B must recover rt-2 from crashed Runner A and succeed: ${resB.out}`);
      assert.equal(provCrash.errors401, 0, `Runner B must not hit 401: ${JSON.stringify(provCrash)}`);
      assert.equal(provCrash.seenByB?.refreshToken, "rt-2", `Runner B must receive synced rt-2, saw: ${JSON.stringify(provCrash.seenByB)}`);
      assert.equal(/could not sync/i.test(resB.out), false, `Runner B must emit zero sync warnings: ${resB.out}`);
      assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2");
      let agentAlive = false;
      try {
        process.kill(aAgentPid, 0);
        agentAlive = true;
      } catch {}
      assert.equal(agentAlive, false, "Runner B's pre-job syncAbandonedAuthFiles must have killed Runner A's surviving agent");
    }
  } finally {
    pidGuard.cleanupAll();
    for (const batchOut of batches) {
      if (existsSync(join(batchOut, "runs"))) {
        for (const id of readdirSync(join(batchOut, "runs"))) {
          for (const fname of ["result.json", "agent-process.json"]) {
            try {
              const r = JSON.parse(readFileSync(join(batchOut, "runs", id, fname), "utf8"));
              if (r?.base && existsSync(r.base)) {
                chmodTreeWritable(r.base);
                rmSync(r.base, { recursive: true, force: true });
              }
            } catch {}
          }
        }
      }
    }
    chmodTreeWritable(sb.base);
    rmSync(sb.base, { recursive: true, force: true });
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R68 (Opus R67 F1 & F2): healthy single runner finishes mid-batch slot refill, and unsyncable abandoned run warns once per process", { timeout: 120_000 }, async () => {
  const sb = sandbox();
  const stateDir = mkdtempSync(join(tmpdir(), "va-bench-r68-"));
  const batches = [];
  const baseEnv = { ...sb.env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]) delete baseEnv[k];
  const hostCreds = join(baseEnv.HOME, ".claude", ".credentials.json");
  mkdirSync(dirname(hostCreds), { recursive: true });

  try {
    // F1: Single healthy runner with 4 Claude jobs on 2 fixtures, `--parallel 2 --timeout-min 1`.
    // Startup window is ceil(4/2)*1m + 5m = 7m. Token starts with 7m 3s left. First wave jobs take 3.8s and 5.0s,
    // so when slot 1 refills at ~4.1s while slot 2 is still active, remaining token life (~6m59s) is below the
    // initial 7m window but safely above the active-wave 6m window (1m + 5m). All 4/4 jobs MUST finish with exit 0.
    {
      const batchOut = join(stateDir, "batch-single-refill");
      batches.push(batchOut);
      const countPath = join(stateDir, "wave-count.json");
      writeFileSync(countPath, JSON.stringify({ csvtool: 0, tinyledger: 0 }));
      writeFileSync(
        join(sb.base, "bin", "claude"),
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const fix = path.basename(process.cwd());
const c = JSON.parse(fs.readFileSync(${JSON.stringify(countPath)}, "utf8"));
c[fix] = (c[fix] || 0) + 1;
fs.writeFileSync(${JSON.stringify(countPath)}, JSON.stringify(c));
const delayMs = c[fix] === 1 ? (fix === "csvtool" ? 3800 : 5000) : 50;
setTimeout(() => {
  fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
  console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
  process.exit(0);
}, delayMs);
`,
        { mode: 0o755 },
      );
      writeFileSync(
        hostCreds,
        JSON.stringify({ claudeAiOauth: { accessToken: "at-ok", refreshToken: "rt-1", expiresAt: Date.now() + 7 * 60_000 + 3_000 } }),
        { mode: 0o600 },
      );
      const res = await harness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "csvtool,tinyledger", "--runs", "2", "--parallel", "2", "--timeout-min", "1"],
        baseEnv,
      );
      assert.equal(res.code, 0, `single healthy runner must finish all 4/4 jobs across refill: ${res.out}`);
      for (const id of ["csvtool.claude.without.1", "csvtool.claude.without.2", "tinyledger.claude.without.1", "tinyledger.claude.without.2"]) {
        const rf = join(batchOut, "runs", id, "result.json");
        assert.equal(existsSync(rf), true, `missing result for ${id}`);
        assert.notEqual(JSON.parse(readFileSync(rf, "utf8")).placeholder, true, `${id} must be completed`);
      }
    }

    // F2: An unsyncable abandoned run on another fixture (`csvtool`) warns ONCE at startup (not before each of 3
    // `tinyledger` jobs) and does NOT persist `authSyncedAt` on disk so a later resume process still inspects it.
    {
      const batchOut = join(stateDir, "batch-warn-once");
      batches.push(batchOut);
      const now = Date.now();
      const expFuture = now + 6 * 3600_000;
      // Host currently holds switched account `rt-host-new` while abandoned `csvtool` home refreshed `rt-old -> rt-2`.
      writeFileSync(
        hostCreds,
        JSON.stringify({ claudeAiOauth: { accessToken: "at-old", refreshToken: "rt-old", expiresAt: now - 60_000 } }),
        { mode: 0o600 },
      );
      const abBase = join(stateDir, "abandoned-csvtool-base");
      const abRepo = join(abBase, "csvtool");
      const abRunHome = join(abBase, "home");
      mkdirSync(abRepo, { recursive: true });
      const prep = prepareRunHome(abRunHome, baseEnv.HOME, "claude", baseEnv);
      assert.equal(prep.authSyncRecords.length, 1);
      // Abandoned run refreshed `rt-old -> rt-2`, while host switched to a completely different account `rt-host-new`.
      writeFileSync(
        prep.authSyncRecords[0].dest,
        JSON.stringify({ claudeAiOauth: { accessToken: "at-2", refreshToken: "rt-2", expiresAt: expFuture } }),
        { mode: 0o600 },
      );
      writeFileSync(
        hostCreds,
        JSON.stringify({ claudeAiOauth: { accessToken: "at-host-new", refreshToken: "rt-host-new", expiresAt: expFuture } }),
        { mode: 0o600 },
      );
      const abRunDir = join(batchOut, "runs", "csvtool.claude.without.1");
      mkdirSync(abRunDir, { recursive: true });
      const abBaseSt = lstatSync(abBase);
      const abRepoSt = lstatSync(abRepo);
      const abAgentProc = join(abRunDir, "agent-process.json");
      writeFileSync(
        abAgentProc,
        JSON.stringify({
          pid: null,
          start: null,
          runToken: "tok-abandoned-r68",
          fixture: "csvtool",
          id: "csvtool.claude.without.1",
          repo: abRepo,
          base: abBase,
          baseDev: abBaseSt.dev,
          baseIno: abBaseSt.ino,
          repoDev: abRepoSt.dev,
          repoIno: abRepoSt.ino,
          authSync: prep.authSyncRecords,
        }),
      );
      writeFileSync(
        join(sb.base, "bin", "claude"),
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
fs.writeFileSync(path.join(process.cwd(), "verify.sh"), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
`,
        { mode: 0o755 },
      );

      const res = await harness(
        ["run", "--out", batchOut, "--va", sb.va, "--agents", "claude", "--arms", "without", "--fixtures", "tinyledger", "--runs", "3", "--parallel", "1", "--timeout-min", "1"],
        baseEnv,
      );
      assert.equal(res.code, 0, `tinyledger batch must succeed: ${res.out}`);
      const warnMatches = res.out.match(/warning: could not sync refreshed claude OAuth token/g) ?? [];
      assert.equal(warnMatches.length, 1, `unsyncable abandoned run must warn exactly once across 3 jobs, got ${warnMatches.length}: ${res.out}`);
      const savedAb = JSON.parse(readFileSync(abAgentProc, "utf8"));
      assert.equal(savedAb.authSyncedAt, undefined, "unsyncable abandoned run must NOT be marked authSyncedAt on disk");
    }
  } finally {
    for (const batchOut of batches) {
      if (existsSync(join(batchOut, "runs"))) {
        for (const id of readdirSync(join(batchOut, "runs"))) {
          for (const fname of ["result.json", "agent-process.json"]) {
            try {
              const r = JSON.parse(readFileSync(join(batchOut, "runs", id, fname), "utf8"));
              if (r?.base && existsSync(r.base)) {
                chmodTreeWritable(r.base);
                rmSync(r.base, { recursive: true, force: true });
              }
            } catch {}
          }
        }
      }
    }
    chmodTreeWritable(sb.base);
    rmSync(sb.base, { recursive: true, force: true });
    chmodTreeWritable(stateDir);
    rmSync(stateDir, { recursive: true, force: true });
  }
});
