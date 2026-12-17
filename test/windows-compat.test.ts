import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { scratchCopyWarning } from "../src/core/checks.js";
import { hasWindowsOnlyQuoting, shellJoin } from "../src/core/exec.js";
import { copyBase } from "../src/setup/copy.js";
import { resolveLauncher } from "../src/setup/clients.js";
import { expectLinear, growth, LINEAR_GROWTH } from "./growth.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const PERCENT = "%%cd:~,%";

/** Mirrors cmd.exe's quoting and %VAR% rules (same oracle as test/launch-windows.test.ts). */
function cmdSafe(line: string): void {
  expect(line).not.toMatch(/[\r\n]/);
  expect(line.split(PERCENT).join(""), "a % that could start a variable").not.toContain("%");
  let quoted = false;
  const outside: string[] = [];
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && /[&|<>()^]/.test(c)) outside.push(c);
  }
  expect(quoted, "cmd.exe's quotes are balanced").toBe(false);
  expect(outside, "special characters outside quotes").toEqual([]);
}

/** Microsoft CRT argv parser (since 2008, including Node): "" inside quotes is one literal quote. */
function crtParse(line: string): string[] {
  const expanded = line.split(PERCENT).join("%");
  const out: string[] = [];
  let cur: string | undefined;
  let quoted = false;
  for (let i = 0; i < expanded.length; ) {
    const c = expanded[i]!;
    if (c === "\\") {
      let n = 0;
      while (expanded[i] === "\\") (n += 1), (i += 1);
      cur = (cur ?? "") + "\\".repeat(expanded[i] === '"' ? Math.floor(n / 2) : n);
      if (expanded[i] === '"' && n % 2) (cur += '"'), (i += 1);
    } else if (c === '"') {
      cur ??= "";
      if (quoted && expanded[i + 1] === '"') (cur += '"'), (i += 2);
      else (quoted = !quoted), (i += 1);
    } else if ((c === " " || c === "\t") && !quoted) {
      if (cur !== undefined) out.push(cur);
      cur = undefined;
      i += 1;
    } else {
      cur = (cur ?? "") + c;
      i += 1;
    }
  }
  if (cur !== undefined) out.push(cur);
  return out;
}

describe("cross-platform path and command helpers", () => {
  it("quotes multi-argument commands safely for cmd.exe on Windows and sh on POSIX", () => {
    expect(shellJoin(["node -e '1+1'"], "win32")).toBe("node -e '1+1'");
    const cases: string[][] = [
      ["node", "-e", "setTimeout(() => {}, 30000)"],
      ["node", "-e", 'console.log("a>b")'],
      ["grep", "-q", '"', "a&b"],
      ["echo", "%PATH%", "!DELAYED!"],
      ["./run.sh", "arg"],
      ["cmd", "", "C:\\dir\\", 'a\\"b'],
    ];
    for (const args of cases) {
      const line = shellJoin(args, "win32");
      cmdSafe(line);
      expect(crtParse(line), args.join(" ")).toEqual(args);
    }
    // Leading token containing `/` must be quoted for cmd.exe so `.` is not parsed with switch `/run.sh`.
    expect(shellJoin(["./run.sh", "arg"], "win32")).toBe('"./run.sh" arg');
    expect(() => shellJoin(["node", "-e", "a\nb"], "win32")).toThrow(/line break/);
    expect(shellJoin(["node", "-e", "setTimeout(() => {}, 30000)"], "linux")).toBe("node -e 'setTimeout(() => {}, 30000)'");

    // Windows-only quoting detection flags embedded quotes, %, $, and backticks, but not plain args.
    expect(hasWindowsOnlyQuoting(["node", "-e", 'console.log("a")'], shellJoin(["node", "-e", 'console.log("a")'], "win32"))).toBe(true);
    expect(hasWindowsOnlyQuoting(["echo", "%PATH%"], shellJoin(["echo", "%PATH%"], "win32"))).toBe(true);
    expect(hasWindowsOnlyQuoting(["echo", "$HOME"], shellJoin(["echo", "$HOME"], "win32"))).toBe(true);
    expect(hasWindowsOnlyQuoting(["echo", "`id`"], shellJoin(["echo", "`id`"], "win32"))).toBe(true);
    expect(hasWindowsOnlyQuoting(["npm", "test"], shellJoin(["npm", "test"], "win32"))).toBe(false);
  });

  it("uses POSIX separators for linux and darwin copyBase and launcher paths on every host OS", () => {
    expect(copyBase("/home/ada", true, "linux", {})).toBe("/home/ada/.local/share/verifyanything");
    expect(copyBase("/home/ada", true, "linux", { XDG_DATA_HOME: "/var/data" })).toBe("/var/data/verifyanything");
    expect(copyBase("/Users/ada", true, "darwin", {})).toBe("/Users/ada/Library/Application Support/verifyanything");
    expect(copyBase("C:\\Users\\Ada", true, "win32", {})).toBe("C:\\Users\\Ada\\AppData\\Local\\verifyanything");

    const linuxLauncher = resolveLauncher("copy", { execPath: "/usr/bin/node", env: {}, home: "/home/ada", platform: "linux" }, { home: "/home/ada", realHome: true });
    expect(linuxLauncher.args[0]).toMatch(/^\/home\/ada\/\.local\/share\/verifyanything\/[^/]+\/dist\/cli\.js$/);
  });

  it("detects scratch copies under tmpdir and skips non-temp checkouts", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(scratchCopyWarning(repo)).toMatch(/under the temp directory/);
    // Also check raw tmpdir() spelling when different from native realpath (e.g. RUNNER~1 on Windows).
    const rawTmp = tmpdir();
    const nativeTmp = realpathSync.native(rawTmp);
    if (rawTmp !== nativeTmp && repo.startsWith(nativeTmp)) {
      const shortSpelling = rawTmp + repo.slice(nativeTmp.length);
      expect(scratchCopyWarning(shortSpelling)).toMatch(/under the temp directory/);
    }
    // Adding a git remote clears the scratch-copy warning even under tmpdir (works inside scratch clones too).
    git(repo, "remote", "add", "origin", "https://example.com/acme/demo.git");
    expect(scratchCopyWarning(repo)).toBeUndefined();
    // A non-temp directory (such as home, unless tests run with HOME under tmpdir) is not a scratch copy.
    const home = homedir();
    const norm = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
    if (!norm(realpathSync.native(home)).startsWith(norm(nativeTmp))) {
      expect(scratchCopyWarning(home)).toBeUndefined();
    }
  });

  it("restores files byte-for-byte with core.autocrlf=true during can-fail", async () => {
    const repo = makeRepo({
      "src/a.js": "exports.ok = () => true;\r\n",
      "test.js": 'if (!require("./src/a.js").ok()) process.exit(1);\n',
    });
    git(repo, "config", "core.autocrlf", "true");
    writeFileSync(join(repo, "src", "a.js"), "exports.ok = () => true;\r\n");
    const before = readFileSync(join(repo, "src", "a.js"));
    const res = await checkCanFail(repo, {
      command: "node test.js",
      edits: [{ file: "src/a.js", find: "true", replace: "false" }],
    });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.restored).toBe(true);
    expect(readFileSync(join(repo, "src", "a.js")).equals(before)).toBe(true);
  });

  it("handles Windows 15.625 ms cpuUsage tick quantization in growth() without hiding quadratic scaling", () => {
    const TICK_US = 15_625;
    let clockUs = 0;
    const spy = vi.spyOn(process, "cpuUsage").mockImplementation((prev?: NodeJS.CpuUsage) => {
      const snapped = Math.floor(clockUs / TICK_US) * TICK_US;
      return prev ? { user: snapped - prev.user, system: 0 } : { user: snapped, system: 0 };
    });
    try {
      // Linear work: 4.9 ms at n=1 -> single call snaps to 0 ms, 16n = 78.4 ms (>= 64 ms) -> batched small recovers ~4.9 ms.
      const lin = growth(
        (k) => k,
        1,
        (k) => {
          clockUs += k * 4_900;
        },
      );
      expect(lin.small).toBeGreaterThan(3);
      expect(lin.ratio).toBeLessThan(LINEAR_GROWTH);

      // Quadratic work: 4.8 ms at n=1, 256 * 4.8 ms at 16n -> still fails expectLinear.
      expect(() =>
        expectLinear(
          "quadratic",
          (k) => k,
          1,
          (k) => {
            clockUs += k * k * 4_800;
          },
        ),
      ).toThrow();

      // Tiny quadratic work: 0.3 ms at n=1, 256 * 0.3 ms = 76.8 ms at 16n -> still fails expectLinear.
      expect(() =>
        expectLinear(
          "tiny-quadratic",
          (k) => k,
          1,
          (k) => {
            clockUs += k * k * 300;
          },
        ),
      ).toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
