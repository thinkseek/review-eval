import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { extractPrNumber, findRepoRoot, runGit } from "./git.js";
import {
  CASES_FILE,
  CONFIG_FILE,
  DEFAULT_EVAL_DIR,
  defaultConfigYaml,
  isSubpath,
  NAME_RE,
  parseCasesYaml,
  parseConfigYaml,
  resolveExistingRealpath,
  RESULT_FILE,
  RESULTS_DIR,
  sameRange,
  serializeCasesYaml,
  sha256,
  unique,
} from "./schema.js";

const GITIGNORE_FILE = ".gitignore";
const GITIGNORE_ENTRIES = [`${RESULTS_DIR}/`, "*-evals.zip"];

export async function resolveEvalPaths(cwd, evalDirOpt) {
  const repoDir = await findRepoRoot(cwd);
  if (!repoDir) {
    return { ok: false, errors: [`${cwd} is not in a git repo. Run inside the repo you want to evaluate.`] };
  }
  const realRepo = await resolveExistingRealpath(repoDir);
  const rawEval = evalDirOpt ? path.resolve(cwd, evalDirOpt) : path.join(repoDir, DEFAULT_EVAL_DIR);
  const realEval = await resolveExistingRealpath(rawEval);
  const rel = path.relative(realRepo, realEval);
  const inGit = rel.split(path.sep).some((seg) => /^\.git$/i.test(seg));
  if (!path.isAbsolute(realEval) || !isSubpath(realRepo, realEval, false) || inGit) {
    return {
      ok: false,
      errors: [`--eval-dir must be a subfolder inside ${repoDir} and outside .git`],
    };
  }
  return { ok: true, value: { repoDir, evalDir: path.join(repoDir, rel) } };
}

export async function atomicWriteFile(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, filePath);
}

export async function initEvalFolder({ evalDir }, { backend = "herdr", agent = "auto", command = null } = {}) {
  await mkdir(evalDir, { recursive: true });
  const created = [];
  const addedToGitignore = [];

  const files = [
    [CONFIG_FILE, defaultConfigYaml(backend, agent, command)],
    [CASES_FILE, "cases: []\n"],
    [GITIGNORE_FILE, `${GITIGNORE_ENTRIES.join("\n")}\n`],
  ];

  for (const [name, content] of files) {
    const full = path.join(evalDir, name);
    try {
      await writeFile(full, content, { flag: "wx" });
      created.push(name);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }

  if (!created.includes(GITIGNORE_FILE)) {
    const giPath = path.join(evalDir, GITIGNORE_FILE);
    const existing = await readFile(giPath, "utf8");
    const lines = existing.split("\n").map((l) => l.trim());
    const missing = GITIGNORE_ENTRIES.filter((entry) => !lines.includes(entry));
    if (missing.length > 0) {
      const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
      await writeFile(giPath, `${existing}${prefix}${missing.join("\n")}\n`, "utf8");
      addedToGitignore.push(...missing);
    }
  }

  return { created, addedToGitignore };
}

export async function loadEvalSet({ evalDir }) {
  const cfgPath = path.join(evalDir, CONFIG_FILE);
  const casesPath = path.join(evalDir, CASES_FILE);
  const [cfgRes, casesRes] = await Promise.all([
    readFile(cfgPath, "utf8").then(
      (text) => ({ ok: true, text }),
      (err) => ({ ok: false, missing: err.code === "ENOENT", error: `${CONFIG_FILE}: ${err.message}` }),
    ),
    readFile(casesPath, "utf8").then(
      (text) => ({ ok: true, text }),
      (err) => ({ ok: false, missing: err.code === "ENOENT", error: `${CASES_FILE}: ${err.message}` }),
    ),
  ]);

  if (!cfgRes.ok && !casesRes.ok && cfgRes.missing && casesRes.missing) {
    return { ok: false, code: "no_set", errors: [`No eval set in ${evalDir}. Run "review-eval init" to create one.`] };
  }
  const errors = [];
  let config = null;
  let cases = null;
  if (!cfgRes.ok) errors.push(cfgRes.error);
  else {
    const p = parseConfigYaml(cfgRes.text);
    if (!p.ok) errors.push(...p.errors);
    else config = p.value;
  }
  if (!casesRes.ok) errors.push(casesRes.error);
  else {
    const p = parseCasesYaml(casesRes.text);
    if (!p.ok) errors.push(...p.errors);
    else cases = p.value;
  }
  if (errors.length > 0) return { ok: false, code: "bad_set", errors };
  return {
    ok: true,
    value: {
      config,
      cases,
      configText: cfgRes.text,
      casesText: casesRes.text,
    },
  };
}

export async function saveCasesYaml({ evalDir }, cases) {
  const casesPath = path.join(evalDir, CASES_FILE);
  await atomicWriteFile(casesPath, serializeCasesYaml(cases));
}

export function deterministicSplitIsTest({ base, head }) {
  return Number.parseInt(sha256(base + head).slice(-8), 16) % 3 === 0;
}

export function mergeIncomingCases(existing, incoming, label) {
  const merged = [...existing];
  const errors = [];
  const hasTestSplit = existing.some((c) => c.split === "test");

  for (const item of incoming) {
    const idx = existing.findIndex((c) => sameRange(c, item));
    const current = idx === -1 ? undefined : existing[idx];
    const prefix = `${label}: case "${item.name}":`;
    if (existing.some((c) => c.name === item.name && c !== current)) {
      errors.push(`${prefix} the set already has a case with this name`);
      continue;
    }
    if (!current) {
      merged.push(hasTestSplit && deterministicSplitIsTest(item) ? { ...item, split: "test" } : item);
      continue;
    }
    const newFindings = item.expected_findings.filter(
      (f) => !current.expected_findings.some((e) => e.file === f.file && e.line === f.line && e.summary === f.summary),
    );
    const mergedSource = unique(
      [current, item].flatMap((c) => (c.source ? c.source.trim().split("; ").filter(Boolean) : [])),
    ).join("; ");
    if (newFindings.length === 0 && mergedSource === (current.source?.trim() ?? "")) {
      errors.push(`${prefix} adds no new finding or source to the saved case with this base and head`);
      continue;
    }
    merged[idx] = {
      ...current,
      expected_findings: [...current.expected_findings, ...newFindings],
      ...(mergedSource ? { source: mergedSource } : {}),
    };
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: merged };
}

export async function validateCasesAgainstRepo(repoDir, incoming, existing, label) {
  const batchObjects = incoming.flatMap((c) => [
    `${c.base}^{commit}`,
    `${c.head}^{commit}`,
    ...c.expected_findings.flatMap((f) => [`${c.head}:${f.file}`, `${c.base}:${f.file}`]),
  ]);
  const checkRes = await runGit(repoDir, ["cat-file", "--batch-check"], {
    input: `${batchObjects.join("\n")}\n`,
  });
  const lines = checkRes.stdout.split("\n");
  const missing = new Set(batchObjects.filter((obj, i) => !/^[0-9a-f]+ \w+ \d+$/.test(lines[i] ?? "")));

  const errors = [];
  for (const c of incoming) {
    const prefix = `${label}: case "${c.name}":`;
    const missingRefs = ["base", "head"].filter((k) => missing.has(`${c[k]}^{commit}`));
    if (missingRefs.length > 0) {
      for (const k of missingRefs) errors.push(`${prefix} ${k} is not a commit in this repo`);
      continue;
    }
    const anc = await runGit(repoDir, ["merge-base", "--is-ancestor", c.base, c.head]);
    if (anc.code !== 0) {
      errors.push(`${prefix} base is not an ancestor of head`);
    } else if (!existing.some((e) => sameRange(e, c))) {
      const logRes = await runGit(repoDir, ["log", "--first-parent", "--format=%P%x00%s", `${c.base}..${c.head}`]);
      const rows = logRes.stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\x00"));
      const firstParentOfOldest = (rows.at(-1)?.[0] ?? "").split(" ")[0];
      const prsInRange = unique(rows.flatMap(([, subj = ""]) => extractPrNumber(subj) ?? []));
      const singlePr =
        firstParentOfOldest === c.base &&
        (rows.length === 1 || (rows.every(([p = ""]) => !p.includes(" ")) && prsInRange.length < 2));
      if (!singlePr) {
        errors.push(`${prefix} base..head appears to span more than one PR; use "review-eval find --resolve"`);
      }
    }
    for (const [fi, f] of c.expected_findings.entries()) {
      if (missing.has(`${c.head}:${f.file}`) && missing.has(`${c.base}:${f.file}`)) {
        errors.push(`${prefix} expected finding ${fi + 1}: file "${f.file}" is in neither head nor base`);
      }
    }
  }
  return errors;
}

export async function saveRunResult(evalDir, runObj) {
  const resultsRoot = path.join(evalDir, RESULTS_DIR);
  const runDir = path.join(resultsRoot, runObj.run);
  await mkdir(runDir, { recursive: true });
  const outPath = path.join(runDir, RESULT_FILE);
  await atomicWriteFile(outPath, `${JSON.stringify(runObj, null, 2)}\n`);
  return outPath;
}

export async function loadAllRuns(evalDir) {
  const resultsRoot = path.join(evalDir, RESULTS_DIR);
  const st = await lstat(resultsRoot).catch(() => null);
  if (!st?.isDirectory()) return { runs: [], unreadable: [] };

  const dirs = (await readdir(resultsRoot, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory() && NAME_RE.test(d.name))
    .map((d) => d.name)
    .sort();

  const runs = [];
  const unreadable = [];
  for (const name of dirs) {
    const filePath = path.join(resultsRoot, name, RESULT_FILE);
    try {
      const text = await readFile(filePath, "utf8");
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || parsed.run !== name) {
        unreadable.push({ run: name, error: `${RESULTS_DIR}/${name}/${RESULT_FILE}: mismatched run id` });
        continue;
      }
      runs.push(parsed);
    } catch (err) {
      if (err.code !== "ENOENT") {
        unreadable.push({ run: name, error: `${RESULTS_DIR}/${name}/${RESULT_FILE}: ${err.message}` });
      }
    }
  }
  return { runs, unreadable };
}

export async function exportEvalZip({ repoDir, evalDir }) {
  const repoName = path.basename(await realpath(repoDir));
  const outZip = path.join(evalDir, `${repoName}-evals.zip`);
  await new Promise((resolve, reject) => {
    const child = spawn("zip", ["-q", "-j", outZip, path.join(evalDir, CONFIG_FILE), path.join(evalDir, CASES_FILE)], {
      cwd: evalDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`zip failed (${code}): ${stderr.trim()}`));
    });
  });
  return outZip;
}

export function validateIncomingCasesYaml(text, label) {
  const parsed = parseCasesYaml(text, label);
  if (!parsed.ok) return parsed;
  if (parsed.value.length === 0) return { ok: false, errors: [`${label}: holds no cases`] };
  const extraErrs = [];
  for (const c of parsed.value) {
    if (c.split !== undefined) {
      extraErrs.push(`${label}: case "${c.name}": omit split — test cases are drawn automatically`);
    }
    if (c.labels !== undefined) {
      extraErrs.push(`${label}: case "${c.name}": omit labels — use "review-eval label" after a run`);
    }
  }
  return extraErrs.length > 0 ? { ok: false, errors: extraErrs } : parsed;
}
