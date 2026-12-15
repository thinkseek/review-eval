import crypto from "node:crypto";
import path from "node:path";
import { realpath } from "node:fs/promises";
import YAML from "yaml";

export const FORMAT_VERSION = 1;
export const DEFAULT_EVAL_DIR = ".review-eval";
export const CONFIG_FILE = "config.yaml";
export const CASES_FILE = "cases.yaml";
export const RESULTS_DIR = "results";
export const RESULT_FILE = "aggregate-result.json";
export const FAILED_DIR = "failed";

export const VALID_LEVELS = ["medium", "high", "xhigh", "max"];
export const VALID_SEVERITIES = ["important", "nit", "pre_existing"];
export const VALID_LABELS = ["real", "not_worth_raising"];
export const VALID_BACKENDS = ["herdr", "codex", "hermes", "agy", "gemini", "claude", "openai", "cmd"];
export const VALID_AGENTS = ["auto", "codex", "hermes", "agy", "gemini", "claude", "openai", "cmd"];

export const MAX_REPS = 20;
export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const UNSAFE_PATH_RE = /^[-/]|^[A-Za-z]:|[\\\p{Cc}]|(?:^|\/)\s*\.\.\s*(?:\/|$)/u;

export function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function unique(items) {
  return [...new Set(items)];
}

export function sum(items, fn = (x) => x) {
  let total = 0;
  for (const item of items) total += fn(item);
  return total;
}

export function count(items, pred) {
  let n = 0;
  for (const item of items) if (pred(item)) n++;
  return n;
}

export function plural(n, singular, pluralForm = `${singular}s`) {
  return n === 1 ? singular : pluralForm;
}

export function isControlCase(c) {
  return c.expected_findings.length === 0;
}

export function sameRange(a, b) {
  return a.base === b.base && a.head === b.head;
}

export function caseFingerprint(c) {
  return canonicalJson([
    c.name,
    c.base,
    c.head,
    c.expected_findings.map(({ file, line, severity, summary, failure_scenario }) => ({
      file,
      line,
      severity,
      summary,
      failure_scenario,
    })),
  ]);
}

export function sanitizeText(text) {
  return String(text ?? "").replace(/\r\n/g, "\n");
}

export function truncate(text, max) {
  const s = String(text ?? "");
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function isSubpath(parent, child, allowEqual = false) {
  const rel = path.relative(parent, child);
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function resolveExistingRealpath(target) {
  try {
    return await realpath(target);
  } catch {
    const dir = path.dirname(target);
    if (dir === target) return target;
    return path.join(await resolveExistingRealpath(dir), path.basename(target));
  }
}

export function validateRelativeRepoFile(file) {
  return typeof file === "string" && file.trim() !== "" && !UNSAFE_PATH_RE.test(file);
}

export function parseBackendConfig(raw, role, defaults) {
  const errors = [];
  const obj = raw === undefined ? {} : raw;
  if (!isPlainObject(obj)) {
    return { ok: false, errors: [`${role}: must be a mapping`] };
  }
  const backend = obj.backend ?? defaults.backend;
  if (typeof backend !== "string" || !VALID_BACKENDS.includes(backend)) {
    errors.push(`${role}.backend must be one of ${VALID_BACKENDS.join(", ")}`);
  }
  const agent = obj.agent ?? defaults.agent ?? "auto";
  if (typeof agent !== "string" || !VALID_AGENTS.includes(agent)) {
    errors.push(`${role}.agent must be one of ${VALID_AGENTS.join(", ")}`);
  }
  const herdr_session = obj.herdr_session === undefined ? defaults.herdr_session ?? "review-eval" : String(obj.herdr_session);
  const keep_panes = Boolean(obj.keep_panes ?? false);
  const model = obj.model === undefined || obj.model === null ? defaults.model : String(obj.model);
  const effort = obj.effort ?? defaults.effort;
  if (effort !== null && effort !== undefined && !["low", ...VALID_LEVELS].includes(effort)) {
    errors.push(`${role}.effort must be one of low, ${VALID_LEVELS.join(", ")}`);
  }
  const command = obj.command === undefined ? undefined : String(obj.command);
  if ((backend === "cmd" || (backend === "herdr" && agent === "cmd")) && (!command || command.trim() === "")) {
    errors.push(`${role}.command is required when using "cmd"`);
  }
  const base_url = obj.base_url === undefined ? undefined : String(obj.base_url);
  const api_key_env = obj.api_key_env === undefined ? undefined : String(obj.api_key_env);
  const timeout_sec = obj.timeout_sec === undefined ? defaults.timeout_sec : Number(obj.timeout_sec);
  if (!Number.isFinite(timeout_sec) || timeout_sec <= 0) {
    errors.push(`${role}.timeout_sec must be a positive number`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      backend,
      agent,
      herdr_session,
      keep_panes,
      model,
      effort,
      ...(command ? { command } : {}),
      ...(base_url ? { base_url } : {}),
      ...(api_key_env ? { api_key_env } : {}),
      timeout_sec,
    },
  };
}

export function parseConfigYaml(text) {
  let doc;
  try {
    doc = YAML.parse(text);
  } catch (err) {
    return { ok: false, errors: [`${CONFIG_FILE}: invalid YAML (${err.message})`] };
  }
  if (!isPlainObject(doc)) {
    return { ok: false, errors: [`${CONFIG_FILE}: must hold keys and values, such as "version: ${FORMAT_VERSION}"`] };
  }
  const errors = [];
  if (!Number.isSafeInteger(doc.version) || doc.version <= 0) {
    errors.push(`${CONFIG_FILE}: version must be a whole number, such as ${FORMAT_VERSION}`);
  }
  const reps = doc.reps === undefined ? 3 : doc.reps;
  if (!Number.isSafeInteger(reps) || reps < 1 || reps > MAX_REPS) {
    errors.push(`${CONFIG_FILE}: reps must be a whole number from 1 to ${MAX_REPS}`);
  }
  const concurrency = doc.concurrency === undefined ? 4 : doc.concurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    errors.push(`${CONFIG_FILE}: concurrency must be a whole number from 1 to 16`);
  }
  const reviewRaw = doc.review === undefined ? {} : doc.review;
  if (!isPlainObject(reviewRaw)) {
    errors.push(`${CONFIG_FILE}: review must be a mapping`);
  }
  const level = reviewRaw?.level ?? "high";
  if (!VALID_LEVELS.includes(level)) {
    errors.push(`${CONFIG_FILE}: review.level must be one of ${VALID_LEVELS.join(", ")}`);
  }
  const maxFindings = reviewRaw?.max_findings ?? "default";
  const validMax =
    maxFindings === "default" ||
    maxFindings === "all" ||
    (Number.isSafeInteger(maxFindings) && maxFindings > 0);
  if (!validMax) {
    errors.push(`${CONFIG_FILE}: review.max_findings must be a whole number above 0, all, or default`);
  }
  const promptFile = reviewRaw?.prompt_file === undefined ? null : String(reviewRaw.prompt_file);

  const reviewerParsed = parseBackendConfig(doc.reviewer, "reviewer", {
    backend: "herdr",
    agent: "auto",
    herdr_session: "review-eval",
    model: null,
    effort: level,
    timeout_sec: 900,
  });
  if (!reviewerParsed.ok) errors.push(...reviewerParsed.errors.map((e) => `${CONFIG_FILE}: ${e}`));

  const judgeParsed = parseBackendConfig(doc.judge, "judge", {
    backend: reviewerParsed.ok ? reviewerParsed.value.backend : "herdr",
    agent: reviewerParsed.ok ? reviewerParsed.value.agent : "auto",
    herdr_session: reviewerParsed.ok ? reviewerParsed.value.herdr_session : "review-eval",
    model: reviewerParsed.ok ? reviewerParsed.value.model : null,
    effort: "medium",
    timeout_sec: 300,
  });
  if (!judgeParsed.ok) errors.push(...judgeParsed.errors.map((e) => `${CONFIG_FILE}: ${e}`));

  const maxCost = doc.max_cost_usd === undefined ? 50 : Number(doc.max_cost_usd);
  if (!Number.isFinite(maxCost) || maxCost <= 0) {
    errors.push(`${CONFIG_FILE}: max_cost_usd must be a positive number`);
  }

  if (errors.length > 0) return { ok: false, errors: unique(errors) };
  return {
    ok: true,
    value: {
      version: doc.version,
      reps,
      concurrency,
      max_cost_usd: maxCost,
      review: {
        level,
        max_findings: maxFindings,
        prompt_file: promptFile,
      },
      reviewer: reviewerParsed.value,
      judge: judgeParsed.value,
    },
  };
}

function validateFinding(item, prefix, errors) {
  if (!isPlainObject(item)) {
    errors.push(`${prefix} must be an object with file and summary`);
    return null;
  }
  if (!validateRelativeRepoFile(item.file)) {
    errors.push(`${prefix}.file must be a plain repo-relative path (no "..", leading "/", or drive letter)`);
  }
  const line = item.line === undefined || item.line === null ? null : item.line;
  if (line !== null && (!Number.isSafeInteger(line) || line <= 0)) {
    errors.push(`${prefix}.line must be a positive line number or null`);
  }
  const severity = item.severity === undefined ? "important" : item.severity;
  if (!VALID_SEVERITIES.includes(severity)) {
    errors.push(`${prefix}.severity must be one of ${VALID_SEVERITIES.join(", ")}`);
  }
  const summary = typeof item.summary === "string" ? item.summary.trim() : "";
  if (summary === "") {
    errors.push(`${prefix}.summary must be non-empty text`);
  }
  const failureScenario =
    item.failure_scenario === undefined || item.failure_scenario === null
      ? ""
      : typeof item.failure_scenario === "string"
        ? item.failure_scenario.trim()
        : null;
  if (failureScenario === null) {
    errors.push(`${prefix}.failure_scenario must be text`);
  }
  return {
    file: String(item.file ?? ""),
    line,
    severity,
    summary,
    failure_scenario: failureScenario ?? "",
  };
}

function validateLabel(item, prefix, errors) {
  if (!isPlainObject(item)) {
    errors.push(`${prefix} must be an object with answer, file, and summary`);
    return null;
  }
  if (!VALID_LABELS.includes(item.answer)) {
    errors.push(`${prefix}.answer must be ${VALID_LABELS.join(" or ")}`);
  }
  if (!validateRelativeRepoFile(item.file)) {
    errors.push(`${prefix}.file must be a plain repo-relative path`);
  }
  const line = item.line === undefined || item.line === null ? null : item.line;
  if (line !== null && (!Number.isSafeInteger(line) || line <= 0)) {
    errors.push(`${prefix}.line must be a positive line number or null`);
  }
  const summary = typeof item.summary === "string" ? item.summary.trim() : "";
  if (summary === "") {
    errors.push(`${prefix}.summary must be non-empty text`);
  }
  return {
    answer: item.answer,
    file: String(item.file ?? ""),
    line,
    summary,
  };
}

export function parseCasesYaml(text, label = CASES_FILE) {
  let doc;
  try {
    doc = YAML.parse(text);
  } catch (err) {
    return { ok: false, errors: [`${label}: invalid YAML (${err.message})`] };
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.cases)) {
    return { ok: false, errors: [`${label}: must hold a list of cases under the key "cases"`] };
  }
  const parsed = [];
  const errors = [];
  const allowedKeys = new Set(["name", "base", "head", "expected_findings", "labels", "source", "split"]);

  for (const [idx, raw] of doc.cases.entries()) {
    if (!isPlainObject(raw)) {
      errors.push(`${label}: case ${idx + 1}: must be an object`);
      continue;
    }
    const name = raw.name;
    const caseTag = typeof name === "string" && NAME_RE.test(name) ? `case "${name}"` : `case ${idx + 1}`;
    const caseErrs = [];

    for (const k of Object.keys(raw)) {
      if (!allowedKeys.has(k)) caseErrs.push(`unknown key "${k}"`);
    }
    if (typeof name !== "string" || !NAME_RE.test(name) || name.length > 100) {
      caseErrs.push("name must start with a letter/digit and contain only [A-Za-z0-9._-] (max 100 chars)");
    }
    if (typeof raw.base !== "string" || !SHA_RE.test(raw.base)) {
      caseErrs.push("base must be a full lowercase commit SHA (40 or 64 hex chars)");
    }
    if (typeof raw.head !== "string" || !SHA_RE.test(raw.head)) {
      caseErrs.push("head must be a full lowercase commit SHA (40 or 64 hex chars)");
    }
    if (typeof raw.base === "string" && raw.base === raw.head) {
      caseErrs.push("base and head are the same commit, so there is no change to review");
    }
    if (!Array.isArray(raw.expected_findings)) {
      caseErrs.push("expected_findings must be a list");
    }
    const findings = Array.isArray(raw.expected_findings)
      ? raw.expected_findings.map((f, fi) => validateFinding(f, `expected finding ${fi + 1}`, caseErrs)).filter(Boolean)
      : [];
    if (findings.length > 0 && findings.every((f) => f.severity !== "important")) {
      caseErrs.push("needs an important expected finding, or none at all to be a healthy PR");
    }
    let labels;
    if (raw.labels !== undefined) {
      if (!Array.isArray(raw.labels)) {
        caseErrs.push("labels must be a list");
      } else {
        labels = raw.labels.map((l, li) => validateLabel(l, `label ${li + 1}`, caseErrs)).filter(Boolean);
      }
    }
    if (raw.source !== undefined && typeof raw.source !== "string") {
      caseErrs.push("source must be text");
    }
    if (raw.split !== undefined && raw.split !== "test") {
      caseErrs.push('split must be "test" or omitted');
    }

    if (caseErrs.length > 0) {
      errors.push(...caseErrs.map((e) => `${label}: ${caseTag}: ${e}`));
      continue;
    }

    if (parsed.some((c) => c.name === name)) {
      errors.push(`${label}: ${caseTag}: duplicate case name`);
      continue;
    }
    const dupRange = parsed.find((c) => c.base === raw.base && c.head === raw.head);
    if (dupRange) {
      errors.push(`${label}: ${caseTag}: has the same base and head as case "${dupRange.name}"`);
      continue;
    }

    parsed.push({
      name,
      base: raw.base,
      head: raw.head,
      expected_findings: findings,
      ...(labels && labels.length > 0 ? { labels } : {}),
      ...(raw.source !== undefined ? { source: raw.source } : {}),
      ...(raw.split === "test" ? { split: "test" } : {}),
    });
  }

  if (errors.length > 0) return { ok: false, errors: unique(errors) };
  return { ok: true, value: parsed };
}

export function serializeCasesYaml(cases) {
  return YAML.stringify({ cases }, { lineWidth: 100 });
}

export function defaultConfigYaml(backend = "herdr", agent = "auto", command = null) {
  const cmdLine = command ? `  command: ${JSON.stringify(command)}\n` : "";
  return `version: ${FORMAT_VERSION}              # format version
reps: 3                  # reviews per case (majority vote > reps/2)
concurrency: 4           # parallel reviews
max_cost_usd: 50         # safety budget limit per run
review:
  level: high            # effort: medium, high, xhigh, or max
  max_findings: default  # a number, all, or default
reviewer:
  backend: ${backend}         # herdr | codex | hermes | agy | gemini | claude | openai | cmd
  agent: ${agent}            # when backend=herdr: auto-detects local CLI subscriptions & API keys
  herdr_session: review-eval  # isolated herdr session (herdr session attach review-eval)
${cmdLine}  # model:               # optional model override
  # effort: high         # defaults to review.level
  timeout_sec: 900
judge:
  backend: ${backend}
  agent: ${agent}
  herdr_session: review-eval
${cmdLine}  # model:
  effort: medium
  timeout_sec: 300
`;
}
