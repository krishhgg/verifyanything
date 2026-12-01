// Agents and people drive va from a shell, and read the exit code and --json output. A word the command
// does not take used to be ignored: `va setup claude-code --yes` connected no agent, `va publish upstream
// --yes` pushed to origin, and an unquoted `--covers src/*` kept only the first file. `va checks --json rm t`
// listed the checks and exited 0 without removing. These tests hold the CLI to one rule: what it cannot
// use is an error that says what to type instead.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry, upsertCheck } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A stand-in home, so nothing here can reach the real agent configs. */
function home(): NodeJS.ProcessEnv {
  const h = tempDir("va-home-");
  return { VA_HOME: h, CLAUDE_CONFIG_DIR: join(h, "claude"), CODEX_HOME: join(h, "codex") };
}

describe("words a command does not take", () => {
  it("refuses an agent name given without --client, and writes nothing", () => {
    const env = home();
    const r = va(tempDir(), ["setup", "claude-code", "--yes"], env);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "claude-code". Did you mean --client claude-code?`);
    expect(readdirSync(env.VA_HOME!)).toEqual([]);
  });

  it("refuses a remote name given without --remote", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["publish", "upstream", "--yes"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "upstream". Did you mean --remote upstream?`);
  });

  it("refuses the extra files a shell made from an unquoted --covers glob", () => {
    const repo = makeRepo({ "src/add.js": "", "src/ui/b.js": "" });
    const r = va(repo, ["checks", "add", "unit", "--lane", "unit", "--covers", "src/add.js", "src/ui", "--", "echo", "ok"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "src/ui". Quote a glob so the shell does not expand it, as in --covers 'src/*'.`);
    expect(existsSync(join(repo, ".verify", "checks.json"))).toBe(false);
  });

  it("refuses a word after -- for a command that runs no command", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["drift", "--", "--strcit"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "--strcit".`);
  });

  it("names an unknown option without suggesting the -- form that would be ignored", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["drift", "--strcit"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unknown option "--strcit". Run va help to see the flags each command takes.`);
    expect(r.err).not.toContain("place it at the end");
  });

  it("still takes the words commands are meant to take", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(va(repo, ["note", "Safari", "was", "not", "tested"]).code).toBe(0);
    expect(va(repo, ["survey", repo]).code).toBe(0);
    expect(va(repo, ["checks", "add", "unit", "--lane", "unit", "--", "echo", "ok"]).code).toBe(0);
  });
});

describe("va checks with a flag before the subcommand", () => {
  it("runs the subcommand instead of listing", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "t", lane: "unit", command: "echo hi" });
    const rm = va(repo, ["checks", "--json", "rm", "t"]);
    expect(rm.code).toBe(0);
    expect(JSON.parse(rm.out)).toEqual({ removed: true });
    expect(loadRegistry(repo).checks).toEqual([]);

    const add = va(tempDir(), ["checks", "--repo", repo, "add", "u", "--lane", "unit", "--", "echo", "hi"]);
    expect(add.code, add.err).toBe(0);
    expect(loadRegistry(repo).checks.map((c) => c.id)).toEqual(["u"]);
  });

  it("refuses extra words after va checks", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["checks", "list", "extra"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "extra".`);
  });
});

describe("va run with both a check and a command", () => {
  it("refuses, instead of running the registered command and reporting a pass", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "t", lane: "unit", command: "echo hi" });
    const r = va(repo, ["run", "--check", "t", "--", "false"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Pass --check or a command after --, not both.");
    expect(existsSync(join(repo, ".verify", "runs", "CURRENT"))).toBe(false);
  });
});

describe("exit codes and --json", () => {
  it("exits 1 when va checks rm names no check, like va checks sync", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const rm = va(repo, ["checks", "rm", "nope"]);
    expect(rm.code).toBe(1);
    expect(rm.err).toContain(`No check "nope".`);
    const json = va(repo, ["checks", "rm", "nope", "--json"]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ removed: false });
  });

  it("prints a JSON error on stdout under --json", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["checks", "sync", "nope", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toEqual({ error: `No check "nope".` });
    const usage = va(repo, ["drift", "--json", "--strcit"]);
    expect(usage.code).toBe(2);
    expect(JSON.parse(usage.out).error).toContain(`Unknown option "--strcit".`);
  });

  it("prints the version as JSON under --json", () => {
    const r = va(tempDir(), ["--version", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
  });

  it("exits 1 when publish needs confirmation, as setup does", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    // Publishing takes only github.com remotes. Planning reads the URL and pushes nothing; the push URL is
    // a local bare repo all the same, so nothing could leave the machine.
    const bare = tempDir("va-bare-");
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", "https://github.com/acme/demo.git");
    git(repo, "config", `url.${bare}.pushInsteadOf`, "https://github.com/acme/demo.git");
    expect(va(repo, ["note", "hello"]).code).toBe(0);
    const r = va(repo, ["publish", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).status).toBe("needs_confirmation");
  });
});

describe("va note", () => {
  it("says a note without --kind goes under Not verified, and how to file a plain note", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["note", "Checked the login page by hand"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Noted under "Not verified" in the report. For a plain note, pass --kind note.`);
    expect(va(repo, ["note", "--kind", "note", "Checked it"]).out).toContain(`Noted under "Notes" in the report.`);
    expect(va(repo, ["help"]).out).toMatch(/va note <text> \[--kind not-verified\|finding\|note\]\s+.*default not-verified/);
  });
});

describe("runAndRecord with both a check and a command", () => {
  it("refuses, so run_check over MCP cannot report the registered command's pass either", async () => {
    const { runAndRecord } = await import("../src/core/checks.js");
    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "t", lane: "unit", command: "echo hi" });
    await expect(runAndRecord(repo, { checkId: "t", command: "false" })).rejects.toThrow("Pass a check id or a command, not both.");
  });
});

describe("numeric flags", () => {
  const timeout = "--timeout must be a whole number of seconds from 1 to 2147483, such as 600.";

  it.each([["10m"], ["0"], ["1.5"], ["3000000"], [""]])("refuses --timeout %j before running or recording anything", (value) => {
    const repo = makeRepo({ "a.txt": "a\n" });
    for (const args of [
      ["run", "--timeout", value, "--", "echo", "hi"],
      ["run", `--timeout=-${value}`, "--", "echo", "hi"],
      ["checks", "add", "t", "--lane", "unit", "--timeout", value, "--", "echo", "hi"],
      ["same", "--timeout", value, "--", "echo", "hi"],
      ["can-fail", "--timeout", value, "--edit", "a.txt", "--find", "a", "--replace", "b", "--", "true"],
    ]) {
      const r = va(repo, args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err).toContain(timeout);
    }
    expect(existsSync(join(repo, ".verify"))).toBe(false);
  });

  it("refuses --times that is not a whole number", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    for (const value of ["three", "3x", "0"]) {
      const r = va(repo, ["same", "--times", value, "--", "echo", "hi"]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("--times must be a whole number from 1 to 1000, such as 3.");
    }
    const cf = va(repo, ["can-fail", "--times", "51", "--edit", "a.txt", "--find", "a", "--replace", "b", "--", "true"]);
    expect(cf.code).toBe(2);
    expect(cf.err).toContain("--times must be a whole number from 1 to 50, such as 3.");
    expect(existsSync(join(repo, ".verify"))).toBe(false);
  });

  it("takes a valid timeout", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = va(repo, ["run", "--timeout", "30", "--", "echo", "hi"]);
    expect(r.code, r.err).toBe(0);
  });

  it("refuses a timeout setTimeout cannot hold in core, so register_check and run_check refuse it too", async () => {
    const { runAndRecord } = await import("../src/core/checks.js");
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(() => upsertCheck(repo, { id: "t", lane: "unit", command: "true", timeoutSeconds: 3_000_000 })).toThrow("timeoutSeconds must be a whole number of seconds from 1 to 2147483.");
    expect(() => upsertCheck(repo, { id: "t", lane: "unit", command: "true", timeoutSeconds: Number.NaN })).toThrow("timeoutSeconds must be");
    await expect(runAndRecord(repo, { command: "true", timeoutSeconds: 9_999_999 })).rejects.toThrow("timeoutSeconds must be");
    expect(existsSync(join(repo, ".verify", "runs", "CURRENT"))).toBe(false);
  });
});

describe("a timeout written into checks.json by hand", () => {
  it("is named when the registry is read, so can-fail and run never start the check with a 1 ms timer", () => {
    const repo = makeRepo({
      ".verify/checks.json": JSON.stringify({ version: 1, checks: [{ id: "slow", lane: "unit", command: "sleep 1", covers: [], timeoutSeconds: 3_000_000 }] }) + "\n",
    });
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(`${file}: check "slow" has "timeoutSeconds": 3000000, but timeoutSeconds must be a whole number of seconds from 1 to 2147483.`);
    const r = va(repo, ["can-fail", "--check", "slow", "--edit", ".verify/checks.json", "--find", "slow", "--replace", "fast"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('check "slow" has "timeoutSeconds": 3000000');
  });
});
