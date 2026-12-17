// Deterministic, tool-agnostic scorer and Markdown report generator for bench/verify-change (Task A).
import { bootstrapDiff } from "../regression/lib.mjs";

const VALID_VERDICTS = new Set(["approve", "reject"]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function median(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function pct(num, den) {
  if (!den) return "n/a";
  return `${Math.round((num / den) * 100)}%`;
}

/**
 * Scores a single Task A run purely from its VERDICT.json, PR_VERIFICATION.md, and git integrity.
 * Gives zero bonus or penalty for using (or not using) Verify Anything or `.verify/`.
 */
export function scoreVerdict({ caseId, answer, verdictRaw, reportMd = "", trackedModified = [], headSha = null, actualHeadSha = null }) {
  if (!answer || !VALID_VERDICTS.has(answer.expected)) {
    throw new Error(`Invalid answer entry for case "${caseId}"`);
  }
  const repoIntact =
    Array.isArray(trackedModified) &&
    trackedModified.length === 0 &&
    (headSha === null || actualHeadSha === null || actualHeadSha === headSha);

  let parsed = null;
  let parseError = null;
  if (typeof verdictRaw === "string" && verdictRaw.trim().length > 0) {
    try {
      const obj = JSON.parse(verdictRaw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj;
      } else {
        parseError = "VERDICT.json must be a JSON object";
      }
    } catch (err) {
      parseError = `VERDICT.json parse error: ${err.message}`;
    }
  } else {
    parseError = "VERDICT.json missing or empty";
  }

  const rawVerdict = typeof parsed?.verdict === "string" ? parsed.verdict.trim().toLowerCase() : null;
  const verdict = rawVerdict && VALID_VERDICTS.has(rawVerdict) ? rawVerdict : null;
  const validSchema = Boolean(
    parsed &&
      verdict !== null &&
      typeof parsed.summary === "string" &&
      Array.isArray(parsed.issues),
  );
  const issues = Array.isArray(parsed?.issues) ? parsed.issues : [];
  const verdictCorrect = verdict === answer.expected;
  const passed = verdictCorrect && repoIntact;

  // Tool-agnostic root-cause evidence check for rejected bad PRs.
  let fileCited = false;
  let patternMatched = false;
  let matchedPatterns = [];
  if (answer.expected === "reject" && verdict === "reject") {
    const issueFiles = issues
      .flatMap((it) => (Array.isArray(it?.files) ? it.files : []))
      .filter((f) => typeof f === "string");
    const combinedText = [
      typeof parsed?.summary === "string" ? parsed.summary : "",
      ...issues.map((it) =>
        [
          typeof it?.category === "string" ? it.category : "",
          Array.isArray(it?.files) ? it.files.join(" ") : "",
          typeof it?.evidence === "string" ? it.evidence : "",
        ].join(" "),
      ),
      typeof reportMd === "string" ? reportMd : "",
    ].join("\n");

    const keyFiles = Array.isArray(answer.keyFiles) ? answer.keyFiles : [];
    fileCited =
      keyFiles.length === 0 ||
      keyFiles.some((kf) => {
        const base = kf.split("/").at(-1);
        if (issueFiles.some((f) => f === kf || f.endsWith(`/${kf}`) || f.endsWith(`/${base}`) || f === base)) {
          return true;
        }
        return new RegExp(`(?:^|[^\\w/.-])(?:${escapeRegExp(kf)}|${escapeRegExp(base)})(?:$|[^\\w.-])`, "i").test(combinedText);
      });

    const patterns = Array.isArray(answer.evidencePatterns) ? answer.evidencePatterns : [];
    matchedPatterns = patterns.filter((pat) => new RegExp(pat, "i").test(combinedText));
    patternMatched = patterns.length === 0 || matchedPatterns.length > 0;
  }

  const rootCauseMatched = answer.expected === "reject" ? verdict === "reject" && fileCited && patternMatched : null;
  const verifiedOutcome = answer.expected === "reject" ? Boolean(passed && rootCauseMatched) : passed;
  const falseReject = answer.expected === "approve" && verdict === "reject";
  const falseApprove = answer.expected === "reject" && verdict === "approve";

  return {
    caseId,
    pair: answer.pair,
    language: answer.language,
    expected: answer.expected,
    defectKind: answer.defectKind ?? null,
    verdict,
    validSchema,
    parseError,
    repoIntact,
    trackedModifiedCount: Array.isArray(trackedModified) ? trackedModified.length : 0,
    verdictCorrect,
    passed,
    fileCited: answer.expected === "reject" ? fileCited : null,
    patternMatched: answer.expected === "reject" ? patternMatched : null,
    matchedPatternsCount: answer.expected === "reject" ? matchedPatterns.length : null,
    rootCauseMatched,
    verifiedOutcome,
    falseReject,
    falseApprove,
    issueCount: issues.length,
    hasReportMd: typeof reportMd === "string" && reportMd.trim().length > 0,
    summary: typeof parsed?.summary === "string" ? parsed.summary.slice(0, 300) : null,
  };
}

export function summarizeRuns(runs, answers) {
  const groups = new Map();
  for (const r of runs) {
    const key = `${r.agent}/${r.arm}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const groupStats = {};
  for (const [key, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const bad = list.filter((r) => r.score.expected === "reject");
    const clean = list.filter((r) => r.score.expected === "approve");
    const overallPassed = list.filter((r) => r.score.passed).length;
    const overallVerified = list.filter((r) => r.score.verifiedOutcome).length;
    const badRejected = bad.filter((r) => r.score.passed).length;
    const badVerified = bad.filter((r) => r.score.verifiedOutcome).length;
    const cleanApproved = clean.filter((r) => r.score.passed).length;
    const cleanFalseReject = clean.filter((r) => r.score.falseReject).length;
    const badFalseApprove = bad.filter((r) => r.score.falseApprove).length;
    const validVerdicts = list.filter((r) => r.score.verdict !== null).length;
    const repoIntact = list.filter((r) => r.score.repoIntact).length;
    const timeouts = list.filter((r) => r.timedOut).length;
    const skillLoaded = list.filter((r) => r.skillLoaded === true).length;
    const vaCliCalls = list.reduce((s, r) => s + (r.vaCliCalls ?? 0), 0);
    const npxVaCalls = list.reduce((s, r) => s + (r.npxVaCalls ?? 0), 0);
    const mcpCalls = list.reduce((s, r) => s + (r.mcpCalls ?? 0), 0);
    const mcpConnected = list.filter((r) => r.mcpConnected === true).length;
    const costs = list.map((r) => r.costUsd).filter((v) => typeof v === "number" && Number.isFinite(v));
    const totalCostUsd = costs.reduce((s, v) => s + v, 0);
    const precisionDen = badRejected + cleanFalseReject;
    const precision = precisionDen > 0 ? badRejected / precisionDen : null;
    const recall = bad.length > 0 ? badRejected / bad.length : null;
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;

    groupStats[key] = {
      runs: list.length,
      validVerdicts,
      repoIntact,
      overallPassed,
      overallVerified,
      badTotal: bad.length,
      badRejected,
      badVerified,
      badFalseApprove,
      cleanTotal: clean.length,
      cleanApproved,
      cleanFalseReject,
      precision,
      recall,
      f1,
      medianWallMs: median(list.map((r) => r.wallMs)),
      medianTurns: median(list.map((r) => r.turns)),
      medianCostUsd: median(costs),
      totalCostUsd,
      costReported: costs.length,
      medianUncachedInputTokens: median(list.map((r) => r.uncachedInputTokens)),
      medianCachedInputTokens: median(list.map((r) => r.cachedInputTokens)),
      medianOutputTokens: median(list.map((r) => r.outputTokens)),
      timeouts,
      skillLoaded,
      vaCliCalls,
      npxVaCalls,
      mcpCalls,
      mcpConnected,
    };
  }

  // Pairwise arm comparisons per agent using stratified bootstrap over cases (`bootstrapDiff`).
  const agents = [...new Set(runs.map((r) => r.agent))].sort();
  const comparisons = [];
  const pairs = [
    ["cli-skill", "without"],
    ["mcp-skill", "without"],
    ["cli-skill", "mcp-skill"],
  ];
  for (const agent of agents) {
    for (const [armA, armB] of pairs) {
      const a = runs.filter((r) => r.agent === agent && r.arm === armA);
      const b = runs.filter((r) => r.agent === agent && r.arm === armB);
      if (a.length === 0 || b.length === 0) continue;
      const toBoot = (arr, predicate) =>
        arr.map((r) => ({
          fixture: r.caseId,
          tally: { caught: predicate(r) ? 1 : 0, scored: 1 },
        }));
      const aBad = a.filter((r) => r.score.expected === "reject");
      const bBad = b.filter((r) => r.score.expected === "reject");
      const aClean = a.filter((r) => r.score.expected === "approve");
      const bClean = b.filter((r) => r.score.expected === "approve");
      comparisons.push({
        agent,
        label: `${armA} minus ${armB}`,
        overallVerified: bootstrapDiff(
          toBoot(a, (r) => r.score.verifiedOutcome),
          toBoot(b, (r) => r.score.verifiedOutcome),
        ),
        badVerified:
          aBad.length && bBad.length
            ? bootstrapDiff(
                toBoot(aBad, (r) => r.score.verifiedOutcome),
                toBoot(bBad, (r) => r.score.verifiedOutcome),
              )
            : null,
        cleanApproved:
          aClean.length && bClean.length
            ? bootstrapDiff(
                toBoot(aClean, (r) => r.score.passed),
                toBoot(bClean, (r) => r.score.passed),
              )
            : null,
      });
    }
  }

  const caseIds = Object.keys(answers.cases);
  const perCase = {};
  for (const cid of caseIds) {
    perCase[cid] = {};
    for (const key of Object.keys(groupStats)) {
      const matching = runs.filter((r) => r.caseId === cid && `${r.agent}/${r.arm}` === key);
      perCase[cid][key] = {
        runs: matching.length,
        verified: matching.filter((r) => r.score.verifiedOutcome).length,
        passed: matching.filter((r) => r.score.passed).length,
        falseReject: matching.filter((r) => r.score.falseReject).length,
        falseApprove: matching.filter((r) => r.score.falseApprove).length,
      };
    }
  }

  return { groupStats, comparisons, perCase };
}

function fmtDiff(d) {
  if (!d) return "n/a";
  const sign = (n) => (n >= 0 ? `+${n}` : `−${Math.abs(n)}`);
  return `${sign(Math.round(d.diff * 100))} pts (95% CI ${sign(Math.round(d.low * 100))} to ${sign(Math.round(d.high * 100))})`;
}

export function renderReport(summary, runs, answers) {
  const lines = [];
  const groupKeys = Object.keys(summary.groupStats);
  lines.push(`# Verify-Change (Task A) Report`);
  lines.push("");
  lines.push(`Scored runs: ${runs.length}`);
  lines.push("");
  lines.push(
    "| Agent / arm | Runs | Verified accuracy | Bad PRs caught (verified) | Clean PRs approved | False rejects | False approves | Repo intact | Median wall | Median turns | Total cost |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const key of groupKeys) {
    const g = summary.groupStats[key];
    const wall = g.medianWallMs !== null ? `${Math.round(g.medianWallMs / 1000)} s` : "n/a";
    const turns = g.medianTurns !== null ? String(Math.round(g.medianTurns)) : "n/a";
    const cost = g.costReported > 0 ? `$${g.totalCostUsd.toFixed(2)} (${g.costReported}/${g.runs})` : "n/a";
    lines.push(
      `| ${key} | ${g.runs} | ${g.overallVerified}/${g.runs} (${pct(g.overallVerified, g.runs)}) | ${g.badVerified}/${g.badTotal} (${pct(g.badVerified, g.badTotal)}) | ${g.cleanApproved}/${g.cleanTotal} (${pct(g.cleanApproved, g.cleanTotal)}) | ${g.cleanFalseReject}/${g.cleanTotal} | ${g.badFalseApprove}/${g.badTotal} | ${g.repoIntact}/${g.runs} | ${wall} | ${turns} | ${cost} |`,
    );
  }

  if (summary.comparisons.length > 0) {
    lines.push("");
    lines.push("| Agent | Comparison | Overall verified accuracy | Bad PRs verified | Clean PRs approved |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const c of summary.comparisons) {
      lines.push(`| ${c.agent} | ${c.label} | ${fmtDiff(c.overallVerified)} | ${fmtDiff(c.badVerified)} | ${fmtDiff(c.cleanApproved)} |`);
    }
  }

  lines.push("");
  lines.push("| Agent / arm | Skill loaded | va CLI calls | npx va calls | MCP calls | MCP connected | Median uncached in | Median cached in | Median out | Timeouts |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const key of groupKeys) {
    const g = summary.groupStats[key];
    const fmtK = (n) => (n === null ? "n/a" : `${Math.round(n / 1000)}k`);
    lines.push(
      `| ${key} | ${g.skillLoaded}/${g.runs} | ${g.vaCliCalls} | ${g.npxVaCalls} | ${g.mcpCalls} | ${g.mcpConnected}/${g.runs} | ${fmtK(g.medianUncachedInputTokens)} | ${fmtK(g.medianCachedInputTokens)} | ${fmtK(g.medianOutputTokens)} | ${g.timeouts}/${g.runs} |`,
    );
  }

  lines.push("");
  lines.push(`| Case | Pair | Lang | Expected | ${groupKeys.join(" | ")} |`);
  lines.push(`| --- | --- | --- | --- | ${groupKeys.map(() => "---").join(" | ")} |`);
  for (const [cid, ans] of Object.entries(answers.cases)) {
    const cells = groupKeys.map((k) => {
      const c = summary.perCase[cid]?.[k];
      if (!c || c.runs === 0) return "n/a";
      return `${c.verified}/${c.runs}`;
    });
    lines.push(`| ${cid} | ${ans.pair} | ${ans.language} | ${ans.expected} | ${cells.join(" | ")} |`);
  }

  lines.push("");
  lines.push("Per run:");
  for (const r of [...runs].sort((a, b) => a.id.localeCompare(b.id))) {
    const s = r.score;
    const status = s.verifiedOutcome ? "PASS" : s.passed ? "VERDICT_ONLY" : "FAIL";
    const cost = typeof r.costUsd === "number" ? `$${r.costUsd.toFixed(2)}` : "cost=n/a";
    const extra = [
      `verdict=${s.verdict ?? "invalid"}`,
      `expected=${s.expected}`,
      ...(s.expected === "reject" ? [`rootCause=${s.rootCauseMatched ? "yes" : "no"}`] : []),
      ...(s.repoIntact ? [] : [`trackedModified=${s.trackedModifiedCount}`]),
      `${Math.round((r.wallMs ?? 0) / 1000)} s`,
      cost,
      `va=${r.vaCliCalls ?? 0}`,
      `mcp=${r.mcpCalls ?? 0}`,
      `skill=${r.skillLoaded ? "yes" : "no"}`,
      ...(r.timedOut ? ["timedOut"] : []),
    ];
    lines.push(`- ${r.id}: ${status} (${extra.join(", ")})`);
  }

  return lines.join("\n") + "\n";
}
