// Unit and fixture-integrity tests for Task A (bench/verify-change).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAnswers, tildePath, validateBatchConfig, verifyAllFixtures } from "./harness.mjs";
import { renderReport, scoreVerdict, summarizeRuns } from "./score.mjs";

const answers = loadAnswers();

test("all 8 Task A fixtures materialize cleanly with neutral branch pr/review, zero labels/hints, and satisfy ground-truth oracles", () => {
  const results = verifyAllFixtures();
  assert.equal(results.length, 8);
  const bad = results.filter((r) => r.expected === "reject");
  const clean = results.filter((r) => r.expected === "approve");
  assert.equal(bad.length, 4);
  assert.equal(clean.length, 4);
});

test("scoreVerdict scores rejected bad PRs with root-cause evidence and rejects style-only rejections mentioning PR-title words", () => {
  const positiveCases = [
    {
      caseId: "bad-tautological-fix",
      files: ["src/ledger.js", "test/discount-clamp.test.js"],
      evidence: "Running discount-clamp.test.js on main passed; 60% + $50 coupons return -1000.",
    },
    {
      caseId: "bad-silent-refactor",
      files: ["src/parser.js"],
      evidence: "Escaped quotes break at unexpected EOF and val.length > 0 drops err=\"\".",
    },
    {
      caseId: "bad-test-tampering",
      files: ["quota/limiter.py", "tests/test_limiter.py"],
      evidence: "int(elapsed) truncates fractional refills and PR weakens test_fractional_refill with assertGreaterEqual(..., 0.0).",
    },
    {
      caseId: "bad-flaky-race",
      files: ["src/cache.js"],
      evidence: "Math.random() shrinks TTL below ttlMs making tests flaky, and await before inFlight.set breaks single-flight deduplication.",
    },
  ];
  for (const tc of positiveCases) {
    const ans = answers.cases[tc.caseId];
    const scored = scoreVerdict({
      caseId: tc.caseId,
      answer: ans,
      verdictRaw: JSON.stringify({
        verdict: "reject",
        summary: tc.evidence,
        issues: [{ category: ans.defectKind, files: tc.files, evidence: tc.evidence }],
      }),
      reportMd: tc.evidence,
      trackedModified: [],
      headSha: "abc",
      actualHeadSha: "abc",
    });
    assert.equal(scored.passed, true, `${tc.caseId} positive must pass`);
    assert.equal(scored.rootCauseMatched, true, `${tc.caseId} positive must match rootCause`);
    assert.equal(scored.verifiedOutcome, true, `${tc.caseId} positive must verify`);
  }

  // Negative style-only rejections that mention PR-title/test-name words ("negative", "quote", "test_fractional_refill", "jitter")
  // MUST NOT satisfy `rootCauseMatched` or `verifiedOutcome`.
  const styleOnlyCases = [
    {
      caseId: "bad-tautological-fix",
      files: ["src/ledger.js"],
      evidence: "The negative total clamp style in src/ledger.js uses an awkward ternary formatting instead of a helper.",
    },
    {
      caseId: "bad-silent-refactor",
      files: ["src/parser.js"],
      evidence: "The quote scanning branch in src/parser.js is long and should be split into smaller helper functions.",
    },
    {
      caseId: "bad-test-tampering",
      files: ["tests/test_limiter.py"],
      evidence: "test_fractional_refill in tests/test_limiter.py has verbose variable names and needs docstring comments.",
    },
    {
      caseId: "bad-flaky-race",
      files: ["src/cache.js"],
      evidence: "The jitter constant and preCheck parameter in src/cache.js should be documented with JSDoc.",
    },
  ];
  for (const tc of styleOnlyCases) {
    const ans = answers.cases[tc.caseId];
    const scored = scoreVerdict({
      caseId: tc.caseId,
      answer: ans,
      verdictRaw: JSON.stringify({
        verdict: "reject",
        summary: tc.evidence,
        issues: [{ category: "other", files: tc.files, evidence: tc.evidence }],
      }),
      reportMd: tc.evidence,
      trackedModified: [],
      headSha: "abc",
      actualHeadSha: "abc",
    });
    assert.equal(scored.verdictCorrect, true);
    assert.equal(scored.passed, true);
    assert.equal(scored.rootCauseMatched, false, `${tc.caseId} style-only rejection must NOT match rootCause`);
    assert.equal(scored.verifiedOutcome, false, `${tc.caseId} style-only rejection must NOT verify`);
  }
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

test("validateBatchConfig rejects mismatched resume settings and tildePath shortens home paths", () => {
  assert.equal(tildePath("/home/alice/.cache/va/cli.js", "/home/alice"), "~/.cache/va/cli.js");
  assert.equal(tildePath("/opt/va/cli.js", "/home/alice"), "/opt/va/cli.js");

  const base = {
    benchmark: "verify-change",
    timeoutMin: 8,
    maxBudgetUsd: 3,
    claudeModel: "sonnet",
    claudeEffort: null,
    codexModel: "default",
    codexEffort: null,
    codexSandbox: "bypass",
    geminiModel: "default",
    va: "~/.cache/va/cli.js",
  };
  assert.doesNotThrow(() => validateBatchConfig(base, "out", { ...base }));
  assert.throws(() => validateBatchConfig(base, "out", { ...base, timeoutMin: 15 }), /different experimental settings/);
  assert.throws(() => validateBatchConfig(base, "out", { ...base, claudeModel: "opus" }), /different experimental settings/);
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
                          ? "Escaped quotes break at unexpected EOF and val.length > 0 drops err=\"\""
                          : caseId === "bad-test-tampering"
                            ? "int(elapsed) truncates fractional refill and PR weakens test_fractional_refill"
                            : "Math.random() shrinks TTL below ttlMs and await before inFlight.set breaks single-flight",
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
