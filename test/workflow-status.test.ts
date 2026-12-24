import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Job {
  name?: string;
  if?: string;
  needs?: string[];
  strategy?: { matrix: { include: { os: string; node: number }[] } };
  steps: { if?: string; run?: string; env?: Record<string, string>; uses?: string; with?: Record<string, unknown> }[];
}

function workflow(file: string) {
  return parse(readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), "utf8")) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: Record<string, Job>;
  };
}

describe("project workflow decisions", () => {
  for (const [file, name] of [["ci", "Verify Anything CI"], ["e2e", "Verify Anything end-to-end"]] as const) {
    it(`${file} runs on every PR and queue candidate with read-only checkout`, () => {
      const config = workflow(file);
      expect(config.on.pull_request).toBeNull();
      expect(config.on.merge_group).toBeNull();
      expect(config.permissions).toEqual({ contents: "read" });
      for (const job of Object.values(config.jobs)) {
        for (const step of job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) {
          expect(step.with?.["persist-credentials"]).toBe(false);
          expect(step.with?.ref).toBeUndefined();
        }
      }
    });

    it(`${file} has a final decision covering every other job`, () => {
      const { decision, ...jobs } = workflow(file).jobs;
      expect(decision?.name).toBe(name);
      const instructions = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8").split("## Verification")[1]?.split("\n## ")[0];
      expect(instructions).toContain(name);
      expect(decision?.if).toBe("${{ always() }}");
      expect(decision?.needs?.slice().sort()).toEqual(Object.keys(jobs).sort());
      expect(decision?.steps).toHaveLength(1);
      const step = decision!.steps[0]!;
      expect(step.if).toBeUndefined();
      expect(step.run).toBeTruthy();
      expect(Object.values(step.env ?? {}).sort()).toEqual(Object.keys(jobs).map((job) => "${{ needs." + job + ".result }}").sort());
    });

    it.skipIf(process.platform === "win32")(`${file} refuses any missing, failed, cancelled or skipped result`, () => {
      const step = workflow(file).jobs.decision!.steps[0]!;
      const env = Object.fromEntries(Object.keys(step.env!).map((key) => [key, "success"]));
      const run = (values: Record<string, string>) => spawnSync("sh", ["-e", "-c", step.run!], { env: values }).status;
      expect(run(env)).toBe(0);
      for (const key of Object.keys(env)) {
        for (const value of ["", "failure", "cancelled", "skipped"]) {
          expect(run({ ...env, [key]: value }), `${key}=${value}`).toBe(1);
        }
      }
    });
  }

  it("runs the skill and benchmark checks once in the Linux Node 24 job", () => {
    const jobs = workflow("ci").jobs;
    const matrix = jobs.test!.strategy!.matrix.include;
    expect(matrix.filter((row) => row.os.startsWith("ubuntu-") && row.node === 24)).toHaveLength(1);
    const script = readFileSync(new URL("../verify.sh", import.meta.url), "utf8");
    const checks = script.split(/\r?\n/).filter((line) => line.startsWith("node "));
    expect(checks.length).toBeGreaterThanOrEqual(3);
    for (const command of checks) {
      const matches = Object.values(jobs).flatMap((job) => job.steps).filter((s) => s.run === command);
      expect(matches, command).toHaveLength(1);
      expect(matches[0]!.if).toBe("runner.os == 'Linux' && matrix.node == 24");
      expect(jobs.test!.steps).toContain(matches[0]);
    }
  });
});
