import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BackendError,
  invokeModel,
  normalizeJudgeResults,
  normalizeReviewFindings,
  resolveInnerAgent,
} from "./backends.js";
import { buildBugJudgePrompt, buildLabelJudgePrompt, buildReviewerPrompt } from "./prompts.js";
import { prepareTimeCapsule } from "./sandbox.js";
import { FAILED_DIR, sum, unique } from "./schema.js";
import { isCaseScorable, isCaseComplete } from "./scoring.js";

const MAX_CONSECUTIVE_FAILED_CASES = 3;
const STOP_EARLY_ERR = "The run stopped before this review finished.";

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

function createLimiter(maxConcurrency) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < maxConcurrency && queue.length > 0) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
}

function caseAlreadyUnscorable(state, evalCase) {
  const reps = state.plan.config.reps;
  const fails = state.failures.get(evalCase.name) ?? 0;
  return (reps - fails) * 2 <= reps;
}

function buildCaseResults(state) {
  return state.plan.cases.map((evalCase) => ({
    case: evalCase,
    reviews: state.ended
      .filter((e) => e.evalCase === evalCase)
      .map((e) => e.record)
      .sort((a, b) => a.rep - b.rep),
  }));
}

async function runSingleReviewAndJudge(state, stats, evalCase, rep, attempt) {
  const { plan, signal } = state;
  const judgeSignal = plan.judgeSignal ?? plan.signal;
  const checkout = await prepareTimeCapsule({
    repoDir: plan.repoDir,
    evalDir: plan.evalDir,
    base: evalCase.base,
    head: evalCase.head,
    rules: plan.rules,
    tmpRoot: plan.tmpRoot,
    signal,
  });

  let scratchDir;
  try {
    scratchDir = await mkdtemp(path.join(plan.tmpRoot, "scratch-"));
    if (signal.aborted) throw new BackendError("The run stopped.", { next: "give_up" });

    const reviewPrompt = buildReviewerPrompt({
      level: plan.config.review.level,
      maxFindings: plan.config.review.max_findings,
      base: checkout.base,
      head: checkout.head,
      rulesCommit: checkout.rulesCommit,
      rules: plan.rules,
      customPrompt: plan.customPrompt,
    });

    let reviewRes;
    try {
      const invoked = await invokeModel({
        cfg: plan.config.reviewer,
        role: "reviewer",
        label: `${evalCase.name}-r${rep}`,
        cwd: checkout.dir,
        scratchDir,
        prompt: reviewPrompt,
        meta: {
          base: checkout.base,
          head: checkout.head,
          rulesCommit: checkout.rulesCommit,
          rules: plan.rules,
          caseName: evalCase.name,
          attempt,
        },
        signal,
      });
      if (invoked.costUsd !== null) stats.costUsd += invoked.costUsd;
      else {
        stats.isCostKnown = false;
        stats.unreported++;
      }

      const findings = normalizeReviewFindings(invoked.payload, checkout.dir);
      if (findings === null) {
        throw new BackendError("Reviewer output did not contain a valid JSON findings list.", {
          costUsd: invoked.costUsd,
          next: "retry",
          transcript: invoked.transcript,
        });
      }
      reviewRes = {
        findings,
        model: invoked.model,
        notes: [],
      };
    } finally {
      await checkout.dispose().catch(() => {});
    }

    // Judging phase (runs on judgeSignal so 1st Ctrl+C still finishes scoring completed reviews)
    stats.judging = true;
    if (judgeSignal.aborted) throw new BackendError("The run stopped.", { next: "give_up" });
    if (caseAlreadyUnscorable(state, evalCase)) {
      throw new BackendError("Too many reviews of this case already failed.", { next: "give_up" });
    }

    const judged = await judgeFindings({
      plan,
      stats,
      evalCase,
      rep,
      findings: reviewRes.findings,
      scratchDir,
      signal: judgeSignal,
    });

    return { review: reviewRes, judged };
  } finally {
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function judgeFindings({ plan, stats, evalCase, rep, findings, scratchDir, signal }) {
  const isControl = evalCase.expected_findings.length === 0;
  const targets = isControl ? (evalCase.labels ?? []) : evalCase.expected_findings;
  const wrapped = findings.map((f) => ({
    finding: f,
    judgement: { matched_expected: [], label: null, reason: "" },
  }));

  if (targets.length === 0 || wrapped.length === 0) {
    return {
      findings: wrapped,
      missed: isControl
        ? []
        : evalCase.expected_findings.map((_, idx) => ({
            expected: idx,
            why: "The review had no comments.",
          })),
    };
  }

  const prompt = isControl
    ? buildLabelJudgePrompt(targets, findings)
    : buildBugJudgePrompt(targets, findings);

  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const invoked = await invokeModel({
        cfg: plan.config.judge,
        role: "judge",
        label: `judge-${evalCase.name}-r${rep}`,
        cwd: scratchDir,
        scratchDir,
        prompt,
        meta: { caseName: evalCase.name, attempt },
        signal,
      });
      if (invoked.costUsd !== null) stats.costUsd += invoked.costUsd;
      else {
        stats.isCostKnown = false;
        stats.unreported++;
      }

      const rows = normalizeJudgeResults(invoked.payload, targets.length, wrapped.length);
      if (!rows) {
        throw new BackendError("Judge output did not cover each expected finding/label with valid indices.", {
          next: "retry",
          transcript: invoked.transcript,
        });
      }

      for (const row of rows) {
        for (const fIdx of unique(row.findings)) {
          const item = wrapped[fIdx - 1];
          if (!item) continue;
          if (isControl) {
            // not_worth_raising takes precedence if multiple labels match
            if (item.judgement.label !== "not_worth_raising") {
              item.judgement.label = targets[row.at]?.answer ?? null;
            }
          } else {
            item.judgement.matched_expected.push(row.at);
          }
          item.judgement.reason = `${item.judgement.reason} ${row.reason}`.trim();
        }
      }

      return {
        findings: wrapped,
        missed: isControl
          ? []
          : rows.filter((r) => r.findings.length === 0).map((r) => ({ expected: r.at, why: r.reason })),
      };
    } catch (err) {
      lastErr = err;
      if (err instanceof BackendError && err.transcript) stats.failedTries.push(err.transcript);
      if (!(err instanceof BackendError) || err.next !== "retry" || attempt === 2) {
        throw err instanceof BackendError && err.next === "retry"
          ? new BackendError(`Judge failed: ${err.message}`, { next: "give_up", transcript: err.transcript })
          : err;
      }
      await sleep(err.waitMs, signal);
      if (signal.aborted) throw new BackendError("The run stopped.", { next: "give_up" });
      stats.retries++;
    }
  }
  throw lastErr;
}

async function saveFailedTranscripts(plan, evalCase, rep, transcripts) {
  if (!plan.resultDir || transcripts.length === 0 || evalCase.split === "test") return;
  const dir = path.join(plan.resultDir, FAILED_DIR, `${evalCase.name}-rep${rep}`);
  try {
    await mkdir(dir, { recursive: true });
    await Promise.all(transcripts.map((txt, idx) => writeFile(path.join(dir, `failure-${idx + 1}.log`), txt, "utf8")));
  } catch {
    // Non-fatal
  }
}

export async function runEvaluation(plan, callbacks = {}) {
  // Validate inner agent resolution up-front so misconfig fails immediately
  resolveInnerAgent(plan.config.reviewer);
  resolveInnerAgent(plan.config.judge);

  const stopController = new AbortController();
  const signal = plan.signal ? AbortSignal.any([plan.signal, stopController.signal]) : stopController.signal;

  const state = {
    plan,
    stop: stopController,
    signal,
    stopped: null,
    atCostLimit: false,
    limitUsd: plan.costLimitUsd,
    failedCases: new Map(),
    failedInARow: new Set(),
    failures: new Map(),
    waiting: new Map(plan.cases.map((c) => [c, plan.config.reps])),
    ended: [],
  };

  const tasks = plan.cases.flatMap((evalCase) =>
    Array.from({ length: plan.config.reps }, (_, i) => ({ evalCase, rep: i + 1 })),
  );

  const limit = createLimiter(plan.config.concurrency ?? 4);

  const runTask = async ({ evalCase, rep }) => {
    const spentUsd = sum(state.ended, (e) => e.countedUsd);
    if (spentUsd > state.limitUsd && !state.atCostLimit && !state.signal.aborted) {
      state.stopped = `Cost limit of $${state.limitUsd.toFixed(2)} reached (spent ~$${spentUsd.toFixed(2)}), so no more reviews were started.`;
      state.atCostLimit = true;
    }

    const skip = state.signal.aborted || state.atCostLimit || caseAlreadyUnscorable(state, evalCase);
    state.waiting.set(evalCase, (state.waiting.get(evalCase) ?? 1) - 1);
    if (skip) return;

    const stats = {
      retries: 0,
      costUsd: 0,
      isCostKnown: true,
      unreported: 0,
      failedTries: [],
      judging: false,
    };

    let record;
    let cutOff = false;
    try {
      let result;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          result = await runSingleReviewAndJudge(state, stats, evalCase, rep, attempt);
          break;
        } catch (err) {
          if (err instanceof BackendError && err.transcript) stats.failedTries.push(err.transcript);
          if (!(err instanceof BackendError) || err.next !== "retry" || attempt === 2) throw err;
          await sleep(err.waitMs, state.signal);
          if (state.signal.aborted || caseAlreadyUnscorable(state, evalCase)) {
            throw new BackendError(err.message, { next: "give_up" });
          }
          stats.retries++;
        }
      }

      record = {
        status: "done",
        rep,
        attempts: stats.retries + 1,
        model: result.review.model,
        cost_usd: stats.costUsd,
        cost_known: stats.isCostKnown,
        findings: result.judged.findings,
        missed: result.judged.missed,
        notes: result.review.notes,
      };
      state.failedInARow.clear();
    } catch (err) {
      const stopRun = err instanceof BackendError && err.next === "stop_run";
      const activeSignal = stats.judging ? (plan.judgeSignal ?? plan.signal) : state.signal;
      cutOff = Boolean(activeSignal?.aborted) && !stopRun;
      record = {
        status: "failed",
        rep,
        attempts: stats.retries + 1,
        error: cutOff ? STOP_EARLY_ERR : err.message,
        cost_usd: stats.costUsd,
        cost_known: stats.isCostKnown,
      };
      if (!state.failedCases.has(evalCase.name)) {
        state.failedCases.set(evalCase.name, record.error);
      }
      if (!cutOff) {
        if (!caseAlreadyUnscorable(state, evalCase)) state.failedInARow.add(evalCase.name);
        state.failures.set(evalCase.name, (state.failures.get(evalCase.name) ?? 0) + 1);
      }
      const morePending = [...state.waiting.entries()].some(([c, n]) => n > 0 && !caseAlreadyUnscorable(state, c));
      const hitStreak = state.failedInARow.size >= MAX_CONSECUTIVE_FAILED_CASES && !state.atCostLimit && morePending;
      if ((stopRun || hitStreak) && !state.signal.aborted) {
        state.stopped = stopRun
          ? record.error
          : `Reviews of ${MAX_CONSECUTIVE_FAILED_CASES} cases in a row failed, so the run stopped.${
              evalCase.split === "test" ? "" : ` Last failure: ${record.error}`
            }`;
        state.atCostLimit = false;
        state.stop.abort();
      }
    }

    state.ended.push({
      evalCase,
      record,
      countedUsd: stats.costUsd + stats.unreported * (plan.unknownReviewUsd ?? 0),
    });

    if (callbacks.onProgress) {
      callbacks.onProgress({
        status: cutOff ? "cut_off" : record.status,
        finished: state.ended.length,
        total: tasks.length,
        cases: buildCaseResults(state),
      });
    }
    await saveFailedTranscripts(plan, evalCase, rep, stats.failedTries);
  };

  // Fail-fast first review serially when REVIEW.md is present
  const serialHead = plan.rules.length > 0 ? 1 : 0;
  for (const batch of [tasks.slice(0, serialHead), tasks.slice(serialHead)]) {
    await Promise.all(batch.map((t) => limit(() => runTask(t))));
  }

  const cases = buildCaseResults(state);
  const unscored = cases
    .filter((c) => !isCaseScorable(c, plan.config.reps))
    .map((c) => ({
      case: c.case.name,
      why: state.failedCases.get(c.case.name) ?? "The run stopped before enough reviews finished.",
    }));

  const stopped =
    state.stopped ??
    (plan.signal?.aborted && cases.some((c) => !isCaseComplete(c, plan.config.reps))
      ? "The run was interrupted."
      : null);

  return {
    cases,
    unscored,
    stopped,
    ...(state.atCostLimit ? { atCostLimit: true } : {}),
  };
}
