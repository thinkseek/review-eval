import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cleanupOwnedHerdrSessions, detectLocalEnvironment, listAutoFallbackAgents, resolveInnerAgent } from "./backends.js";
import { findBugCandidates, findControlsFor, traceFixRef } from "./finder.js";
import { commitsCoveredByCases, detectDefaultBranch, GitError, loadMainlineIndex, resolveRef } from "./git.js";
import { runEvaluation } from "./runner.js";
import { readWorkingTreeRules, warnSubdirReviewMds } from "./sandbox.js";
import {
  CASES_FILE,
  count,
  isControlCase,
  plural,
  sameRange,
  truncate,
  unique,
  VALID_AGENTS,
  VALID_BACKENDS,
  VALID_LABELS,
} from "./schema.js";
import {
  buildRunRecord,
  commentShortId,
  compareRuns,
  DEFAULT_LARGE_SAMPLE,
  DEFAULT_SMALL_SAMPLE,
  diffRunSettings,
  extractUnlabelledExtras,
  findComparablePriorRun,
  formatCaseDetails,
  formatComparison,
  formatExtrasList,
  formatHistoryTable,
  formatRunSummary,
  formatRunTimestamp,
  isCaseComplete,
  isCaseScorable,
  isTestCase,
  lastWholeRun,
  latestDisplayRun,
  maybeDrawHoldoutSplit,
  scoreRun,
  selectDeterministicSample,
} from "./scoring.js";
import {
  exportEvalZip,
  initEvalFolder,
  loadAllRuns,
  loadEvalSet,
  mergeIncomingCases,
  resolveEvalPaths,
  saveCasesYaml,
  saveRunResult,
  validateCasesAgainstRepo,
  validateIncomingCasesYaml,
} from "./store.js";

const HELP_TEXT = `review-eval — model-agnostic code review eval builder & runner (powered by herdr + local subscriptions/API keys)

Usage:
  review-eval doctor
  review-eval find [--trace <ref...>] [--resolve <ref...>] [--controls-for <ref>] [--limit <n>] [--days <n>] [--path <dir...>] [--eval-dir <dir>]
  review-eval init [--add-cases <file|->] [--backend <herdr|codex|hermes|agy|gemini|claude|openai|cmd>] [--agent <auto|...>] [--eval-dir <dir>]
  review-eval run  [--sample <n>] [--max-cost <usd>] [--continue] [--backend <name>] [--agent <name>] [--model <name>] [--reps <n>] [--concurrency <n>] [--keep-panes] [--eval-dir <dir>]
  review-eval show [case | run1 run2] [--compare] [--history] [--extras] [--limit <n>] [--run <id>] [--json] [--eval-dir <dir>]
  review-eval label <real|not_worth_raising> <id...> [--eval-dir <dir>]
  review-eval export [--eval-dir <dir>]
`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const positional = [];
  const multiValueFlags = new Set(["trace", "resolve", "path"]);
  const valueFlags = new Set([
    "eval-dir",
    "add-cases",
    "controls-for",
    "limit",
    "days",
    "sample",
    "max-cost",
    "run",
    "backend",
    "agent",
    "command",
    "model",
    "reps",
    "concurrency",
  ]);
  const boolFlags = new Set(["compare", "history", "extras", "json", "continue", "keep-panes", "help"]);

  let i = 0;
  while (i < rest.length) {
    const tok = rest[i];
    if (tok === "-h" || tok === "--help") {
      opts.help = true;
      i++;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const key = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      if (boolFlags.has(key)) {
        opts[key] = true;
        i++;
        continue;
      }
      if (multiValueFlags.has(key)) {
        const vals = opts[key] ?? [];
        if (eq !== -1) {
          vals.push(tok.slice(eq + 1));
          i++;
        } else {
          i++;
          while (i < rest.length && !rest[i].startsWith("--")) {
            vals.push(rest[i]);
            i++;
          }
        }
        opts[key] = vals;
        continue;
      }
      if (valueFlags.has(key)) {
        if (eq !== -1) {
          opts[key] = tok.slice(eq + 1);
          i++;
        } else {
          if (i + 1 >= rest.length) throw new Error(`Option --${key} requires a value.`);
          opts[key] = rest[i + 1];
          i += 2;
        }
        continue;
      }
      throw new Error(`Unknown option: --${key}`);
    }
    positional.push(tok);
    i++;
  }
  return { command, opts, positional };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  return code;
}

async function cmdDoctor() {
  const env = detectLocalEnvironment();
  const lines = [
    `Herdr runtime: ${env.herdr.available ? `available (${env.herdr.binary})` : "not found (direct CLI/API fallback available)"}`,
    `Auto-selected agent: ${env.preferredAgent ?? "none detected"}`,
    "",
    "Detected local subscriptions & API keys:",
    ...env.candidates.map(
      (c) => `  ${c.available ? "[READY]  " : "[missing]"} ${c.name.padEnd(8)} ${c.source}${c.binary && c.available ? ` (${c.binary})` : ""}`,
    ),
    "",
    'Default config uses backend: herdr + agent: auto (isolated "--session review-eval").',
    'Override anytime via config.yaml or flags: --backend herdr --agent codex|hermes|agy|gemini|openai',
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function cmdFind(paths, opts) {
  const modeCount = count([opts.resolve, opts.trace, opts["controls-for"]], (v) => v !== undefined);
  if (modeCount > 1) return fail("Specify only one of --resolve, --trace, or --controls-for.");
  if (opts.limit !== undefined && !/^[1-9]\d*$/.test(opts.limit)) return fail("--limit must be a positive integer.");
  if (opts.days !== undefined && !/^[1-9]\d*$/.test(opts.days)) return fail("--days must be a positive integer.");

  const loaded = await loadEvalSet(paths);
  if (!loaded.ok && loaded.code !== "no_set") return fail(loaded.errors.join("\n"));
  const cases = loaded.ok ? loaded.value.cases : [];

  try {
    const def = await detectDefaultBranch(paths.repoDir);
    const index = await loadMainlineIndex(paths.repoDir, def.ref, def.label);
    const baseWarnings = index.partial ? [index.partial] : [];

    if (opts.resolve !== undefined) {
      if (opts.resolve.length === 0) return fail("--resolve requires at least one PR number, commit, or FIRST..LAST.");
      const covered = await commitsCoveredByCases(index, cases);
      const changes = [];
      for (const ref of opts.resolve) {
        const res = await resolveRef(index, ref);
        changes.push(
          res.ok
            ? { ref, ok: true, value: res.value, in_set: res.value.commits.some((c) => covered.has(c)) }
            : { ref, ok: false, error: res.error },
        );
      }
      process.stdout.write(`${JSON.stringify({ branch: index.branch, warnings: baseWarnings, changes }, null, 2)}\n`);
      return changes.every((c) => c.ok) ? 0 : 2;
    }

    if (opts.trace !== undefined) {
      if (opts.trace.length === 0) return fail("--trace requires at least one PR number or commit.");
      const traces = [];
      for (const ref of opts.trace) {
        traces.push({ ref, ...(await traceFixRef(index, ref, cases)) });
      }
      process.stdout.write(`${JSON.stringify({ branch: index.branch, warnings: baseWarnings, traces }, null, 2)}\n`);
      return traces.every((t) => t.ok) ? 0 : 2;
    }

    if (opts["controls-for"] !== undefined) {
      const target = await resolveRef(index, opts["controls-for"]);
      if (!target.ok) return fail(target.error);
      const { controls, warnings } = await findControlsFor(index, {
        like: target.value,
        cases,
        limit: Number(opts.limit ?? 5),
        paths: opts.path ?? [],
      });
      process.stdout.write(
        `${JSON.stringify({ branch: index.branch, warnings: [...baseWarnings, ...warnings], like: target.value, controls }, null, 2)}\n`,
      );
      return 0;
    }

    const { candidates, warnings } = await findBugCandidates(index, {
      cases,
      now: new Date(),
      limit: Number(opts.limit ?? 10),
      days: opts.days ? Number(opts.days) : undefined,
      paths: opts.path ?? [],
    });
    process.stdout.write(
      `${JSON.stringify({ branch: index.branch, warnings: [...baseWarnings, ...warnings], candidates }, null, 2)}\n`,
    );
    return 0;
  } catch (err) {
    if (err instanceof GitError) return fail(err.message);
    throw err;
  }
}

async function cmdInit(paths, opts) {
  if (opts.backend && !VALID_BACKENDS.includes(opts.backend)) {
    return fail(`--backend must be one of ${VALID_BACKENDS.join(", ")}`);
  }
  if (opts.agent && !VALID_AGENTS.includes(opts.agent)) {
    return fail(`--agent must be one of ${VALID_AGENTS.join(", ")}`);
  }

  let incoming = [];
  const srcLabel = opts["add-cases"] === "-" ? "stdin" : opts["add-cases"];
  if (opts["add-cases"] !== undefined) {
    let raw;
    try {
      raw = opts["add-cases"] === "-" ? await readStdin() : await readFile(path.resolve(process.cwd(), opts["add-cases"]), "utf8");
    } catch (err) {
      return fail(`${srcLabel} could not be read (${err.message}). No case was saved.`);
    }
    const parsed = validateIncomingCasesYaml(raw, srcLabel);
    if (!parsed.ok) return fail([...parsed.errors, "No case was saved."].join("\n"));
    incoming = parsed.value;
    const existing = await loadEvalSet(paths);
    const repoErrors = await validateCasesAgainstRepo(
      paths.repoDir,
      incoming,
      existing.ok ? existing.value.cases : [],
      srcLabel,
    );
    if (repoErrors.length > 0) return fail([...repoErrors, "No case was saved."].join("\n"));
  }

  const created = await initEvalFolder(paths, {
    backend: opts.backend ?? "herdr",
    agent: opts.agent ?? "auto",
    command: opts.command ?? null,
  });
  const loaded = await loadEvalSet(paths);
  if (!loaded.ok) return fail(loaded.errors.join("\n"));

  let finalCases = loaded.value.cases;
  if (incoming.length > 0) {
    const merged = mergeIncomingCases(loaded.value.cases, incoming, srcLabel);
    if (!merged.ok) return fail([...merged.errors, "No case was saved."].join("\n"));
    finalCases = merged.value;
    await saveCasesYaml(paths, finalCases);
  }

  const bugs = count(finalCases, (c) => !isControlCase(c));
  const controls = count(finalCases, isControlCase);
  const tests = count(finalCases, (c) => c.split === "test");
  const out = [];
  if (incoming.length > 0) {
    const addedCases = finalCases.length - loaded.value.cases.length;
    const updatedCases = incoming.length - addedCases;
    if (updatedCases > 0) out.push(`Updated ${updatedCases} saved ${plural(updatedCases, "case")}.`);
    out.push(
      `${addedCases > 0 ? `Saved ${addedCases} ${plural(addedCases, "case")}. ` : ""}The set now has ${bugs} bug ${plural(bugs, "PR")} and ${controls} healthy ${plural(controls, "PR")}${tests > 0 ? `, ${tests} of them test cases` : ""}.`,
    );
    const reviewsPerRun = finalCases.length * loaded.value.config.reps;
    out.push(`One run takes ${reviewsPerRun} ${plural(reviewsPerRun, "review")} (${finalCases.length} PRs × ${loaded.value.config.reps} runs).`);
  } else {
    if (created.created.length > 0) out.push(`Created ${created.created.join(", ")} in ${paths.evalDir}.`);
    if (created.addedToGitignore.length > 0) out.push(`Added ${created.addedToGitignore.join(", ")} to .gitignore.`);
    if (out.length === 0) out.push(`Nothing to do: ${paths.evalDir} is already initialized.`);
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

async function cmdRun(paths, opts) {
  if (opts.sample !== undefined && !/^(?:[2-9]|[1-9]\d+)$/.test(opts.sample)) {
    return fail("--sample must be a whole number of 2 or more.");
  }
  if (opts.reps !== undefined && !/^[1-9]\d*$/.test(opts.reps)) {
    return fail("--reps must be a positive integer.");
  }
  if (opts.concurrency !== undefined && !/^[1-9]\d*$/.test(opts.concurrency)) {
    return fail("--concurrency must be a positive integer.");
  }
  if (opts.backend && !VALID_BACKENDS.includes(opts.backend)) {
    return fail(`--backend must be one of ${VALID_BACKENDS.join(", ")}`);
  }
  if (opts.agent && !VALID_AGENTS.includes(opts.agent)) {
    return fail(`--agent must be one of ${VALID_AGENTS.join(", ")}`);
  }

  const loaded = await loadEvalSet(paths);
  if (!loaded.ok) return fail(loaded.errors.join("\n"));
  if (loaded.value.cases.length === 0) {
    return fail('The eval set has no cases yet. Add cases with "review-eval init --add-cases -".');
  }

  // Apply CLI overrides cleanly
  const config = structuredClone(loaded.value.config);
  if (opts.reps) config.reps = Number(opts.reps);
  if (opts.concurrency) config.concurrency = Number(opts.concurrency);
  if (opts.backend) {
    config.reviewer.backend = opts.backend;
    config.judge.backend = opts.backend;
  }
  if (opts.agent) {
    config.reviewer.agent = opts.agent;
    config.judge.agent = opts.agent;
  }
  if (opts.model) {
    config.reviewer.model = opts.model;
    config.judge.model = opts.model;
  }
  if (opts["keep-panes"]) {
    config.reviewer.keep_panes = true;
    config.judge.keep_panes = true;
  }
  const costLimitUsd = opts["max-cost"] !== undefined ? Number(opts["max-cost"]) : config.max_cost_usd;
  if (!Number.isFinite(costLimitUsd) || costLimitUsd <= 0) {
    return fail("--max-cost must be a positive dollar amount.");
  }

  let resolvedReviewerAgent = resolveInnerAgent(config.reviewer);
  let resolvedJudgeAgent = resolveInnerAgent(config.judge);
  const judgeFollowsAuto = config.judge.backend === "herdr" && config.judge.agent === "auto";
  const autoFallbackCandidates =
    config.reviewer.backend === "herdr" && config.reviewer.agent === "auto"
      ? listAutoFallbackAgents()
      : [resolvedReviewerAgent];

  let rules;
  try {
    rules = await readWorkingTreeRules(paths.repoDir);
  } catch (err) {
    return fail(err.message);
  }

  let customPrompt = null;
  if (config.review.prompt_file) {
    customPrompt = await readFile(path.resolve(paths.repoDir, config.review.prompt_file), "utf8");
  }

  const { runs: priorRuns } = await loadAllRuns(paths.evalDir);
  const seenHeads = new Set(priorRuns.flatMap((r) => r.cases.filter((c) => c.reviews.length > 0).map((c) => c.case.head)));
  const casesWithSplit = maybeDrawHoldoutSplit(loaded.value.cases, Math.random, seenHeads);
  const splitJustDrawn = casesWithSplit !== loaded.value.cases;

  const selectedCases = opts.sample
    ? selectDeterministicSample(casesWithSplit, Number(opts.sample))
    : casesWithSplit;

  const now = new Date();
  const runId = formatRunTimestamp(now);
  const meta = {
    run: runId,
    reviewer: {
      backend: config.reviewer.backend,
      agent: resolvedReviewerAgent,
      model: config.reviewer.model ?? `${resolvedReviewerAgent}-default`,
    },
    judge: {
      backend: config.judge.backend,
      agent: resolvedJudgeAgent,
      model: config.judge.model ?? `${resolvedJudgeAgent}-default`,
      effort: config.judge.effort ?? "medium",
    },
    config,
    rules,
    setCases: casesWithSplit.length,
  };

  const skeleton = buildRunRecord({
    ...meta,
    partial: false,
    stopped: null,
    cases: selectedCases.map((c) => ({ case: c, reviews: [] })),
  });

  const priorToContinue = opts.continue ? priorRuns.at(-1) : undefined;
  if (opts.continue) {
    if (!priorToContinue?.partial || priorToContinue.stopped === null) {
      return fail("No stopped partial run to continue. Run without --continue.");
    }
    const diffs = diffRunSettings(priorToContinue, skeleton);
    if (diffs.length > 0) {
      return fail(`Run ${priorToContinue.run} differs in: ${diffs.join(", ")}. Revert those or run without --continue.`);
    }
  }

  const completedFromPrior = (priorToContinue?.cases ?? []).filter((c) => isCaseComplete(c, config.reps));
  const pendingCases = selectedCases.filter((c) => !completedFromPrior.some((p) => sameRange(p.case, c)));
  const mergeCases = (newCaseRuns) =>
    selectedCases.map((c) => {
      const done = completedFromPrior.find((p) => sameRange(p.case, c));
      if (done) return { ...done, case: c };
      return newCaseRuns.find((n) => sameRange(n.case, c)) ?? { case: c, reviews: [] };
    });

  if (splitJustDrawn) {
    await saveCasesYaml(paths, casesWithSplit);
    const testCount = count(casesWithSplit, (c) => c.split === "test");
    process.stdout.write(
      `Marked ${testCount} of ${casesWithSplit.length} cases as held-out test cases (1/3 split). Commit ${CASES_FILE} to keep the draw.\n`,
    );
  }

  const totalReviews = pendingCases.length * config.reps;
  const subdirWarnings = await warnSubdirReviewMds(paths.repoDir);
  const intro = [
    ...(priorToContinue ? [`Continuing run ${priorToContinue.run} (${completedFromPrior.length} of ${selectedCases.length} cases already done).`] : []),
    `${totalReviews} ${plural(totalReviews, "review")} (${pendingCases.length} PRs × ${config.reps} runs, concurrency ${config.concurrency})`,
    `Reviewer: ${meta.reviewer.backend}/${meta.reviewer.agent} (${meta.reviewer.model}), level ${config.review.level}`,
    `Judge:    ${meta.judge.backend}/${meta.judge.agent} (${meta.judge.model}), effort ${meta.judge.effort}`,
    ...(config.reviewer.backend === "herdr"
      ? [`Herdr:    session "${config.reviewer.herdr_session}" (watch live: herdr session attach ${config.reviewer.herdr_session})`]
      : []),
    rules.length === 0
      ? "REVIEW.md: none in repo root (running without custom rules)"
      : `REVIEW.md: ${rules[0].path} (${rules[0].text.trimEnd().split("\n").length} lines${rules.length > 1 ? ` + ${rules.length - 1} @includes` : ""})`,
    ...subdirWarnings,
    "",
  ];
  process.stdout.write(intro.join("\n"));

  const runController = new AbortController();
  const judgeController = new AbortController();
  let interruptedCode = 0;
  const onSig = (code) => {
    if (!runController.signal.aborted) {
      interruptedCode = code;
      runController.abort();
      process.stderr.write(
        "\nStopping new reviews and finishing scoring of completed ones. Press Ctrl+C again to abort immediately.\n",
      );
    } else if (!judgeController.signal.aborted) {
      process.stderr.write("\nAborting immediately.\n");
      judgeController.abort();
    }
  };
  const onSigInt = () => onSig(130);
  const onSigTerm = () => onSig(143);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "review-eval-work-"));
  const resultDir = path.join(paths.evalDir, "results", runId);
  await mkdir(resultDir, { recursive: true });

  let failedCount = 0;
  let saveChain = Promise.resolve();
  try {
    let evalOutcome;
    let triedIdx = 0;
    while (true) {
      evalOutcome = await runEvaluation(
        {
          repoDir: paths.repoDir,
          evalDir: paths.evalDir,
          cases: pendingCases,
          config,
          rules,
          customPrompt,
          tmpRoot,
          resultDir,
          costLimitUsd,
          signal: runController.signal,
          judgeSignal: judgeController.signal,
        },
        {
          onProgress: ({ status, finished, total, cases }) => {
            if (status === "failed") failedCount++;
            const snapshot = buildRunRecord({
              ...meta,
              partial: true,
              stopped: "The run is still under way, or ended before finishing.",
              cases: mergeCases(cases),
            });
            if (cases.some((c) => c.reviews.some((r) => r.status === "done"))) {
              saveChain = saveChain.then(() => saveRunResult(paths.evalDir, snapshot).catch(() => {}));
            }
            if (status !== "cut_off") {
              const elapsedMs = Date.now() - now.getTime();
              const etaMin = finished >= 2 ? Math.round((elapsedMs * (total - finished)) / finished / 60_000) : 0;
              process.stderr.write(
                `Reviews ended: ${finished} of ${total}${failedCount > 0 ? ` (${failedCount} failed)` : ""}${etaMin > 0 ? `. About ${etaMin} min left` : ""}\n`,
              );
            }
          },
        },
      );

      // If agent=auto hit an auth/ban/quota stop BEFORE any review succeeded, fall back cleanly to the next local subscription
      const anyDoneThisAttempt = evalOutcome.cases.some((c) => c.reviews.some((r) => r.status === "done"));
      if (
        !anyDoneThisAttempt &&
        evalOutcome.stopped !== null &&
        !runController.signal.aborted &&
        triedIdx + 1 < autoFallbackCandidates.length
      ) {
        triedIdx++;
        const nextAgent = autoFallbackCandidates[triedIdx];
        process.stderr.write(
          `Subscription "${resolvedReviewerAgent}" unavailable (${evalOutcome.stopped}). Auto-switching entire run to "${nextAgent}"...\n`,
        );
        resolvedReviewerAgent = nextAgent;
        config.reviewer.agent = nextAgent;
        meta.reviewer.agent = nextAgent;
        meta.reviewer.model = config.reviewer.model ?? `${nextAgent}-default`;
        if (judgeFollowsAuto) {
          resolvedJudgeAgent = nextAgent;
          config.judge.agent = nextAgent;
          meta.judge.agent = nextAgent;
          meta.judge.model = config.judge.model ?? `${nextAgent}-default`;
        }
        failedCount = 0;
        continue;
      }
      break;
    }

    await saveChain;
    const finalRecord = buildRunRecord({
      ...meta,
      partial: evalOutcome.stopped !== null || (completedFromPrior.length === 0 && evalOutcome.unscored.length === pendingCases.length),
      stopped: evalOutcome.stopped,
      cases: mergeCases(evalOutcome.cases),
    });

    const anyDone = finalRecord.cases.some((c) => c.reviews.some((r) => r.status === "done"));
    if (evalOutcome.stopped !== null && !anyDone) {
      return fail(`${evalOutcome.stopped}\nNo review finished, so no result file was saved.`, interruptedCode || 2);
    }

    const savedPath = await saveRunResult(paths.evalDir, finalRecord);
    const { runs: allRuns } = await loadAllRuns(paths.evalDir);
    const prior = findComparablePriorRun(allRuns, finalRecord);
    const cmp = prior && !finalRecord.partial ? compareRuns(prior, finalRecord, casesWithSplit, allRuns) : null;

    process.stdout.write(`\n${formatRunSummary(finalRecord, cmp, lastWholeRun(allRuns)?.run === finalRecord.run)}`);
    if (evalOutcome.unscored.length > 0 && evalOutcome.stopped === null) {
      process.stdout.write("Unscored cases:\n");
      for (const u of evalOutcome.unscored) {
        const hidden = casesWithSplit.some((c) => c.name === u.case && c.split === "test");
        process.stdout.write(`  ${u.case}: ${hidden ? "a review of this test case failed" : u.why}\n`);
      }
    }
    if (!cmp && !finalRecord.partial) {
      process.stdout.write("No earlier whole run to compare with.\n");
    }
    process.stdout.write(`Results: ${savedPath}\n`);
    if (evalOutcome.stopped !== null) {
      process.stdout.write('Resume remaining cases with: review-eval run --continue\n');
    }

    if (interruptedCode) return interruptedCode;
    return evalOutcome.stopped !== null || evalOutcome.unscored.length > 0 ? 2 : 0;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    await cleanupOwnedHerdrSessions().catch(() => {});
  }
}

async function cmdShow(paths, opts, positional) {
  const modeCount = count([opts.compare, opts.history, opts.extras], Boolean);
  if (modeCount > 1 || (opts.json && (opts.compare || opts.history || opts.extras || positional.length > 0))) {
    return fail("Ask for one view at a time: a case, --compare, --history, --extras, or --json.");
  }

  const loaded = await loadEvalSet(paths);
  if (!loaded.ok) {
    if (opts.json && !opts.run && loaded.code === "no_set") {
      process.stdout.write(`${JSON.stringify({ set: null }, null, 2)}\n`);
      return 0;
    }
    return fail(loaded.errors.join("\n"));
  }

  const { cases, config } = loaded.value;
  const { runs, unreadable } = await loadAllRuns(paths.evalDir);

  if (opts.history) {
    process.stdout.write(formatHistoryTable(runs));
    if (unreadable.length > 0) {
      process.stdout.write(`\nUnreadable runs:\n${unreadable.map((u) => `  ${u.error}`).join("\n")}\n`);
    }
    return 0;
  }

  if (opts.compare) {
    if (positional.length !== 0 && positional.length !== 2) {
      return fail("--compare takes either 0 run IDs (latest two whole runs) or 2 run IDs.");
    }
    const whole = runs.filter((r) => !r.partial);
    const [before, after] =
      positional.length === 0
        ? whole.length >= 2
          ? [findComparablePriorRun(whole, whole.at(-1)), whole.at(-1)]
          : [undefined, undefined]
        : [runs.find((r) => r.run === positional[0]), runs.find((r) => r.run === positional[1])];
    if (!before || !after || before.run === after.run) {
      return fail(positional.length === 0 ? `Comparison needs at least 2 whole runs (found ${whole.length}).` : "Provide two distinct valid run IDs.");
    }
    process.stdout.write(`Run ${after.run}\n${formatComparison(compareRuns(before, after, cases, runs))}`);
    return 0;
  }

  const targetRun = opts.extras
    ? lastWholeRun(runs)
    : opts.run
      ? runs.find((r) => r.run === opts.run)
      : latestDisplayRun(runs);

  if (opts.run && !targetRun) {
    return fail(`No such run "${opts.run}". Available: ${runs.map((r) => r.run).join(", ") || "none"}.`);
  }

  const caseName = positional[0];
  if (caseName && cases.some((c) => c.name === caseName && c.split === "test")) {
    return fail(`${caseName} is a held-out test case. Its details stay hidden so test totals remain a fair check.`);
  }

  if (opts.extras) {
    if (!targetRun) return fail('No whole run yet. Run "review-eval run" first.');
    const allExtras = extractUnlabelledExtras(targetRun, cases);
    const lim = Number(opts.limit ?? 10);
    const shown = allExtras.slice(0, lim);
    process.stdout.write(`Run ${targetRun.run}. Important unlabelled comments on healthy PRs:\n`);
    if (shown.length === 0) process.stdout.write("None.\n");
    else process.stdout.write(formatExtrasList(shown));
    if (allExtras.length > shown.length) {
      process.stdout.write(`${allExtras.length - shown.length} more places. Label these first or raise --limit.\n`);
    }
    return 0;
  }

  if (caseName) {
    if (!targetRun) return fail('No runs yet. Run "review-eval run" first.');
    const found = targetRun.cases.find((c) => c.case.name === caseName);
    if (!found) return fail(`Run ${targetRun.run} has no case "${caseName}".`);
    if (isTestCase(found.case, cases)) {
      return fail(`${caseName} is a held-out test case. Its details stay hidden.`);
    }
    process.stdout.write(`Run ${targetRun.run}\n${formatCaseDetails(found, targetRun.reps)}`);
    return 0;
  }

  if (opts.json) {
    if (opts.run && targetRun) {
      const redacted = { ...targetRun, cases: targetRun.cases.filter((c) => !isTestCase(c.case, cases)) };
      process.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
      return 0;
    }
    const bugs = count(cases, (c) => !isControlCase(c));
    const controls = count(cases, isControlCase);
    const testCount = count(cases, (c) => c.split === "test");
    const summary = {
      set: {
        bugs,
        controls,
        test_cases: testCount,
        reps: config.reps,
        reviews: cases.length * config.reps,
      },
      cases: cases
        .filter((c) => c.split !== "test")
        .map((c) => ({
          name: c.name,
          kind: isControlCase(c) ? "control" : "bug",
          source: c.source ?? null,
          expected_findings: c.expected_findings.map(({ file, summary: s }) => ({ file, summary: s })),
        })),
      last_run: targetRun
        ? {
            run: targetRun.run,
            partial: targetRun.partial,
            stopped: targetRun.stopped,
            reviewer: targetRun.reviewer,
            level: targetRun.level,
            reps: targetRun.reps,
            cases: targetRun.cases.length,
            set_cases: targetRun.set_cases,
            has_review_md: targetRun.review_md !== null,
            cost_usd: targetRun.cost_usd,
            scores: targetRun.scores,
          }
        : null,
      unreadable_runs: unreadable.map((u) => u.run),
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  const bugs = count(cases, (c) => !isControlCase(c));
  const controls = count(cases, isControlCase);
  const tests = count(cases, (c) => c.split === "test");
  const totalReviews = cases.length * config.reps;
  const headerLines = [
    `The set has ${bugs} bug ${plural(bugs, "PR")} and ${controls} healthy ${plural(controls, "PR")}${tests > 0 ? `, ${tests} of them test cases` : ""}. One run takes ${totalReviews} ${plural(totalReviews, "review")} (${cases.length} PRs × ${config.reps} runs).${
      cases.length > DEFAULT_LARGE_SAMPLE ? ` With --sample ${DEFAULT_LARGE_SAMPLE} it takes ${DEFAULT_LARGE_SAMPLE * config.reps} reviews.` : ""
    }${!lastWholeRun(runs) && cases.length > DEFAULT_SMALL_SAMPLE ? ` To start small, --sample ${DEFAULT_SMALL_SAMPLE} takes ${DEFAULT_SMALL_SAMPLE * config.reps} reviews.` : ""}`,
    `Engine: reviewer=${config.reviewer.backend}/${config.reviewer.agent}, judge=${config.judge.backend}/${config.judge.agent}`,
    ...(await warnSubdirReviewMds(paths.repoDir)),
    "",
  ];
  if (targetRun) {
    const scorableCount = count(targetRun.cases, (c) => isCaseScorable(c, targetRun.reps));
    const prior = findComparablePriorRun(runs, targetRun);
    const cmp = prior && !targetRun.partial ? compareRuns(prior, targetRun, cases, runs) : null;
    headerLines.push(
      `Run ${targetRun.run}${targetRun.partial ? " (partial)" : ""}: ${scorableCount} of ${targetRun.cases.length} cases scored`,
      formatRunSummary(targetRun, cmp, targetRun === lastWholeRun(runs)),
    );
  } else {
    headerLines.push("No runs yet.\n");
  }
  process.stdout.write(headerLines.join("\n"));
  return 0;
}

async function cmdLabel(paths, positional) {
  const [answer, ...ids] = positional;
  if (!VALID_LABELS.includes(answer) || ids.length === 0) {
    return fail(`Usage: review-eval label <${VALID_LABELS.join("|")}> <id...>`);
  }
  const loaded = await loadEvalSet(paths);
  if (!loaded.ok) return fail(loaded.errors.join("\n"));
  const { runs } = await loadAllRuns(paths.evalDir);
  const run = lastWholeRun(runs);
  if (!run) return fail("No completed run available to label.");

  const allFlat = extractUnlabelledExtras(run, loaded.value.cases).flatMap((cl) =>
    cl.comments.map((cm) => ({ ...cl, ...cm })),
  );
  const matched = allFlat.filter((item) => ids.includes(item.id));
  const primary = matched.find((item) => item.id === ids[0]);
  if (!primary || matched.length < unique(ids).length) {
    const missing = ids.find((id) => !matched.some((m) => m.id === id));
    return fail(`No unlabelled extra comment has id "${missing}". Run "review-eval show --extras".`);
  }
  if (matched.some((m) => m.case !== primary.case)) {
    return fail("One label command covers comments from a single case only.");
  }

  const newLabel = {
    answer,
    file: primary.file,
    line: primary.line,
    summary: truncate(primary.summary, 300),
  };
  const updatedCases = loaded.value.cases.map((c) =>
    sameRange(c, primary) ? { ...c, labels: [...(c.labels ?? []), newLabel] } : c,
  );
  await saveCasesYaml(paths, updatedCases);

  const updatedRunCases = run.cases.map((cr) =>
    cr.case.name === primary.case
      ? {
          ...cr,
          reviews: cr.reviews.map((rev) =>
            rev.status === "done"
              ? {
                  ...rev,
                  findings: rev.findings.map((item, idx) =>
                    ids.includes(commentShortId(run.run, primary.case, rev.rep, idx))
                      ? { ...item, judgement: { ...item.judgement, label: answer } }
                      : item,
                  ),
                }
              : rev,
          ),
        }
      : cr,
  );
  await saveRunResult(paths.evalDir, {
    ...run,
    cases: updatedRunCases,
    scores: scoreRun(updatedRunCases, run.reps),
  });
  process.stdout.write(`Saved 1 label (${answer}) on ${primary.case} covering ${matched.length} ${plural(matched.length, "comment")}.\n`);
  return 0;
}

async function cmdExport(paths) {
  const loaded = await loadEvalSet(paths);
  if (!loaded.ok) return fail(loaded.errors.join("\n"));
  const zipPath = await exportEvalZip(paths);
  process.stdout.write(`Wrote ${zipPath}\n`);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    return fail(`${err.message}\n\n${HELP_TEXT}`, 1);
  }

  if (parsed.opts.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (parsed.command === "doctor") {
    return cmdDoctor();
  }

  const resolved = await resolveEvalPaths(process.cwd(), parsed.opts["eval-dir"]);
  if (!resolved.ok) return fail(resolved.errors.join("\n"));

  try {
    switch (parsed.command) {
      case "find":
        return await cmdFind(resolved.value, parsed.opts);
      case "init":
        return await cmdInit(resolved.value, parsed.opts);
      case "run":
        return await cmdRun(resolved.value, parsed.opts);
      case "show":
        return await cmdShow(resolved.value, parsed.opts, parsed.positional);
      case "label":
        return await cmdLabel(resolved.value, parsed.positional);
      case "export":
        return await cmdExport(resolved.value);
      default:
        return fail(`Unknown command "${parsed.command}".\n\n${HELP_TEXT}`, 1);
    }
  } catch (err) {
    return fail(err.message ?? String(err), 2);
  }
}
