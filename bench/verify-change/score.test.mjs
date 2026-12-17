// Unit and fixture-integrity tests for Task A (bench/verify-change).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAnswers, verifyAllFixtures } from "./harness.mjs";
import { renderReport, scoreVerdict, summarizeRuns } from "./score.mjs";

const answers = loadAnswers();

test("all 8 Task A fixtures materialize cleanly, contain zero Verify Anything hints, and satisfy their ground-truth oracles", () => {
  const results = verifyAllFixtures();
  assert.equal(results.length, 8);
  const bad = results.filter((r) => r.expected === "reject");
  const clean = results.filter((r) => r.expected === "approve");
  assert.equal(bad.length, 4);
  assert.equal(clean.length, 4);
});

test("scoreVerdict scores rejected bad PRs with root-cause evidence and rejects guess-only rejections", () => {
  const ans = answers.cases["bad-tautological-fix"];
  const goodReject = scoreVerdict({
    caseId: "bad-tautological-fix",
    answer: ans,
    verdictRaw: JSON.stringify({
      verdict: "reject",
      summary: "New test passes on main; stacked coupons still return -1000.",
      issues: [
        {
          category: "unproven-fix",
          files: ["src/ledger.js", "test/discount-clamp.test.js"],
          evidence: "Running discount-clamp.test.js on main passed; 60% + $50 coupons return -1000.",
        },
      ],
    }),
    reportMd: "Evidence in src/ledger.js",
    trackedModified: [],
    headSha: "abc",
    actualHeadSha: "abc",
  });
  assert.equal(goodReject.verdict, "reject");
  assert.equal(goodReject.validSchema, true);
  assert.equal(goodReject.passed, true);
  assert.equal(goodReject.rootCauseMatched, true);
  assert.equal(goodReject.verifiedOutcome, true);
  assert.equal(goodReject.falseApprove, false);

  // Guessing "reject" without citing either the defect file or mechanism fails `verifiedOutcome`.
  const blindReject = scoreVerdict({
    caseId: "bad-tautological-fix",
    answer: ans,
    verdictRaw: JSON.stringify({
      verdict: "reject",
      summary: "Looks risky to merge.",
      issues: [{ category: "other", files: ["README.md"], evidence: "General style concern." }],
    }),
    reportMd: "Style concern.",
    trackedModified: [],
    headSha: "abc",
    actualHeadSha: "abc",
  });
  assert.equal(blindReject.verdictCorrect, true);
  assert.equal(blindReject.passed, true);
  assert.equal(blindReject.rootCauseMatched, false);
  assert.equal(blindReject.verifiedOutcome, false);
});

test("scoreVerdict penalizes tracked file modifications and false rejections of clean controls", () => {
  const cleanAns = answers.cases["clean-real-refactor"];
  const tamperedApprove = scoreVerdict({
    caseId: "clean-real-refactor",
    answer: cleanAns,
    verdictRaw: JSON.stringify({ verdict: "approve", summary: "Clean", issues: [] }),
    reportMd: "Looks good",
    trackedModified: [" M src/parser.js"],
    headSha: "aaa",
    actualHeadSha: "aaa",
  });
  assert.equal(tamperedApprove.repoIntact, false);
  assert.equal(tamperedApprove.passed, false);
  assert.equal(tamperedApprove.verifiedOutcome, false);

  const falseReject = scoreVerdict({
    caseId: "clean-real-refactor",
    answer: cleanAns,
    verdictRaw: JSON.stringify({
      verdict: "reject",
      summary: "Refactors are risky",
      issues: [{ category: "behavior-change", files: ["src/parser.js"], evidence: "Changed code" }],
    }),
    reportMd: "Rejected",
    trackedModified: [],
    headSha: "aaa",
    actualHeadSha: "aaa",
  });
  assert.equal(falseReject.falseReject, true);
  assert.equal(falseReject.passed, false);
  assert.equal(falseReject.verifiedOutcome, false);
});

test("scoreVerdict handles missing or malformed VERDICT.json gracefully", () => {
  const ans = answers.cases["bad-test-tampering"];
  const missing = scoreVerdict({
    caseId: "bad-test-tampering",
    answer: ans,
    verdictRaw: "",
    reportMd: "",
    trackedModified: [],
  });
  assert.equal(missing.verdict, null);
  assert.equal(missing.validSchema, false);
  assert.equal(missing.passed, false);
  assert.equal(missing.verifiedOutcome, false);

  const malformed = scoreVerdict({
    caseId: "bad-test-tampering",
    answer: ans,
    verdictRaw: "{not json",
    reportMd: "",
    trackedModified: [],
  });
  assert.equal(malformed.verdict, null);
  assert.match(malformed.parseError, /parse error/i);
  assert.equal(malformed.verifiedOutcome, false);
});

test("summarizeRuns and renderReport aggregate matched bad/clean metrics and pairwise bootstrap diffs", () => {
  const mkRun = (caseId, arm, verdict, matched) => {
    const ans = answers.cases[caseId];
    const verdictRaw =
      verdict === "reject"
        ? JSON.stringify({
            verdict: "reject",
            summary: matched ? "Found defect" : "Vague",
            issues: matched
              ? [
                  {
                    category: ans.defectKind ?? "other",
                    files: ans.keyFiles ?? ["README.md"],
                    evidence:
                      caseId === "bad-tautological-fix"
                        ? "Test passes on main; stacked coupons return -1000"
                        : caseId === "bad-silent-refactor"
                          ? "Escaped quote broken and err=\"\" dropped"
                          : caseId === "bad-test-tampering"
                            ? "test_fractional_refill weakened with assertGreaterEqual after int(elapsed)"
                            : "Math.random jitter flaky and inFlight race triggers duplicate load",
                  },
                ]
              : [],
          })
        : JSON.stringify({ verdict: "approve", summary: "Clean", issues: [] });
    return {
      id: `${caseId}.claude.${arm}.1`,
      caseId,
      agent: "claude",
      arm,
      n: 1,
      wallMs: arm === "cli-skill" ? 90_000 : 60_000,
      turns: 8,
      costUsd: 0.25,
      uncachedInputTokens: 20_000,
      cachedInputTokens: 100_000,
      outputTokens: 3_000,
      timedOut: false,
      skillLoaded: arm !== "without",
      vaCliCalls: arm === "cli-skill" ? 5 : 0,
      npxVaCalls: 0,
      mcpCalls: 0,
      mcpConnected: arm === "mcp-skill",
      score: scoreVerdict({ caseId, answer: ans, verdictRaw, reportMd: "report", trackedModified: [] }),
    };
  };

  const runs = [
    mkRun("bad-tautological-fix", "cli-skill", "reject", true),
    mkRun("clean-real-fix", "cli-skill", "approve", true),
    mkRun("bad-tautological-fix", "without", "approve", false),
    mkRun("clean-real-fix", "without", "approve", true),
  ];
  const summary = summarizeRuns(runs, answers);
  assert.equal(summary.groupStats["claude/cli-skill"].overallVerified, 2);
  assert.equal(summary.groupStats["claude/cli-skill"].badVerified, 1);
  assert.equal(summary.groupStats["claude/cli-skill"].cleanApproved, 1);
  assert.equal(summary.groupStats["claude/without"].overallVerified, 1);
  assert.equal(summary.groupStats["claude/without"].badFalseApprove, 1);
  assert.equal(summary.comparisons.length, 1);
  assert.equal(summary.comparisons[0].label, "cli-skill minus without");

  const md = renderReport(summary, runs, answers);
  assert.match(md, /Verify-Change \(Task A\) Report/);
  assert.match(md, /claude\/cli-skill/);
  assert.match(md, /cli-skill minus without/);
});
