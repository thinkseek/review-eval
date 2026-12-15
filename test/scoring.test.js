import assert from "node:assert/strict";
import test from "node:test";
import { extractJsonPayload, normalizeJudgeResults, normalizeReviewFindings } from "../src/backends.js";
import {
  buildRunRecord,
  compareRuns,
  formatComparison,
  gradeExpectedFindings,
  maybeDrawHoldoutSplit,
  scoreRun,
  selectDeterministicSample,
  wilsonInterval,
} from "../src/scoring.js";

function makeSha(seed) {
  return String(seed).padStart(40, "0");
}

function makeBugCase(i, extra = {}) {
  return {
    name: `pr-${i}`,
    base: makeSha(i * 2),
    head: makeSha(i * 2 + 1),
    expected_findings: [
      {
        file: "src/app.js",
        line: 10,
        severity: "important",
        summary: `Bug ${i}`,
        failure_scenario: "Fails on null",
      },
    ],
    ...extra,
  };
}

function makeControlCase(i, extra = {}) {
  return {
    name: `pr-ctrl-${i}`,
    base: makeSha(1000 + i * 2),
    head: makeSha(1000 + i * 2 + 1),
    expected_findings: [],
    ...extra,
  };
}

function makeDoneReview(rep, findings) {
  return {
    status: "done",
    rep,
    attempts: 1,
    model: "test-model",
    cost_usd: 0.1,
    cost_known: true,
    findings,
    missed: [],
    notes: [],
  };
}

function makeFinding(severity, matchedExpected = [], label = null) {
  return {
    finding: {
      file: "src/app.js",
      line: 10,
      severity,
      summary: "Detected issue",
      failure_scenario: "Triggers crash",
    },
    judgement: {
      matched_expected: matchedExpected,
      label,
      reason: "Matched root cause",
    },
  };
}

test("majority vote grading distinguishes caught, nit_only, and missed", () => {
  const c = makeBugCase(1);
  // 2/3 important => caught
  const caughtRun = {
    case: c,
    reviews: [
      makeDoneReview(1, [makeFinding("important", [0])]),
      makeDoneReview(2, [makeFinding("important", [0])]),
      makeDoneReview(3, []),
    ],
  };
  assert.deepEqual(gradeExpectedFindings(caughtRun, 3), ["caught"]);

  // 1 important + 1 nit => 2/3 matched total, 1/3 important => nit_only
  const nitRun = {
    case: c,
    reviews: [
      makeDoneReview(1, [makeFinding("important", [0])]),
      makeDoneReview(2, [makeFinding("nit", [0])]),
      makeDoneReview(3, []),
    ],
  };
  assert.deepEqual(gradeExpectedFindings(nitRun, 3), ["nit_only"]);

  // 1/3 matched => missed
  const missedRun = {
    case: c,
    reviews: [
      makeDoneReview(1, [makeFinding("important", [0])]),
      makeDoneReview(2, []),
      makeDoneReview(3, []),
    ],
  };
  assert.deepEqual(gradeExpectedFindings(missedRun, 3), ["missed"]);
});

test("wilsonInterval computes valid 95% confidence bounds", () => {
  const ci = wilsonInterval(3, 4);
  assert.ok(ci.low > 0.25 && ci.low < 0.35);
  assert.ok(ci.high > 0.9 && ci.high < 0.98);
  assert.equal(wilsonInterval(0, 5).low, 0);
  assert.equal(wilsonInterval(5, 5).high, 1);
});

test("holdout split triggers at 20 bug PRs with stratified 1/3 split preferring unseen cases", () => {
  const small = Array.from({ length: 19 }, (_, i) => makeBugCase(i + 1));
  assert.equal(maybeDrawHoldoutSplit(small), small);

  const cases = [
    ...Array.from({ length: 21 }, (_, i) => makeBugCase(i + 1)),
    ...Array.from({ length: 18 }, (_, i) => makeControlCase(i + 1)),
  ];
  // First 14 bug cases were seen earlier; remaining 7 bug cases are unseen
  const seenHeads = new Set(cases.slice(0, 14).map((c) => c.head));
  const drawn = maybeDrawHoldoutSplit(cases, () => 0.1, seenHeads);
  const testBugs = drawn.filter((c) => c.split === "test" && c.expected_findings.length > 0);
  const testCtrls = drawn.filter((c) => c.split === "test" && c.expected_findings.length === 0);
  assert.equal(testBugs.length, 7); // round(21/3)
  assert.equal(testCtrls.length, 6); // round(18/3)
  // All 7 unseen bug cases should be picked first
  assert.ok(testBugs.every((c) => !seenHeads.has(c.head)));
  // Calling again does not re-draw
  assert.equal(maybeDrawHoldoutSplit(drawn), drawn);
});

test("selectDeterministicSample balances bugs and controls deterministically", () => {
  const cases = [
    ...Array.from({ length: 10 }, (_, i) => makeBugCase(i + 1)),
    ...Array.from({ length: 10 }, (_, i) => makeControlCase(i + 1)),
  ];
  const s1 = selectDeterministicSample(cases, 6);
  const s2 = selectDeterministicSample(cases, 6);
  assert.equal(s1.length, 6);
  assert.deepEqual(
    s1.map((c) => c.name),
    s2.map((c) => c.name),
  );
  assert.equal(s1.filter((c) => c.expected_findings.length > 0).length, 3);
  assert.equal(s1.filter((c) => c.expected_findings.length === 0).length, 3);
});

test("compareRuns computes empirical variance chance threshold and labels more than chance", () => {
  const bugs = Array.from({ length: 6 }, (_, i) => makeBugCase(i + 1));
  const ctrls = Array.from({ length: 4 }, (_, i) => makeControlCase(i + 1));
  const allCases = [...bugs, ...ctrls];
  const cfg = {
    reps: 3,
    review: { level: "high", max_findings: "default" },
    reviewer: { backend: "herdr", agent: "codex", model: "m1" },
    judge: { backend: "herdr", agent: "codex", model: "m1", effort: "medium" },
  };
  const makeRun = (runId, reviewMd, caughtCount, noisePerReview) =>
    buildRunRecord({
      run: runId,
      partial: false,
      stopped: null,
      reviewer: cfg.reviewer,
      judge: cfg.judge,
      config: cfg,
      rules: reviewMd ? [{ path: "REVIEW.md", text: reviewMd }] : [],
      setCases: allCases.length,
      cases: allCases.map((c, idx) => {
        if (c.expected_findings.length > 0) {
          const hit = idx < caughtCount;
          return {
            case: c,
            reviews: [1, 2, 3].map((rep) => makeDoneReview(rep, hit ? [makeFinding("important", [0])] : [])),
          };
        }
        return {
          case: c,
          reviews: [1, 2, 3].map((rep) =>
            makeDoneReview(
              rep,
              Array.from({ length: noisePerReview }, () => makeFinding("important", [])),
            ),
          ),
        };
      }),
    });

  // Two identical baseline runs (zero variance => chance floor = 1 caught)
  const r1 = makeRun("2026-12-15T10-00-00Z", null, 2, 2);
  const r2 = makeRun("2026-12-15T10-10-00Z", null, 2, 2);
  // After adding REVIEW.md: caught jumps from 2 -> 5 (+3 > 1 => more than chance!)
  const r3 = makeRun("2026-12-15T10-20-00Z", "Check null derefs.", 5, 1);

  const cmp = compareRuns(r2, r3, allCases, [r1, r2, r3]);
  assert.equal(cmp.runs.before, 2);
  assert.equal(cmp.runs.after, 1);
  assert.equal(cmp.visible.caught.before, 2);
  assert.equal(cmp.visible.caught.after, 5);
  assert.equal(cmp.visible.chance.caught, 1);
  const rendered = formatComparison(cmp);
  assert.match(rendered, /2 of 6 findings before, 5 of 6 now \(more than chance\)/);
  assert.match(rendered, /2\.00 comments per healthy PR before, 1\.00 now \(more than chance\)/);
});

test("extractJsonPayload handles raw JSON, envelopes, fenced JSON, and JSONL", () => {
  const sample = { findings: [{ file: "a.js", line: 1, severity: "important", summary: "x", failure_scenario: "y" }] };
  assert.deepEqual(extractJsonPayload(JSON.stringify(sample)).data, sample);
  assert.deepEqual(
    extractJsonPayload(JSON.stringify({ total_cost_usd: 0.42, result: "```json\n" + JSON.stringify(sample) + "\n```" })),
    { data: sample, costUsd: 0.42, model: null },
  );
  assert.deepEqual(
    extractJsonPayload(`{"type":"status"}\n{"type":"item","item":{"text":${JSON.stringify(JSON.stringify(sample))}}}`).data,
    sample,
  );
  assert.equal(normalizeReviewFindings(sample, "/repo").length, 1);
  assert.equal(normalizeJudgeResults({ results: [{ number: 1, reason: "ok", findings: [1] }] }, 1, 1).length, 1);
  assert.equal(normalizeJudgeResults({ results: [{ number: 1, reason: "bad idx", findings: [2] }] }, 1, 1), null);
});

test("scoreRun separates visible and test splits and excludes real labels from noise", () => {
  const ctrl = makeControlCase(1);
  const scored = scoreRun(
    [
      {
        case: ctrl,
        reviews: [
          makeDoneReview(1, [makeFinding("important", [], "real"), makeFinding("important", [], null)]),
          makeDoneReview(2, [makeFinding("nit", [], null)]),
          makeDoneReview(3, []),
        ],
      },
    ],
    3,
  );
  // 3 total comments, 1 marked real => 2 noise comments / 3 reviews
  assert.equal(scored.visible.noise.real, 1);
  assert.equal(scored.visible.noise.unlabelled_important, 1);
  assert.ok(Math.abs(scored.visible.noise.value - 2 / 3) < 1e-9);
});
