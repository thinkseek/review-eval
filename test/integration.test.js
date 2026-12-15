import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findBugCandidates, findControlsFor, traceFixRef } from "../src/finder.js";
import { loadMainlineIndex, resolveRef, runGit } from "../src/git.js";
import { prepareTimeCapsule, readWorkingTreeRules } from "../src/sandbox.js";

const CLI_BIN = path.resolve(import.meta.dirname, "../bin/review-eval.js");

function gitSync(cwd, args, envExtra = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...envExtra,
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function runCli(cwd, args, input) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    input,
  });
}

async function buildFixtureRepo() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "review-eval-fixture-"));
  gitSync(dir, ["init", "-b", "main"]);
  await mkdir(path.join(dir, "src"), { recursive: true });

  const daysAgo = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
  const commit = (msg, dayOffset) => {
    const dt = daysAgo(dayOffset);
    gitSync(dir, ["add", "-A"]);
    gitSync(dir, ["commit", "-m", msg], { GIT_AUTHOR_DATE: dt, GIT_COMMITTER_DATE: dt });
    return gitSync(dir, ["rev-parse", "HEAD"]);
  };

  // Base commit (90 days ago)
  await writeFile(path.join(dir, "src/refund.js"), "export function charge(id, amount) {\n  return { id, amount };\n}\n");
  await writeFile(path.join(dir, "src/format.js"), "export function fmt(n) {\n  return `$${n}`;\n}\n");
  const baseSha = commit("Initial commit (#1)", 90);

  // Healthy control PR #10 (60 days ago, untouched afterwards)
  await writeFile(
    path.join(dir, "src/format.js"),
    "export function fmt(n) {\n  if (!Number.isFinite(n)) return '$0';\n  return `$${n.toFixed(2)}`;\n}\n",
  );
  const ctrlSha = commit("Format currency safely (#10)", 60);

  // Commit an eval folder before bug PR to verify time-capsule strips historical eval leakage!
  await mkdir(path.join(dir, ".review-eval"), { recursive: true });
  await writeFile(path.join(dir, ".review-eval/cases.yaml"), "cases: [] # SECRET_LEAK_MARKER\n");
  commit("Add eval dir (#11)", 55);

  // Bug-introducing PR #12 (50 days ago)
  const bugBaseSha = gitSync(dir, ["rev-parse", "HEAD"]);
  await writeFile(
    path.join(dir, "src/refund.js"),
    "export function charge(id, amount) {\n  const key = Math.random().toString();\n  return { id, key, amount };\n}\n",
  );
  const bugHeadSha = commit("Add retry key to charge (#12)", 50);

  // Bug-fix PR #15 (10 days ago) modifying the buggy line
  await writeFile(
    path.join(dir, "src/refund.js"),
    "export function charge(id, amount) {\n  const key = `refund-${id}`;\n  return { id, key, amount };\n}\n",
  );
  const fixSha = commit("Fix duplicate refund caused by random idempotency key (#15)", 10);

  return { dir, baseSha, ctrlSha, bugBaseSha, bugHeadSha, fixSha };
}

test("finder mines fix commits, traces back via git blame to introducing PR, and matches healthy control PR", async () => {
  const fx = await buildFixtureRepo();
  try {
    const idx = await loadMainlineIndex(fx.dir, "HEAD");

    const found = await findBugCandidates(idx, { cases: [], now: new Date(), limit: 10 });
    assert.ok(found.candidates.length >= 1, "should find fix PR #15");
    const hit = found.candidates.find((c) => c.fix.pr === 15);
    assert.ok(hit, "candidate list should contain PR #15");
    assert.equal(hit.suspects[0].change.pr, 12, "blame should trace fix #15 back to introducing PR #12");
    assert.equal(hit.suspects[0].evidence, "changed_lines");

    const traced = await traceFixRef(idx, "#15", []);
    assert.equal(traced.ok, true);
    assert.equal(traced.value.suspects[0].change.head, fx.bugHeadSha);

    const resolved = await resolveRef(idx, "#12");
    assert.equal(resolved.ok, true);
    assert.equal(resolved.value.base, fx.bugBaseSha);
    assert.equal(resolved.value.head, fx.bugHeadSha);

    const ctrls = await findControlsFor(idx, { like: resolved.value, cases: [], limit: 5 });
    assert.ok(ctrls.controls.length >= 1, "should find healthy control PR #10");
    assert.equal(ctrls.controls[0].change.pr, 10);
    assert.equal(ctrls.controls[0].lines_changed_since, 0);
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
  }
});

test("prepareTimeCapsule physically strips future fix commits, strips eval dir, and injects working-tree REVIEW.md on origin/main", async () => {
  const fx = await buildFixtureRepo();
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "review-eval-sandbox-test-"));
  try {
    // Write uncommitted root REVIEW.md + @extra.md include in working tree
    await writeFile(path.join(fx.dir, "REVIEW.md"), "Always check idempotency keys.\n@extra-rules.md\n");
    await writeFile(path.join(fx.dir, "extra-rules.md"), "Never use Math.random for keys.\n");

    const rules = await readWorkingTreeRules(fx.dir);
    assert.equal(rules.length, 2);

    const capsule = await prepareTimeCapsule({
      repoDir: fx.dir,
      evalDir: path.join(fx.dir, ".review-eval"),
      base: fx.bugBaseSha,
      head: fx.bugHeadSha,
      rules,
      tmpRoot,
    });

    try {
      // 1. Future fix commit #15 MUST NOT exist in the capsule's .git
      const futureCheck = await runGit(capsule.dir, ["cat-file", "-t", fx.fixSha]);
      assert.notEqual(futureCheck.code, 0, "future fix commit must be physically absent from sandbox");

      // 2. .review-eval MUST be stripped from both working tree AND git history
      assert.equal(existsSync(path.join(capsule.dir, ".review-eval")), false);
      const leakHist = await runGit(capsule.dir, ["log", "--all", "--", ".review-eval"]);
      assert.equal(leakHist.stdout.trim(), "", "eval dir must not appear anywhere in sandbox history");

      // 3. Working-tree REVIEW.md + @extra-rules.md MUST be readable from origin/main (rulesCommit)
      const shownRoot = await runGit(capsule.dir, ["show", `${capsule.rulesCommit}:REVIEW.md`]);
      assert.equal(shownRoot.code, 0);
      assert.match(shownRoot.stdout, /Always check idempotency keys/);
      const shownExtra = await runGit(capsule.dir, ["show", `${capsule.rulesCommit}:extra-rules.md`]);
      assert.equal(shownExtra.code, 0);
      assert.match(shownExtra.stdout, /Never use Math\.random/);

      // 4. origin/HEAD points to refs/remotes/origin/main
      const sym = await runGit(capsule.dir, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
      assert.equal(sym.stdout.trim(), "refs/remotes/origin/main");

      // 5. Diff base..head still contains the bug change cleanly
      const diff = await runGit(capsule.dir, ["diff", `${capsule.base}..${capsule.head}`]);
      assert.match(diff.stdout, /Math\.random/);
    } finally {
      await capsule.dispose();
    }
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("end-to-end CLI flow (init -> run -> show -> label -> compare -> export) and real herdr pane execution", async () => {
  const fx = await buildFixtureRepo();
  const mockDir = await mkdtemp(path.join(os.tmpdir(), "review-eval-mock-"));
  try {
    // Clean up the dummy .review-eval committed in fixture so init starts cleanly in working tree
    await rm(path.join(fx.dir, ".review-eval"), { recursive: true, force: true });

    // Create a deterministic mock command that behaves as both reviewer & judge:
    // - Reviewer reads REVIEW.md from git show $REVIEW_EVAL_RULES_COMMIT:REVIEW.md; catches bug if REVIEW.md mentions "idempotency"!
    // - Healthy PR always emits 1 extra important comment.
    // - Judge matches bug finding when reviewer mentions "idempotency".
    const mockScript = path.join(mockDir, "mock-agent.mjs");
    await writeFile(
      mockScript,
      `#!/usr/bin/env node
import { execSync } from "node:child_process";
import fs from "node:fs";

const role = process.env.REVIEW_EVAL_ROLE;
const prompt = fs.readFileSync(0, "utf8");

if (role === "reviewer") {
  let hasRule = false;
  if (process.env.REVIEW_EVAL_RULES_COMMIT) {
    try {
      const txt = execSync("git show " + process.env.REVIEW_EVAL_RULES_COMMIT + ":REVIEW.md", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      hasRule = txt.includes("idempotency");
    } catch {}
  }
  const diff = execSync("git diff " + process.env.REVIEW_EVAL_BASE + ".." + process.env.REVIEW_EVAL_HEAD, { encoding: "utf8" });
  const findings = [];
  if (diff.includes("Math.random") && hasRule) {
    findings.push({
      file: "src/refund.js",
      line: 2,
      severity: "important",
      summary: "Retry uses Math.random() as idempotency key, causing duplicate refunds.",
      failure_scenario: "Timeout on first call causes second retry to generate new key and double charge."
    });
  }
  if (diff.includes("toFixed")) {
    findings.push({
      file: "src/format.js",
      line: 3,
      severity: "important",
      summary: "Formatting negative amounts prints $-5.00 instead of -$5.00.",
      failure_scenario: "fmt(-5) returns '$-5.00'."
    });
  }
  process.stdout.write(JSON.stringify({ findings }));
} else {
  const isLabel = prompt.includes("<earlier_comments>");
  const findingsMatch = /<findings>\\n([\\s\\S]*?)\\n<\\/findings>/.exec(prompt);
  const findingsLines = (findingsMatch?.[1] ?? "").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
  if (isLabel) {
    const labelMatch = /<earlier_comments>\\n([\\s\\S]*?)\\n<\\/earlier_comments>/.exec(prompt);
    const labels = (labelMatch?.[1] ?? "").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
    const results = labels.map((lb) => ({
      number: lb.number,
      reason: "Same negative currency point.",
      findings: findingsLines.filter((f) => f.file === lb.file).map((f) => f.number),
    }));
    process.stdout.write(JSON.stringify({ results }));
  } else {
    const bugMatch = /<known_bugs>\\n([\\s\\S]*?)\\n<\\/known_bugs>/.exec(prompt);
    const bugs = (bugMatch?.[1] ?? "").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
    const results = bugs.map((b) => {
      const hits = findingsLines.filter((f) => f.summary.includes("idempotency")).map((f) => f.number);
      return {
        number: b.number,
        reason: hits.length > 0 ? "Matches random idempotency key cause." : "No finding mentioned idempotency key.",
        findings: hits,
      };
    });
    process.stdout.write(JSON.stringify({ results }));
  }
}
`,
    );
    await chmod(mockScript, 0o755);

    // 1. init with cases via stdin
    const casesYaml = `cases:
  - name: pr-12
    base: ${fx.bugBaseSha}
    head: ${fx.bugHeadSha}
    expected_findings:
      - file: src/refund.js
        line: 2
        severity: important
        summary: Random idempotency key causes double refund on retry.
        failure_scenario: Retry generates a new key and posts twice.
    source: fixed in PR 15
  - name: pr-10
    base: ${fx.baseSha}
    head: ${fx.ctrlSha}
    expected_findings: []
    source: control for pr-12
`;
    const initRes = runCli(fx.dir, ["init", "--add-cases", "-", "--backend", "cmd", "--command", `${process.execPath} ${mockScript}`], casesYaml);
    assert.equal(initRes.status, 0, initRes.stderr);
    assert.match(initRes.stdout, /Saved 2 cases/);

    const cfgPath = path.join(fx.dir, ".review-eval/config.yaml");
    const cfgText = await readFile(cfgPath, "utf8");

    // 2. Run two unchanged baseline runs (0/1 caught, 1.0 noise)
    const r1 = runCli(fx.dir, ["run"]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /0 of 1 finding caught/);

    // Sleep 1.1s so timestamp run ID differs
    await new Promise((r) => setTimeout(r, 1100));
    const r2 = runCli(fx.dir, ["run"]);
    assert.equal(r2.status, 0, r2.stderr);

    // 3. Label the extra comment on healthy PR pr-10 as "real"
    const extras = runCli(fx.dir, ["show", "--extras"]);
    assert.equal(extras.status, 0, extras.stderr);
    const idMatch = /^\s+([0-9a-f]{8})\s+src\/format\.js/m.exec(extras.stdout);
    assert.ok(idMatch, `expected extra comment id in:\n${extras.stdout}`);
    const lbl = runCli(fx.dir, ["label", "real", idMatch[1]]);
    assert.equal(lbl.status, 0, lbl.stderr);
    assert.match(lbl.stdout, /Saved 1 label \(real\) on pr-10/);

    // 4. Add REVIEW.md in working tree -> run 3rd eval (now 1/1 caught + label reused!)
    await writeFile(path.join(fx.dir, "REVIEW.md"), "Flag any non-deterministic idempotency keys.\n");
    await new Promise((r) => setTimeout(r, 1100));
    const r3 = runCli(fx.dir, ["run"]);
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stdout, /1 of 1 finding caught/);
    assert.match(r3.stdout, /3 marked real and not counted/);
    assert.match(r3.stdout, /0 of 1 finding before, 1 of 1 now/);

    // 5. Verify show --history & export
    const hist = runCli(fx.dir, ["show", "--history"]);
    assert.equal(hist.status, 0, hist.stderr);
    assert.match(hist.stdout, /REVIEW\.md/);
    const exp = runCli(fx.dir, ["export"]);
    assert.equal(exp.status, 0, exp.stderr);
    assert.match(exp.stdout, /-evals\.zip/);

    // 6. Test REAL Herdr pane execution if herdr is installed!
    const hasHerdr = spawnSync("which", ["herdr"]).status === 0;
    if (hasHerdr) {
      const herdrCfg = cfgText
        .replace(/backend: cmd/g, "backend: herdr")
        .replace(/agent: auto/g, "agent: cmd")
        .replace(/herdr_session: review-eval/g, "herdr_session: review-eval-autotest");
      await writeFile(cfgPath, herdrCfg, "utf8");
      await new Promise((r) => setTimeout(r, 1100));
      const rHerdr = runCli(fx.dir, ["run", "--reps", "1"]);
      assert.equal(rHerdr.status, 0, `herdr run failed:\nSTDOUT:\n${rHerdr.stdout}\nSTDERR:\n${rHerdr.stderr}`);
      assert.match(rHerdr.stdout, /Herdr:\s+session "review-eval-autotest"/);
      assert.match(rHerdr.stdout, /1 of 1 finding caught/);
    }
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
    await rm(mockDir, { recursive: true, force: true });
  }
});
