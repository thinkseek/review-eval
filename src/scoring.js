import {
  canonicalJson,
  caseFingerprint,
  count,
  FORMAT_VERSION,
  isControlCase,
  plural,
  sameRange,
  sanitizeText,
  sha256,
  sum,
  truncate,
} from "./schema.js";

export const HOLDOUT_MIN_BUG_PRS = 20;
export const DEFAULT_LARGE_SAMPLE = 40;
export const DEFAULT_SMALL_SAMPLE = 6;
const WILSON_Z = 1.96;
const POOL_MAX_RUNS = 3;
const EXTRAS_LINE_RADIUS = 5;
const LABEL_PAD = 12;

function doneCount(caseRun, reps) {
  const seen = new Set(caseRun.reviews.map((r) => r.rep));
  if (seen.size !== caseRun.reviews.length) return null;
  if (!caseRun.reviews.every((r) => r.rep >= 1 && r.rep <= reps)) return null;
  return count(caseRun.reviews, (r) => r.status === "done");
}

export function isCaseScorable(caseRun, reps) {
  const n = doneCount(caseRun, reps);
  return n !== null && n * 2 > reps;
}

export function isCaseComplete(caseRun, reps) {
  return caseRun.reviews.length === reps && doneCount(caseRun, reps) === reps;
}

function reviewFindings(review) {
  return review.status === "done" ? review.findings : [];
}

function isImportant(item) {
  return item.finding.severity === "important";
}

function isUnlabelledImportant(item) {
  return isImportant(item) && item.judgement.label === null;
}

export function gradeExpectedFindings(caseRun, reps) {
  return caseRun.case.expected_findings.map((exp, idx) => {
    if (exp.severity !== "important") return null;
    const perRep = caseRun.reviews.map((r) =>
      reviewFindings(r).filter((f) => f.judgement.matched_expected.includes(idx)),
    );
    if (count(perRep, (hits) => hits.some(isImportant)) * 2 > reps) return "caught";
    return count(perRep, (hits) => hits.length > 0) * 2 > reps ? "nit_only" : "missed";
  });
}

export function wilsonInterval(caught, expected) {
  if (expected <= 0) return null;
  const p = caught / expected;
  const z2n = (WILSON_Z * WILSON_Z) / expected;
  const center = (p + z2n / 2) / (1 + z2n);
  const half = (WILSON_Z * Math.sqrt((p * (1 - p)) / expected + z2n / (4 * expected))) / (1 + z2n);
  return {
    low: caught === 0 ? 0 : Math.max(0, center - half),
    high: caught === expected ? 1 : Math.min(1, center + half),
  };
}

export function scoreGroup(caseRuns, reps) {
  const scorable = caseRuns.filter((c) => isCaseScorable(c, reps));
  const grades = scorable.flatMap((c) => gradeExpectedFindings(c, reps));
  const caught = count(grades, (g) => g === "caught");
  const expected = count(grades, (g) => g !== null);
  const nitOnly = count(grades, (g) => g === "nit_only");

  const controls = scorable.filter((c) => isControlCase(c.case));
  const controlDone = sum(controls, (c) => count(c.reviews, (r) => r.status === "done"));
  const controlComments = controls.flatMap((c) => c.reviews.flatMap(reviewFindings));
  const realCount = count(controlComments, (f) => f.judgement.label === "real");
  const noiseNumerator = controlComments.length - realCount;

  const allDone = sum(scorable, (c) => count(c.reviews, (r) => r.status === "done"));
  const allComments = scorable.flatMap((c) => c.reviews.flatMap(reviewFindings)).length;

  return {
    cases: caseRuns.length,
    unscored_cases: caseRuns.filter((c) => !isCaseScorable(c, reps)).map((c) => c.case.name),
    recall: {
      caught,
      expected,
      nit_only: nitOnly,
      margin: expected > 0 ? wilsonInterval(caught, expected) : null,
    },
    noise: {
      control_reviews: controlDone,
      value: controlDone > 0 ? noiseNumerator / controlDone : null,
      real: realCount,
      important: count(controlComments, (f) => isImportant(f) && f.judgement.label !== "real"),
      not_worth_raising: count(controlComments, (f) => f.judgement.label === "not_worth_raising"),
      unlabelled_important: count(controlComments, isUnlabelledImportant),
    },
    comments: {
      value: allDone > 0 ? allComments / allDone : null,
    },
  };
}

export function scoreRun(caseRuns, reps) {
  const testCases = caseRuns.filter((c) => c.case.split === "test");
  const visibleCases = caseRuns.filter((c) => c.case.split !== "test");
  return {
    visible: scoreGroup(visibleCases, reps),
    test: testCases.length > 0 ? scoreGroup(testCases, reps) : null,
  };
}

export function maybeDrawHoldoutSplit(cases, randomFn = Math.random, seenHeads = new Set()) {
  const bugCases = cases.filter((c) => !isControlCase(c));
  if (bugCases.length < HOLDOUT_MIN_BUG_PRS || cases.some((c) => c.split === "test")) {
    return cases;
  }
  const drawOneThird = (list) => {
    const unseen = list.filter((c) => !seenHeads.has(c.head)).map((c) => c.name);
    const seen = list.filter((c) => seenHeads.has(c.head)).map((c) => c.name);
    const picked = [];
    const target = Math.round(list.length / 3);
    while (picked.length < target) {
      const pool = unseen.length > 0 ? unseen : seen;
      if (pool.length === 0) break;
      picked.push(...pool.splice(Math.floor(randomFn() * pool.length), 1));
    }
    return picked;
  };
  const chosen = new Set([...drawOneThird(bugCases), ...drawOneThird(cases.filter(isControlCase))]);
  return cases.map((c) => (chosen.has(c.name) ? { ...c, split: "test" } : c));
}

export function selectDeterministicSample(cases, n) {
  if (n >= cases.length) return cases;
  const sorted = cases.slice().sort((a, b) => sha256(a.base + a.head).localeCompare(sha256(b.base + b.head)));
  const controls = sorted.filter(isControlCase);
  const bugs = sorted.filter((c) => !isControlCase(c));
  const bugCount = Math.max(Math.ceil(n / 2), n - controls.length);
  const picked = new Set([...bugs.slice(0, bugCount), ...controls.slice(0, n - Math.min(bugCount, bugs.length))]);
  return cases.filter((c) => picked.has(c));
}

export function formatRunTimestamp(date = new Date()) {
  return `${date.toISOString().slice(0, 19).replaceAll(":", "-")}Z`;
}

export function buildRunRecord({ run, partial, stopped, reviewer, judge, config, rules, setCases, cases }) {
  const allReviews = cases.flatMap((c) => c.reviews);
  return {
    version: FORMAT_VERSION,
    run,
    partial,
    stopped,
    reviewer,
    judge,
    reps: config.reps,
    level: config.review.level,
    max_findings: config.review.max_findings,
    review_md: rules[0]?.text ?? null,
    review_md_files: rules.slice(1),
    set_cases: setCases,
    cases_sha256: sha256(cases.map((c) => caseFingerprint(c.case)).sort().join("\n")),
    cost_usd: sum(allReviews, (r) => r.cost_usd ?? 0),
    reviews_without_cost: count(allReviews, (r) => !r.cost_known),
    scores: scoreRun(cases, config.reps),
    cases,
  };
}

export function isTestCase(caseObj, currentCases) {
  return (
    caseObj.split === "test" ||
    currentCases.some((c) => c.split === "test" && (c.name === caseObj.name || sameRange(c, caseObj)))
  );
}

export function lastWholeRun(runs) {
  for (let i = runs.length - 1; i >= 0; i--) {
    if (!runs[i].partial) return runs[i];
  }
  return undefined;
}

export function latestDisplayRun(runs) {
  return lastWholeRun(runs) ?? runs.at(-1);
}

export function runFingerprintEntries(run) {
  return Object.entries({
    reviewer: [run.reviewer.backend, run.reviewer.agent, run.reviewer.model],
    judge: [run.judge.backend, run.judge.agent, run.judge.model, run.judge.effort],
    reps: run.reps,
    level: run.level,
    "findings limit": run.max_findings,
    cases: run.cases_sha256,
    "REVIEW.md": [run.review_md, run.review_md_files],
  }).map(([k, v]) => [k, canonicalJson(v)]);
}

export function diffRunSettings(a, b) {
  const mapA = new Map(runFingerprintEntries(a));
  return runFingerprintEntries(b)
    .filter(([k, v]) => v !== mapA.get(k))
    .map(([k]) => k);
}

export function findComparablePriorRun(runs, current) {
  const wholeBefore = runs.filter((r) => !r.partial && r.run < current.run);
  const sameCases = wholeBefore.filter((r) => r.cases_sha256 === current.cases_sha256);
  for (let i = sameCases.length - 1; i >= 0; i--) {
    if (diffRunSettings(sameCases[i], current).length > 0) return sameCases[i];
  }
  return sameCases.at(-1) ?? wholeBefore.at(-1);
}

function matchingCompleteCase(runsList, targetCaseRun) {
  const targetFp = caseFingerprint(targetCaseRun.case);
  return runsList.flatMap((r) =>
    r.cases.filter(
      (c) =>
        c.case.head === targetCaseRun.case.head &&
        caseFingerprint(c.case) === targetFp &&
        isCaseComplete(c, r.reps),
    ),
  );
}

function mergeReviewsAcrossRuns(caseRuns) {
  return caseRuns.reduce((acc, cur) => ({
    case: cur.case,
    reviews: [...acc.reviews, ...cur.reviews],
  }));
}

function caughtVector(caseRun) {
  return gradeExpectedFindings(caseRun, caseRun.reviews.length).map((g) => Number(g === "caught"));
}

function raisedVector(caseRun) {
  return caseRun.case.expected_findings.map((f, idx) =>
    count(
      caseRun.reviews,
      (r) =>
        f.severity === "important" &&
        r.status === "done" &&
        r.findings.some((item) => item.judgement.matched_expected.includes(idx)),
    ),
  );
}

function commentsPerReview(caseRun) {
  return [scoreGroup([caseRun], caseRun.reviews.length).comments.value ?? 0];
}

function importantPerReview(caseRun) {
  return [count(caseRun.reviews.flatMap(reviewFindings), isImportant) / caseRun.reviews.length];
}

function noiseStats(caseRun) {
  return scoreGroup([caseRun], caseRun.reviews.length).noise;
}

function meanBeforeAfter(pairs, extractor) {
  const calc = (side) => sum(pairs, (p) => sum(p[side].flatMap(extractor)) / p[side].length);
  return { before: calc("old"), after: calc("now") };
}

function avgRateBeforeAfter(pairs, extractor) {
  if (pairs.length === 0) return null;
  const totals = meanBeforeAfter(pairs, extractor);
  return { before: totals.before / pairs.length, after: totals.after / pairs.length };
}

/**
 * Pooled within-group empirical variance across identical repeat runs:
 * Chance = 2 * sqrt( sum_i sigma_i^2 * (1/n_before + 1/n_after) )
 */
export function empiricalChanceBound(pairs, extractor) {
  const perCaseVariances = pairs.map(({ old: beforeList, now: afterList, repeats }) => {
    const squaredDevs = repeats.flatMap((group) => {
      if (group.length <= 1) return [];
      const vals = group.map((cr) => sum(extractor(cr)));
      const mean = sum(vals) / group.length;
      return vals.map((v) => (v - mean) ** 2);
    });
    const dof = sum(repeats, (g) => Math.max(0, g.length - 1));
    return dof > 0 ? (sum(squaredDevs) / dof) * (1 / beforeList.length + 1 / afterList.length) : 0;
  });
  return 2 * Math.sqrt(sum(perCaseVariances));
}

function rateChanceBound(pairs, extractor, reps) {
  if (pairs.length === 0) return 0;
  return Math.max(1 / reps, empiricalChanceBound(pairs, extractor)) / pairs.length;
}

function summarizeComparedGroup(pairs, beforeReps, afterReps) {
  const controls = pairs.filter((p) => isControlCase(mergeReviewsAcrossRuns(p.now).case));
  const bugs = count(
    pairs.flatMap((p) => mergeReviewsAcrossRuns(p.now).case.expected_findings),
    (f) => f.severity === "important",
  );
  const latestControls = controls.map((p) => ({ ...p, old: p.old.slice(-1), now: p.now.slice(-1) }));
  const realTotals = meanBeforeAfter(latestControls, (cr) => [noiseStats(cr).real]);
  const hasRepeats = pairs.some((p) => p.repeats.some((g) => g.length > 1));

  return {
    sharedCases: pairs.length,
    bugs,
    caught: meanBeforeAfter(pairs, caughtVector),
    raised: meanBeforeAfter(pairs, raisedVector),
    tries: { before: bugs * beforeReps, after: bugs * afterReps },
    noise: avgRateBeforeAfter(controls, commentsPerReview),
    important: avgRateBeforeAfter(controls, importantPerReview),
    afterLabels:
      realTotals.before + realTotals.after > 0
        ? {
            important: meanBeforeAfter(latestControls, (cr) => [noiseStats(cr).important / cr.reviews.length / controls.length]),
            unlabelled: meanBeforeAfter(latestControls, (cr) => [noiseStats(cr).unlabelled_important]),
          }
        : null,
    comments: avgRateBeforeAfter(pairs, commentsPerReview),
    chance: hasRepeats
      ? {
          caught: Math.min(bugs, Math.max(1, empiricalChanceBound(pairs, caughtVector))),
          raised: Math.min(bugs * afterReps, Math.max(1, empiricalChanceBound(pairs, raisedVector))),
          noise: rateChanceBound(controls, commentsPerReview, afterReps),
          important: rateChanceBound(controls, importantPerReview, afterReps),
          afterLabels: rateChanceBound(latestControls, importantPerReview, afterReps),
        }
      : null,
  };
}

function ruleLinesSet(run) {
  const texts = [run.review_md ?? "", ...(run.review_md_files ?? []).map((f) => f.text)];
  return new Set(
    texts
      .flatMap((t) => t.split("\n"))
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

export function compareRuns(beforeRun, afterRun, currentCases, allRuns = []) {
  const differences = diffRunSettings(beforeRun, afterRun);
  const wholeUpToAfter = allRuns.filter((r) => !r.partial && r.run <= afterRun.run);

  const poolSide = (anchor) => {
    if (anchor.partial || (anchor === afterRun && differences.length === 0)) return [anchor];
    const identical = wholeUpToAfter
      .filter((r) => r.run !== beforeRun.run && r.run !== afterRun.run && diffRunSettings(r, anchor).length === 0)
      .slice(1 - POOL_MAX_RUNS);
    return [...identical, anchor];
  };

  const beforePool = poolSide(beforeRun);
  const afterPool = poolSide(afterRun);

  const repeatGroupsMap = new Map();
  for (const r of wholeUpToAfter) {
    if ([beforeRun, afterRun].some((a) => diffRunSettings(r, a).every((d) => d === "REVIEW.md"))) {
      const key = canonicalJson(runFingerprintEntries(r));
      if (!repeatGroupsMap.has(key)) repeatGroupsMap.set(key, []);
      repeatGroupsMap.get(key).push(r);
    }
  }
  const repeatGroups = [...repeatGroupsMap.values()];

  const shared = afterRun.cases
    .filter((c) => isCaseComplete(c, afterRun.reps) && matchingCompleteCase([beforeRun], c).length > 0)
    .map((c) => ({
      old: matchingCompleteCase(beforePool, c),
      now: matchingCompleteCase(afterPool, c),
      repeats: repeatGroups.map((grp) => matchingCompleteCase(grp, c)),
    }));

  const visibleShared = shared.filter((p) => [...p.old, ...p.now].every((cr) => !isTestCase(cr.case, currentCases)));
  const testShared = shared.filter((p) => [...p.old, ...p.now].every((cr) => cr.case.split === "test"));

  const transitions = visibleShared.flatMap((p) => {
    const mergedOld = mergeReviewsAcrossRuns(p.old);
    const mergedNow = mergeReviewsAcrossRuns(p.now);
    const nowGrades = gradeExpectedFindings(mergedNow, mergedNow.reviews.length);
    const oldGrades = gradeExpectedFindings(mergedOld, mergedOld.reviews.length);
    const oldRaised = raisedVector(mergedOld);
    const nowRaised = raisedVector(mergedNow);
    return oldGrades.map((was, idx) => ({
      bug: { case: mergedNow.case.name, finding: idx, of: nowGrades.length },
      was,
      is: nowGrades[idx],
      isDropped: oldRaised[idx] > 0 && nowRaised[idx] === 0,
    }));
  });

  const beforeLines = ruleLinesSet(beforeRun);
  const afterLines = ruleLinesSet(afterRun);
  const ruleDiff = [
    ...[...afterLines].filter((l) => !beforeLines.has(l)).map((l) => `+ ${l}`),
    ...[...beforeLines].filter((l) => !afterLines.has(l)).map((l) => `- ${l}`),
  ];

  return {
    before: beforeRun.run,
    runs: { before: beforePool.length, after: afterPool.length },
    differences,
    ruleLines: ruleDiff,
    partialRuns: [beforeRun, afterRun].filter((r) => r.partial).map((r) => r.run),
    visible: summarizeComparedGroup(visibleShared, beforeRun.reps, afterRun.reps),
    gained: transitions.filter((t) => t.was !== "caught" && t.is === "caught").map((t) => t.bug),
    lost: transitions.filter((t) => t.was === "caught" && t.is === "missed").map((t) => t.bug),
    demoted: transitions.filter((t) => t.was === "caught" && t.is === "nit_only").map((t) => t.bug),
    dropped: transitions.filter((t) => t.isDropped).map((t) => t.bug),
    test: testShared.length > 0 ? summarizeComparedGroup(testShared, beforeRun.reps, afterRun.reps) : null,
  };
}

export function commentShortId(runId, caseName, rep, findingIdx) {
  return sha256([runId, caseName, rep, findingIdx].join("/")).slice(0, 8);
}

export function extractUnlabelledExtras(run, currentCases) {
  const clusters = [];
  for (const cr of run.cases) {
    const { name, base, head } = cr.case;
    const saved = currentCases.find((c) => sameRange(c, cr.case));
    if (!saved || !isControlCase(saved) || !isControlCase(cr.case) || isTestCase(cr.case, currentCases) || !isCaseScorable(cr, run.reps)) {
      continue;
    }
    const items = cr.reviews
      .flatMap((r) =>
        reviewFindings(r).flatMap((item, idx) =>
          isUnlabelledImportant(item) ? [{ ...item.finding, rep: r.rep, at: idx }] : [],
        ),
      )
      .sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));

    const groups = [];
    for (const it of items) {
      const lastGroup = groups.at(-1);
      const lastItem = lastGroup?.at(-1);
      if (lastGroup && lastItem?.file === it.file && (it.line ?? 0) - (lastItem.line ?? 0) <= EXTRAS_LINE_RADIUS) {
        lastGroup.push(it);
      } else {
        groups.push([it]);
      }
    }

    const doneReviews = count(cr.reviews, (r) => r.status === "done");
    for (const grp of groups) {
      clusters.push({
        case: name,
        base,
        head,
        file: grp[0].file,
        raised_in: new Set(grp.map((g) => g.rep)).size,
        reviews: doneReviews,
        comments: grp.map((g) => ({
          id: commentShortId(run.run, name, g.rep, g.at),
          line: g.line,
          summary: g.summary,
          failure_scenario: g.failure_scenario,
        })),
      });
    }
  }
  return clusters.sort((a, b) => b.raised_in - a.raised_in);
}

// --- Terminal Formatters ---

function kv(label, value) {
  return `${label.padEnd(LABEL_PAD - 1)} ${value}`;
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

function pct(x) {
  const p = Math.round(x * 100);
  if (p === 100 && x < 1) return "99%";
  if (p === 0 && x > 0) return "1%";
  return `${p}%`;
}

function formatCost(run) {
  if (run.reviews_without_cost === 0) return `$${run.cost_usd.toFixed(2)}`;
  return run.cost_usd > 0 ? `at least $${run.cost_usd.toFixed(2)}` : "unknown (subscription/CLI)";
}

function chanceTag(pair, threshold) {
  if (threshold === undefined) return "";
  return Math.abs(pair.after - pair.before) > threshold + 1e-9 ? " (more than chance)" : " (within chance)";
}

function formatBugList(list) {
  return list.map((b) => (b.of === 1 ? b.case : `${b.case} (finding ${b.finding + 1})`)).join(", ");
}

function formatScoreLines(run, groupScore, sizeNote, showLabelHint) {
  const { recall, noise, comments, unscored_cases } = groupScore;
  const unscoredExpected = count(
    run.cases
      .filter((c) => unscored_cases.includes(c.case.name))
      .flatMap((c) => c.case.expected_findings),
    (f) => f.severity === "important",
  );
  const noiseNotes = [];
  if (noise.real > 0) noiseNotes.push(`${noise.real} marked real and not counted`);
  if (noise.not_worth_raising > 0) noiseNotes.push(`${noise.not_worth_raising} marked not worth raising`);
  if (noise.unlabelled_important > 0) {
    noiseNotes.push(
      `${noise.unlabelled_important} important not labelled yet${showLabelHint ? ': see "show --extras", then "label"' : ""}`,
    );
  }
  const lines = [
    kv(
      "Recall",
      recall.expected > 0
        ? `${recall.caught} of ${recall.expected} ${plural(recall.expected, "finding")} caught${
            recall.nit_only > 0 ? ` (${recall.nit_only} more only as a nit)` : ""
          }${unscoredExpected > 0 ? `, with ${unscoredExpected} more not scored` : ""}`
        : "no findings were scored",
    ),
    kv(
      "Noise",
      noise.value === null
        ? "no healthy PRs were scored"
        : `${noise.value.toFixed(1)} comments per healthy PR, ${(noise.important / noise.control_reviews).toFixed(1)} of them important${
            noiseNotes.length > 0 ? ` (${noiseNotes.join(", ")})` : ""
          }`,
    ),
  ];
  if (comments.value !== null) lines.push(kv("Comments", `${comments.value.toFixed(1)} per review`));
  if (recall.margin && unscoredExpected === 0) {
    lines.push(
      kv(
        "Margin",
        `recall could be ${pct(recall.margin.low)} to ${pct(recall.margin.high)} with ${recall.expected} ${plural(recall.expected, "finding")}${sizeNote}`,
      ),
    );
  }
  return lines;
}

export function formatComparison(cmp) {
  const totalShared = cmp.visible.sharedCases + (cmp.test?.sharedCases ?? 0);
  if (totalShared === 0) return `Compared with ${cmp.before}: no case can be compared\n`;

  const onlyRulesChanged = cmp.differences.every((d) => d === "REVIEW.md");
  const visChance = onlyRulesChanged ? cmp.visible.chance : undefined;
  const testChance = onlyRulesChanged ? cmp.test?.chance : undefined;

  const lines = [
    `Compared with ${cmp.before} on ${totalShared} ${plural(totalShared, "case")}${
      cmp.test ? ` (test cases: ${cmp.test.sharedCases})` : ""
    }${cmp.runs.before + cmp.runs.after > 2 ? `, means of ${cmp.runs.before} before and ${cmp.runs.after} now` : ""}`,
  ];
  if (cmp.differences.length > 0) lines.push(kv("Differ in", cmp.differences.join(", ")));
  const shownRuleDiff = [
    ...cmp.ruleLines.filter((l) => l.startsWith("+")).slice(0, 4),
    ...cmp.ruleLines.filter((l) => l.startsWith("-")).slice(0, 4),
  ];
  for (const l of shownRuleDiff) lines.push(kv("", truncate(l, 160)));
  if (cmp.ruleLines.length > shownRuleDiff.length) {
    lines.push(kv("", `and ${cmp.ruleLines.length - shownRuleDiff.length} more`));
  }
  if (cmp.partialRuns.length > 0) {
    lines.push(kv("Partial", `${cmp.partialRuns.join(" and ")} covered only part of the set`));
  }

  const v = cmp.visible;
  if (v.bugs > 0) {
    lines.push(
      kv(
        "Caught",
        `${round1(v.caught.before)} of ${v.bugs} ${plural(v.bugs, "finding")} before, ${round1(v.caught.after)} of ${v.bugs} now${chanceTag(v.caught, visChance?.caught)}${
          v.chance && v.caught.before <= v.chance.caught ? ". Too few to show harm: read Raised" : ""
        }`,
      ),
    );
  }
  if (cmp.gained.length > 0) lines.push(kv("Gained", formatBugList(cmp.gained)));
  if (cmp.lost.length > 0) lines.push(kv("Lost", formatBugList(cmp.lost)));
  if (cmp.demoted.length > 0) lines.push(kv("Now a nit", formatBugList(cmp.demoted)));
  if (v.bugs > 0) {
    lines.push(
      kv(
        "Raised",
        `${round1(v.raised.before)} of ${v.tries.before} times before, ${round1(v.raised.after)} of ${v.tries.after} now, at any severity${chanceTag(v.raised, visChance?.raised)}${
          v.chance ? `. Chance: up to ${round1(v.chance.raised)}` : ""
        }`,
      ),
    );
  }
  if (cmp.dropped.length > 0) lines.push(kv("Dropped", `no longer raised: ${formatBugList(cmp.dropped)}`));
  if (v.noise) {
    lines.push(
      kv(
        "Noise",
        `${v.noise.before.toFixed(2)} comments per healthy PR before, ${v.noise.after.toFixed(2)} now${chanceTag(v.noise, visChance?.noise)}${
          v.afterLabels ? ". Labels not applied" : ""
        }`,
      ),
    );
  }
  if (v.important) {
    lines.push(
      kv(
        "Important",
        `${v.important.before.toFixed(2)} comments per healthy PR before, ${v.important.after.toFixed(2)} now${chanceTag(v.important, visChance?.important)}`,
      ),
    );
  }
  if (v.afterLabels) {
    lines.push(
      kv(
        "After labels",
        `${v.afterLabels.important.before.toFixed(2)} important/healthy PR before (${round1(v.afterLabels.unlabelled.before)} unlabelled), ${v.afterLabels.important.after.toFixed(2)} now (${round1(v.afterLabels.unlabelled.after)} unlabelled), excluding real${chanceTag(v.afterLabels.important, visChance?.afterLabels)}${
          v.chance ? `. Chance: up to ${v.chance.afterLabels.toFixed(2)}` : ""
        }`,
      ),
    );
  }
  if (v.comments) {
    lines.push(kv("Comments", `${v.comments.before.toFixed(1)} per review before, ${v.comments.after.toFixed(1)} now`));
  }
  if (v.bugs > 0 || v.noise) {
    const chanceText = v.chance
      ? `up to ${[
          ...(v.bugs > 0 ? [`${round1(v.chance.caught)} of ${v.bugs} ${plural(v.bugs, "finding")}`] : []),
          ...(v.noise ? [`${v.chance.noise.toFixed(2)} comments/healthy PR and ${v.chance.important.toFixed(2)} important`] : []),
        ].join(", ")}, going by identical runs`
      : "not measured yet. Run twice with nothing changed to measure baseline jitter";
    lines.push(kv("Chance", chanceText));
  }
  if (cmp.test && cmp.test.bugs > 0) {
    lines.push(
      kv(
        "Test cases",
        `${round1(cmp.test.caught.before)} of ${cmp.test.bugs} before, ${round1(cmp.test.caught.after)} of ${cmp.test.bugs} now${chanceTag(cmp.test.caught, testChance?.caught)}${
          cmp.test.chance ? `. Chance: up to ${round1(cmp.test.chance.caught)} of ${cmp.test.bugs}` : ""
        }`,
      ),
    );
  }
  if (cmp.test?.noise) {
    lines.push(
      kv(
        "Test noise",
        `${cmp.test.noise.before.toFixed(2)} comments per healthy PR before, ${cmp.test.noise.after.toFixed(2)} now${chanceTag(cmp.test.noise, testChance?.noise)}`,
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatRunSummary(run, comparison = null, isLatestWhole = !run.partial) {
  const { visible, test } = run.scores;
  const allReviews = run.cases.flatMap((c) => c.reviews);
  const isSample = !run.partial && run.cases.length < run.set_cases;
  const totalExpected = count(
    run.cases.flatMap((c) => c.case.expected_findings),
    (f) => f.severity === "important",
  );
  const sizeNote =
    run.partial || isSample
      ? ""
      : totalExpected < 20
        ? ". About 20 findings is a good size to tune on"
        : totalExpected < 200
          ? ". About 200 findings is a good size for a rollout decision"
          : "";

  const lines = [
    ...formatScoreLines(run, visible, sizeNote, isLatestWhole),
    kv("Cost", `${formatCost(run)} for ${allReviews.length} ${plural(allReviews.length, "review")}`),
  ];
  if (isSample) lines.push(kv("Sample", `${run.cases.length} of ${run.set_cases} cases`));
  if (run.review_md === null) lines.push(kv("REVIEW.md", "none in this repo"));
  const failedReviews = count(allReviews, (r) => r.status === "failed");
  if (failedReviews > 0 && run.stopped === null) {
    lines.push(kv("Failed", `${failedReviews} ${plural(failedReviews, "review")} failed`));
  }
  if (run.stopped !== null) {
    const unfinished = count(run.cases, (c) => !isCaseComplete(c, run.reps));
    lines.push(kv("Unfinished", `${unfinished} ${plural(unfinished, "case")}`));
    lines.push(kv("Stopped", run.stopped));
  }
  if (test) {
    lines.push(
      "",
      `Test cases, kept apart from tuning (totals over ${test.cases - test.unscored_cases.length} of ${test.cases})`,
      ...formatScoreLines(run, { ...test, noise: { ...test.noise, unlabelled_important: 0 } }, "", isLatestWhole),
    );
  }
  lines.push("");
  if (comparison) lines.push(formatComparison(comparison));
  return lines.join("\n");
}

export function formatHistoryTable(runs) {
  if (runs.length === 0) return "No runs yet.\n";
  const header = ["Run", "Recall", "Test", "Noise", "Important", "Comments", "Cost", "Changed"];
  const rows = [
    header,
    ...runs.map((r) => {
      const prevWhole = runs.filter((x) => !x.partial && x.run < r.run).at(-1) ?? r;
      const diffs = diffRunSettings(prevWhole, r);
      const v = r.scores.visible;
      const t = r.scores.test;
      const notes = [];
      if (r.partial) notes.push(r.stopped ? "not finished" : "no case scored");
      else if (r.cases.length < r.set_cases) notes.push(`sample of ${r.cases.length}`);
      if (diffs.length > 0) notes.push(diffs.join(", "));
      if (v.noise.real > 0) notes.push(`${v.noise.real} real excluded`);
      return [
        r.run,
        v.recall.expected ? `${v.recall.caught} of ${v.recall.expected}` : "-",
        t?.recall.expected ? `${t.recall.caught} of ${t.recall.expected}` : "-",
        v.noise.value === null ? "-" : v.noise.value.toFixed(1),
        v.noise.value === null ? "-" : (v.noise.important / v.noise.control_reviews).toFixed(1),
        v.comments.value === null ? "-" : v.comments.value.toFixed(1),
        formatCost(r),
        notes.join("; "),
      ];
    }),
  ];
  const widths = header.map((_, col) => Math.max(...rows.map((r) => r[col].length)));
  return `${rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n")}\n`;
}

export function formatCaseDetails(caseRun, reps) {
  const { name, base, head, source, expected_findings } = caseRun.case;
  const doneLists = caseRun.reviews.filter((r) => r.status === "done").map((r) => r.findings);
  const scorable = isCaseScorable(caseRun, reps);
  const grades = gradeExpectedFindings(caseRun, reps);
  const labelMap = { caught: "caught", nit_only: "caught only as a nit", missed: "missed" };

  const lines = [
    `${name}: ${isControlCase(caseRun.case) ? "a healthy PR, with no known bug" : "a bug PR"}`,
    `Base    ${base}`,
    `Head    ${head}`,
    ...(source ? [`Source  ${source}`] : []),
    ...(!scorable ? [`Not scored: needs ${Math.floor(reps / 2) + 1} of ${reps} finished reviews, has ${doneLists.length}.`] : []),
    "",
  ];

  for (const [idx, exp] of expected_findings.entries()) {
    const matchedPerRep = doneLists.map((list) => list.filter((item) => item.judgement.matched_expected.includes(idx)));
    const state = scorable ? (grades[idx] ? labelMap[grades[idx]] : "not counted (not important)") : "not scored";
    lines.push(
      `Expected finding ${idx + 1}, ${exp.severity}, ${exp.file}${exp.line ? `:${exp.line}` : ""}: ${state}`,
      `  ${sanitizeText(exp.summary)}`,
      ...(exp.failure_scenario ? [`  ${sanitizeText(exp.failure_scenario)}`] : []),
      `  Raised in ${count(matchedPerRep, (m) => m.length > 0)} of ${doneLists.length} reviews, as important in ${count(matchedPerRep, (m) => m.some(isImportant))}.`,
    );
  }
  if (expected_findings.length > 0) lines.push("");

  for (const rev of caseRun.reviews) {
    if (rev.status === "failed") {
      lines.push(`Review ${rev.rep}: failed after ${rev.attempts} ${plural(rev.attempts, "try", "tries")}`, `  ${rev.error}`);
      continue;
    }
    lines.push(`Review ${rev.rep}: ${rev.findings.length} ${plural(rev.findings.length, "comment")}`);
    for (const [fi, item] of rev.findings.entries()) {
      const f = item.finding;
      const j = item.judgement;
      const matchText =
        j.matched_expected.length > 0
          ? `Raises expected ${plural(j.matched_expected.length, "finding")} ${j.matched_expected.map((x) => x + 1).join(", ")}`
          : "Raises no expected finding";
      const lblText = j.label ? ` Marked ${j.label.replaceAll("_", " ")}.` : "";
      lines.push(
        `  ${fi + 1}. ${f.severity}, ${f.file}${f.line ? `:${f.line}` : ""}. ${matchText}.${lblText}`,
        `     ${sanitizeText(f.summary)}`,
        ...(f.failure_scenario ? [`     ${sanitizeText(f.failure_scenario)}`] : []),
        ...(j.reason ? [`     Judge: ${sanitizeText(j.reason)}`] : []),
      );
    }
    for (const m of rev.missed) {
      lines.push(`  Missed expected finding ${m.expected + 1}: ${sanitizeText(m.why)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatExtrasList(clusters) {
  const lines = [];
  for (const cl of clusters) {
    lines.push(`${cl.case} at ${cl.head}, raised in ${cl.raised_in} of ${cl.reviews} ${plural(cl.reviews, "review")}`);
    for (const cm of cl.comments) {
      lines.push(`  ${cm.id}  ${cl.file}${cm.line ? `:${cm.line}` : ""}`);
      lines.push(`            ${truncate(sanitizeText(cm.summary), 300)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
