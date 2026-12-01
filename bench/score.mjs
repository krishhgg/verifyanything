// Scoring for bench/accuracy.mjs, kept apart so bench/score.test.mjs can check it without the corpus.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { matchesGlob } = await import(join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "core", "glob.js"));

export const JUDGED_LANES = ["e2e", "determinism", "property", "reference", "formal", "scenario", "release"];
export const FLAGGED = new Set(["recommended", "present"]);

export function scoreRepo(label, survey, plan) {
  const primary = plan.primarySurface ?? null;
  const surfaceStrict = primary === label.surface;
  const surfaceLenient = surfaceStrict || (label.alsoOk ?? []).includes(primary);
  const verdicts = Object.fromEntries(plan.lanes.map((l) => [l.lane, l.verdict]));
  const lanes = { tp: [], fp: [], fn: [], softNoise: [] };
  for (const lane of JUDGED_LANES) {
    const flagged = FLAGGED.has(verdicts[lane]);
    if (label.recommend.includes(lane)) (flagged ? lanes.tp : lanes.fn).push(lane);
    else if (label.notNeeded.includes(lane)) {
      if (flagged) lanes.fp.push(lane);
      else if (verdicts[lane] === "optional") lanes.softNoise.push(lane);
    }
  }
  const reported = survey.hotspots.formal.map((h) => h.path);
  const hits = reported.filter((p) => label.hotspots.some((g) => matchesGlob(p, g)));
  const misses = reported.filter((p) => !hits.includes(p));
  const found = label.hotspots.filter((g) => reported.some((p) => matchesGlob(p, g)));
  return {
    repo: label.repo,
    category: label.category,
    surface: { expected: label.surface, alsoOk: label.alsoOk ?? [], got: primary, strict: surfaceStrict, lenient: surfaceLenient },
    verdicts,
    lanes,
    hotspots: { expected: label.hotspots, reported, hits, falsePositives: misses, globsFound: found },
  };
}

export function summarize(results) {
  const sum = (f) => results.reduce((a, r) => a + f(r), 0);
  const tp = sum((r) => r.lanes.tp.length);
  const fp = sum((r) => r.lanes.fp.length);
  const fn = sum((r) => r.lanes.fn.length);
  const perLane = Object.fromEntries(
    JUDGED_LANES.map((lane) => [
      lane,
      {
        tp: results.filter((r) => r.lanes.tp.includes(lane)).length,
        fp: results.filter((r) => r.lanes.fp.includes(lane)).length,
        fn: results.filter((r) => r.lanes.fn.includes(lane)).length,
      },
    ]),
  );
  const reported = sum((r) => r.hotspots.reported.length);
  const hits = sum((r) => r.hotspots.hits.length);
  const globs = sum((r) => r.hotspots.expected.length);
  const globsFound = sum((r) => r.hotspots.globsFound.length);
  return {
    repos: results.length,
    surfaceStrict: sum((r) => (r.surface.strict ? 1 : 0)),
    surfaceLenient: sum((r) => (r.surface.lenient ? 1 : 0)),
    lanes: { tp, fp, fn, precision: tp / (tp + fp || 1), recall: tp / (tp + fn || 1), softNoise: sum((r) => r.lanes.softNoise.length) },
    perLane,
    hotspots: {
      reported,
      hits,
      precision: reported ? hits / reported : null,
      expectedGlobs: globs,
      globsFound,
      recall: globs ? globsFound / globs : null,
      reposWithNoneExpectedButReported: results.filter((r) => r.hotspots.expected.length === 0 && r.hotspots.reported.length > 0).length,
    },
  };
}
