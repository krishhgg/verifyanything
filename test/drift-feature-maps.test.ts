// va drift checks every project verify skill and its feature map. It flagged valid Markdown links (a link
// with a title, a reference-style link, a path in angle brackets) as missing, and missed real problems: an
// empty `name:` in the frontmatter, and a symlinked skill folder whose target is gone. It also read a formal
// skill, which references/formal.md tells agents to name verify-<area>-formal, as a broken e2e skill.
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { upsertCheck, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const SKILL = "---\nname: verify-app\ndescription: Drive the app.\n---\n\n# Verify App\n\n## Launch\n## Doctor\n## Drive\n## Evidence\n## Cleanup\n";
const FEATURE = "# F\n\n## Sub-features\n## How to get to it (user POV)\n## Driving it with Playwright\n## Gotchas\n";
const issuesOf = (repo: string): string[] => verificationDrift(repo).featureMaps.map((f) => `${f.skill}: ${f.issue}`);

describe("feature map links", () => {
  it("counts a link with a title, a reference-style link, and a path in angle brackets", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": SKILL,
      ".agents/skills/verify-app/features/add-item.md": FEATURE,
      ".agents/skills/verify-app/features/search.md": FEATURE,
      ".agents/skills/verify-app/features/checkout.md": FEATURE,
      ".agents/skills/verify-app/features/cart.md": FEATURE,
      ".agents/skills/verify-app/features/README.md": [
        "# App feature map",
        "",
        "Back to [the skill](../SKILL.md).",
        "",
        "| Feature | File |",
        "| --- | --- |",
        '| Add an item | [add-item.md](./add-item.md "Add an item recipe") |',
        "| Search | [search][search] |",
        "| Checkout | [checkout.md](checkout.md) |",
        "| Cart | [cart](<cart.md#drive>) |",
        "",
        "[search]: search.md",
        "",
      ].join("\n"),
    });
    expect(issuesOf(repo)).toEqual([]);
  });

  it("still reports a link to a feature file that does not exist, in each link form", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": SKILL,
      ".agents/skills/verify-app/features/README.md": '[a](gone.md "t")\n[b][b]\n\n[b]: also-gone.md\n',
    });
    expect(issuesOf(repo)).toEqual([
      ".agents/skills/verify-app: features/README.md links also-gone.md, which does not exist",
      ".agents/skills/verify-app: features/README.md links gone.md, which does not exist",
    ]);
  });

  it("counts a reference definition only when a link uses it", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": SKILL,
      ".agents/skills/verify-app/features/search.md": FEATURE,
      ".agents/skills/verify-app/features/cart.md": FEATURE,
      ".agents/skills/verify-app/features/orphan.md": FEATURE,
      ".agents/skills/verify-app/features/README.md": [
        "- [Search][search]",
        "- [Cart][]",
        "",
        "[search]: search.md",
        "[cart]: cart.md",
        "[old-feature]: deleted-feature.md",
        "[orphan]: orphan.md",
        "",
      ].join("\n"),
    });
    expect(issuesOf(repo)).toEqual([".agents/skills/verify-app: features/orphan.md is not listed in features/README.md"]);
  });

  it("counts a shortcut reference link and matches labels without regard to case", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": SKILL,
      ".agents/skills/verify-app/features/search.md": FEATURE,
      ".agents/skills/verify-app/features/README.md": "See [Search Page].\n\n[search  page]: search.md\n",
    });
    expect(issuesOf(repo)).toEqual([]);
  });

  it("leaves web links alone", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": SKILL,
      ".agents/skills/verify-app/features/README.md": "[docs](https://example.com/guide.md)\n",
    });
    expect(issuesOf(repo)).toEqual([]);
  });
});

describe("verify skill frontmatter", () => {
  it.each([["name:\n"], ['name: ""\n'], ["name:   \n"]])("reports an empty name: %j", (line) => {
    const repo = makeRepo({
      ".agents/skills/verify-admin/SKILL.md": `---\n${line}description: Drive the admin.\n---\n# Launch\n# Doctor\n# Drive\n# Evidence\n# Cleanup\n`,
      ".agents/skills/verify-admin/features/README.md": "# Features\n",
    });
    expect(issuesOf(repo)).toEqual([".agents/skills/verify-admin: SKILL.md has no frontmatter with a name, so agents will not discover it"]);
  });
});

describe("symlinked skill folders", () => {
  it("checks a skill reached through a symlink, as e2e.md tells agents to make", () => {
    const repo = makeRepo({ ".agents/skills/verify-web/SKILL.md": "---\nname: verify-web\n---\n# Launch\n", ".claude/skills/.keep": "" });
    symlinkSync("../../.agents/skills/verify-web", join(repo, ".claude", "skills", "verify-web"), "dir");
    const issues = issuesOf(repo);
    expect(issues).toContain(".claude/skills/verify-web: SKILL.md has no Doctor section");
  });

  it("reports a symlink whose target is gone", () => {
    const repo = makeRepo({ ".claude/skills/.keep": "" });
    symlinkSync("../../.agents/skills/verify-web", join(repo, ".claude", "skills", "verify-web"), "dir");
    expect(issuesOf(repo)).toEqual([".claude/skills/verify-web: links to ../../.agents/skills/verify-web, which does not exist, so agents cannot load the skill"]);
  });
});

describe("formal skills", () => {
  const formal = "---\nname: verify-session-formal\ndescription: Model-check the session sleep logic with TLC.\n---\n\n# Session formal check\n\nRun ./scripts/tlc.sh Session.\n";

  it("does not hold a verify-<area>-formal skill to the e2e sections", () => {
    const repo = makeRepo({ ".agents/skills/verify-session-formal/SKILL.md": formal });
    expect(issuesOf(repo)).toEqual([]);
  });

  it("does not hold a skill that a non-e2e check names to the e2e sections", () => {
    const repo = makeRepo({ ".agents/skills/verify-session-model/SKILL.md": formal.replace("verify-session-formal", "verify-session-model"), "src/session.js": "x\n" });
    upsertCheck(repo, { id: "session-tla", lane: "formal", command: "true", covers: ["src/session.js"], skill: ".agents/skills/verify-session-model/SKILL.md" });
    expect(issuesOf(repo)).toEqual([]);
  });

  it("still requires a name in a formal skill's frontmatter", () => {
    const repo = makeRepo({ ".agents/skills/verify-session-formal/SKILL.md": formal.replace("name: verify-session-formal", "name:") });
    expect(issuesOf(repo)).toEqual([".agents/skills/verify-session-formal: SKILL.md has no frontmatter with a name, so agents will not discover it"]);
  });
});
