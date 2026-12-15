import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runGit } from "./git.js";
import { JUDGE_OUTPUT_SCHEMA, REVIEW_OUTPUT_SCHEMA } from "./prompts.js";
import { isPlainObject, VALID_SEVERITIES } from "./schema.js";

export class BackendError extends Error {
  constructor(message, { costUsd = null, next = "retry", waitMs = 0, transcript = "" } = {}) {
    super(message);
    this.name = "BackendError";
    this.costUsd = costUsd;
    this.next = next; // "retry" | "give_up" | "stop_run"
    this.waitMs = waitMs;
    this.transcript = transcript;
  }
}

const STOP_RUN_PATTERNS = [
  /not logged in|failed to authenticate|invalid api key|invalid_api_key|authentication_failed|unauthorized|forbidden|403|account_on_hold|suspended|banned|disabled|usage limit reached|credit balance is too low|insufficient_quota/i,
];
const RATE_LIMIT_PATTERNS = [/429|rate[_ ]limit|overloaded|503|502|529|temporarily unavailable/i];

function classifyFailure(text, exitCode) {
  if (STOP_RUN_PATTERNS.some((re) => re.test(text))) {
    return { next: "stop_run", waitMs: 0 };
  }
  if (RATE_LIMIT_PATTERNS.some((re) => re.test(text))) {
    return { next: "retry", waitMs: 30_000 };
  }
  if (/prompt is too long|context_length_exceeded|maximum context length/i.test(text)) {
    return { next: "give_up", waitMs: 0 };
  }
  if (exitCode === 127) {
    return { next: "stop_run", waitMs: 0 };
  }
  return { next: "retry", waitMs: 3_000 };
}

function whichBinary(name) {
  const res = spawnSync("which", [name], { encoding: "utf8" });
  if (res.status === 0) return res.stdout.trim().split("\n")[0] || null;
  return null;
}

function probeClaudeAuth(claudeBin) {
  if (!claudeBin) return { available: false, detail: "not installed" };
  if (process.env.ANTHROPIC_API_KEY) return { available: true, detail: "ANTHROPIC_API_KEY" };
  const res = spawnSync(claudeBin, ["auth", "status"], { encoding: "utf8", timeout: 4000 });
  if (res.status === 0) {
    try {
      const parsed = JSON.parse(res.stdout);
      if (parsed?.loggedIn) {
        return { available: true, detail: `Claude Code subscription (${parsed.authMethod ?? "loggedIn"})` };
      }
    } catch {
      // ignore parse failure
    }
  }
  return { available: false, detail: "not logged in (run claude /login or set ANTHROPIC_API_KEY)" };
}

export function detectLocalEnvironment() {
  const home = os.homedir();
  const herdrBin = whichBinary("herdr");
  const codexBin = whichBinary("codex");
  const hermesBin = whichBinary("hermes");
  const agyBin = whichBinary("agy");
  const geminiBin = whichBinary("gemini");
  const claudeBin = whichBinary("claude");

  const hasCodexAuth =
    Boolean(codexBin) && (existsSync(path.join(home, ".codex", "auth.json")) || Boolean(process.env.OPENAI_API_KEY));
  const hasAgy = Boolean(agyBin);
  const hasHermesAuth =
    Boolean(hermesBin) &&
    (existsSync(path.join(home, ".hermes", "auth.json")) ||
      existsSync(path.join(home, ".hermes", ".env")) ||
      existsSync(path.join(home, ".hermes", "config.yaml")));
  const claudeAuth = probeClaudeAuth(claudeBin);
  const hasGeminiAuth =
    Boolean(geminiBin) &&
    (existsSync(path.join(home, ".gemini", "oauth_creds.json")) ||
      Boolean(process.env.GEMINI_API_KEY) ||
      Boolean(process.env.GOOGLE_API_KEY));
  const hasOpenAiKey = Boolean(
    process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY || process.env.DEEPSEEK_API_KEY,
  );

  const candidates = [
    { name: "codex", available: hasCodexAuth, binary: codexBin, source: "Codex subscription (~/.codex/auth.json) or OPENAI_API_KEY" },
    { name: "agy", available: hasAgy, binary: agyBin, source: "Antigravity (AgY) local CLI subscription" },
    { name: "hermes", available: hasHermesAuth, binary: hermesBin, source: "Hermes OAuth/API pool (~/.hermes/{auth.json,.env})" },
    { name: "claude", available: claudeAuth.available, binary: claudeBin, source: claudeAuth.detail },
    { name: "gemini", available: hasGeminiAuth, binary: geminiBin, source: "Gemini CLI subscription (~/.gemini/oauth_creds.json) or GEMINI_API_KEY" },
    { name: "openai", available: hasOpenAiKey, binary: "HTTP API", source: "OPENAI_API_KEY / OPENROUTER_API_KEY / DEEPSEEK_API_KEY" },
  ];

  const preferredAgent = candidates.find((c) => c.available)?.name ?? null;
  return {
    herdr: { available: Boolean(herdrBin), binary: herdrBin },
    candidates,
    preferredAgent,
  };
}

export function listAutoFallbackAgents() {
  return detectLocalEnvironment()
    .candidates.filter((c) => c.available)
    .map((c) => c.name);
}

export function resolveInnerAgent(cfg) {
  const target = cfg.backend === "herdr" ? cfg.agent : cfg.backend;
  if (target !== "auto") return target;
  const env = detectLocalEnvironment();
  if (!env.preferredAgent) {
    throw new BackendError(
      "No authenticated local AI CLI or API key was auto-detected. Log in to codex/hermes/agy/gemini, export OPENAI_API_KEY, or configure backend: cmd in config.yaml.",
      { next: "stop_run" },
    );
  }
  return env.preferredAgent;
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function spawnSimple(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      signal: opts.signal,
    });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer =
      opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, opts.timeoutMs)
        : null;
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout: "", stderr: e.message, timedOut });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

// Track Herdr servers started by this process so we never kill pre-existing user sessions
const ownedHerdrSessions = new Map();

export async function ensureHerdrSession(sessionName) {
  const status = await spawnSimple("herdr", ["--session", sessionName, "status"], { timeoutMs: 10_000 });
  if (status.code === 0 && status.stdout.includes("status: running")) {
    return { startedByUs: false };
  }
  if (status.code === -1 && /ENOENT/i.test(status.stderr)) {
    throw new BackendError('herdr binary not found in PATH. Install herdr or set backend: codex|hermes|agy|openai in config.yaml.', {
      next: "stop_run",
    });
  }
  const srv = spawn("herdr", ["--session", sessionName, "server"], {
    stdio: "ignore",
    detached: true,
  });
  srv.unref();
  ownedHerdrSessions.set(sessionName, srv);

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const check = await spawnSimple("herdr", ["--session", sessionName, "status"], { timeoutMs: 5_000 });
    if (check.code === 0 && check.stdout.includes("status: running")) {
      return { startedByUs: true };
    }
  }
  throw new BackendError(`herdr server for session "${sessionName}" did not become ready in time.`, {
    next: "stop_run",
  });
}

export async function cleanupOwnedHerdrSessions() {
  for (const [sessionName] of ownedHerdrSessions) {
    await spawnSimple("herdr", ["session", "stop", sessionName], { timeoutMs: 5_000 }).catch(() => {});
    await spawnSimple("herdr", ["session", "delete", sessionName], { timeoutMs: 5_000 }).catch(() => {});
  }
  ownedHerdrSessions.clear();
}

function buildCliCommand({ agent, cfg, role, cwd, promptFile, schemaFile, outFile }) {
  const effort = cfg.effort ?? (role === "judge" ? "medium" : "high");
  const model = cfg.model;

  switch (agent) {
    case "codex": {
      const args = [
        "codex", "exec",
        "-s", "read-only",
        "-C", cwd,
        "--ephemeral",
        "--skip-git-repo-check",
        "--output-schema", schemaFile,
        "-o", outFile,
        "--json",
      ];
      if (model) args.push("-m", model);
      if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
      args.push("-");
      return {
        shellCmd: `${args.map(shellQuote).join(" ")} < ${shellQuote(promptFile)}`,
        readsOutFile: true,
        modelHint: model ?? "codex-default",
      };
    }
    case "hermes": {
      const args = [
        "hermes", "chat",
        "--query-file", promptFile,
        "--oneshot",
        "-Q",
        "--in", cwd,
        "--yolo",
        "--provider", "auto",
      ];
      if (model) args.push("-m", model);
      if (effort) args.push("--reasoning", effort);
      if (role === "judge") args.push("--max-turns", "2");
      return {
        shellCmd: `${args.map(shellQuote).join(" ")} > ${shellQuote(outFile)}`,
        readsOutFile: true,
        modelHint: model ?? "hermes-auto",
      };
    }
    case "agy": {
      const args = [
        "agy",
        "--mode", "plan",
        "--sandbox",
        "--output-format", "json",
        "--json-schema", schemaFile,
      ];
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort);
      return {
        // agy requires prompt as the value of -p (does not read empty -p from stdin)
        shellCmd: `${args.map(shellQuote).join(" ")} -p "$(cat ${shellQuote(promptFile)})" > ${shellQuote(outFile)}`,
        readsOutFile: true,
        modelHint: model ?? "agy-default",
      };
    }
    case "gemini": {
      const args = ["gemini", "-p", "", "--approval-mode", "plan", "--sandbox", "-o", "json"];
      if (model) args.push("-m", model);
      return {
        shellCmd: `${args.map(shellQuote).join(" ")} < ${shellQuote(promptFile)} > ${shellQuote(outFile)}`,
        readsOutFile: true,
        modelHint: model ?? "gemini-default",
      };
    }
    case "claude": {
      const args = [
        "claude", "-p",
        "--output-format", "json",
        "--permission-mode", "plan",
        "--no-session-persistence",
      ];
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort);
      return {
        shellCmd: `${args.map(shellQuote).join(" ")} --json-schema "$(cat ${shellQuote(schemaFile)})" < ${shellQuote(promptFile)} > ${shellQuote(outFile)}`,
        readsOutFile: true,
        modelHint: model ?? "claude-default",
      };
    }
    case "cmd": {
      return {
        shellCmd: `${cfg.command} < ${shellQuote(promptFile)} > ${shellQuote(outFile)}`,
        readsOutFile: true,
        modelHint: model ?? "custom-cmd",
      };
    }
    default:
      throw new BackendError(`Unsupported CLI agent "${agent}"`, { next: "stop_run" });
  }
}

async function runOpenAiHttp({ cfg, role, prompt, schema, signal }) {
  const apiKeyEnv =
    cfg.api_key_env ??
    (process.env.OPENAI_API_KEY
      ? "OPENAI_API_KEY"
      : process.env.OPENROUTER_API_KEY
        ? "OPENROUTER_API_KEY"
        : process.env.DEEPSEEK_API_KEY
          ? "DEEPSEEK_API_KEY"
          : "OPENAI_API_KEY");
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new BackendError(`Environment variable ${apiKeyEnv} is not set for openai backend.`, { next: "stop_run" });
  }
  const defaultBase =
    apiKeyEnv === "OPENROUTER_API_KEY"
      ? "https://openrouter.ai/api/v1"
      : apiKeyEnv === "DEEPSEEK_API_KEY"
        ? "https://api.deepseek.com/v1"
        : process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const baseUrl = (cfg.base_url ?? defaultBase).replace(/\/+$/, "");
  const model =
    cfg.model ??
    (apiKeyEnv === "DEEPSEEK_API_KEY"
      ? "deepseek-chat"
      : apiKeyEnv === "OPENROUTER_API_KEY"
        ? "openai/gpt-4.1"
        : "gpt-4.1");

  const controller = new AbortController();
  const timeoutMs = (cfg.timeout_sec ?? 300) * 1000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

  try {
    const body = {
      model,
      messages: [{ role: "user", content: prompt }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: role === "judge" ? "judge_output" : "review_output",
          strict: true,
          schema,
        },
      },
    };
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
    const text = await res.text();
    if (!res.ok) {
      const { next, waitMs } = classifyFailure(`${res.status} ${text}`, 1);
      throw new BackendError(`HTTP ${res.status} from ${baseUrl}: ${text.slice(0, 240)}`, {
        next,
        waitMs,
        transcript: text,
      });
    }
    const json = JSON.parse(text);
    const content = json.choices?.[0]?.message?.content ?? "";
    const costUsd = typeof json.usage?.cost === "number" ? json.usage.cost : null;
    return {
      rawText: content,
      transcript: text,
      model: json.model ?? model,
      costUsd,
    };
  } catch (err) {
    if (err instanceof BackendError) throw err;
    if (signal?.aborted) throw new BackendError("Aborted.", { next: "give_up" });
    throw new BackendError(`OpenAI API call failed: ${err.message}`, { next: "retry", waitMs: 5_000 });
  } finally {
    clearTimeout(timer);
  }
}

async function runInHerdrPane({ sessionName, label, jobId, cwd, scratchDir, shellCmd, envVars, timeoutMs, keepPanes, signal }) {
  await ensureHerdrSession(sessionName);

  const wsRes = await spawnSimple(
    "herdr",
    ["--session", sessionName, "workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"],
    { timeoutMs: 15_000 },
  );
  if (wsRes.code !== 0) {
    throw new BackendError(`herdr workspace create failed: ${wsRes.stderr.trim() || wsRes.stdout.trim()}`, {
      next: "retry",
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(wsRes.stdout);
  } catch {
    throw new BackendError(`Unexpected herdr workspace create output: ${wsRes.stdout.slice(0, 200)}`, {
      next: "retry",
    });
  }
  const workspaceId = parsed?.result?.workspace?.workspace_id;
  const paneId = parsed?.result?.root_pane?.pane_id;
  if (!workspaceId || !paneId) {
    throw new BackendError(`herdr did not return workspace_id/pane_id.`, { next: "retry" });
  }

  const wrapperScript = path.join(scratchDir, `${jobId}-run.sh`);
  const logFile = path.join(scratchDir, `${jobId}-transcript.log`);
  const rcFile = path.join(scratchDir, `${jobId}-rc.tmp`);
  const doneFile = path.join(scratchDir, `${jobId}-done.exit`);
  const exportLines = Object.entries(envVars)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
    .join("\n");

  const scriptBody = `#!/bin/sh
set -u
${exportLines}
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN
cd ${shellQuote(cwd)}
( ${shellCmd}; printf '%s\\n' "$?" > ${shellQuote(rcFile)} ) 2>&1 | tee ${shellQuote(logFile)}
rc=$(cat ${shellQuote(rcFile)} 2>/dev/null || echo 1)
printf '%s\\n' "$rc" > ${shellQuote(doneFile)}.tmp
mv ${shellQuote(doneFile)}.tmp ${shellQuote(doneFile)}
exit "$rc"
`;
  await writeFile(wrapperScript, scriptBody, "utf8");
  await chmod(wrapperScript, 0o700);

  try {
    const runRes = await spawnSimple(
      "herdr",
      ["--session", sessionName, "pane", "run", paneId, "sh", wrapperScript],
      { timeoutMs: 15_000 },
    );
    if (runRes.code !== 0) {
      throw new BackendError(`herdr pane run failed: ${runRes.stderr.trim() || runRes.stdout.trim()}`, {
        next: "retry",
      });
    }

    const start = Date.now();
    while (true) {
      if (signal?.aborted) {
        await spawnSimple("herdr", ["--session", sessionName, "pane", "send-keys", paneId, "C-c"], { timeoutMs: 3_000 });
        throw new BackendError("The run was stopped.", { next: "give_up" });
      }
      if (existsSync(doneFile)) {
        const exitCode = Number((await readFile(doneFile, "utf8")).trim());
        const log = await readFile(logFile, "utf8").catch(() => "");
        return { exitCode: Number.isFinite(exitCode) ? exitCode : 1, log };
      }
      if (Date.now() - start > timeoutMs) {
        await spawnSimple("herdr", ["--session", sessionName, "pane", "send-keys", paneId, "C-c"], { timeoutMs: 3_000 });
        const log = await readFile(logFile, "utf8").catch(() => "");
        throw new BackendError(`Herdr pane timed out after ${Math.round(timeoutMs / 1000)}s.`, {
          next: "retry",
          transcript: log,
        });
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    if (!keepPanes) {
      await spawnSimple("herdr", ["--session", sessionName, "workspace", "close", workspaceId], { timeoutMs: 5_000 }).catch(() => {});
    }
  }
}

async function runDirectSubprocess({ jobId, cwd, scratchDir, shellCmd, envVars, timeoutMs, signal }) {
  const wrapperScript = path.join(scratchDir, `${jobId}-run.sh`);
  const scriptBody = `#!/bin/sh
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN
cd ${shellQuote(cwd)}
${shellCmd}
`;
  await writeFile(wrapperScript, scriptBody, "utf8");
  await chmod(wrapperScript, 0o700);
  const res = await spawnSimple("sh", [wrapperScript], {
    cwd,
    env: { ...process.env, ...envVars },
    timeoutMs,
    signal,
  });
  if (signal?.aborted) throw new BackendError("The run was stopped.", { next: "give_up" });
  if (res.timedOut) {
    throw new BackendError(`Command timed out after ${Math.round(timeoutMs / 1000)}s.`, {
      next: "retry",
      transcript: `${res.stdout}\n${res.stderr}`,
    });
  }
  return { exitCode: res.code, log: `${res.stdout}\n${res.stderr}` };
}

function tryJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function unwrapEnvelope(obj) {
  if (!obj || typeof obj !== "object") return { data: obj, costUsd: null, model: null };
  let costUsd = null;
  let model = null;
  if (typeof obj.total_cost_usd === "number") costUsd = obj.total_cost_usd;
  else if (typeof obj.cost_usd === "number") costUsd = obj.cost_usd;
  else if (isPlainObject(obj.modelUsage)) {
    const vals = Object.values(obj.modelUsage).map((v) => v?.costUSD).filter((v) => typeof v === "number");
    if (vals.length > 0) costUsd = vals.reduce((a, b) => a + b, 0);
  }
  if (typeof obj.model === "string") model = obj.model;
  if (obj.structured_output !== undefined) return { data: obj.structured_output, costUsd, model };
  if (typeof obj.result === "string") return { data: obj.result, costUsd, model };
  if (typeof obj.response === "string") return { data: obj.response, costUsd, model };
  if (typeof obj.output === "string") return { data: obj.output, costUsd, model };
  return { data: obj, costUsd, model };
}

export function extractJsonPayload(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return { data: null, costUsd: null, model: null };

  // 1. Direct JSON (or envelope containing JSON string)
  const direct = tryJsonParse(trimmed);
  if (direct !== null) {
    const unwrapped = unwrapEnvelope(direct);
    if (typeof unwrapped.data === "string") {
      const inner = extractJsonPayload(unwrapped.data);
      return {
        data: inner.data,
        costUsd: unwrapped.costUsd ?? inner.costUsd,
        model: unwrapped.model ?? inner.model,
      };
    }
    return unwrapped;
  }

  // 2. JSONL stream (e.g. codex --json / claude stream-json): inspect last JSON objects
  let streamCost = null;
  let streamModel = null;
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = tryJsonParse(lines[i]);
    if (!row || typeof row !== "object") continue;
    const un = unwrapEnvelope(row);
    if (un.costUsd !== null && streamCost === null) streamCost = un.costUsd;
    if (un.model && !streamModel) streamModel = un.model;
    if (Array.isArray(un.data) || (isPlainObject(un.data) && (Array.isArray(un.data.findings) || Array.isArray(un.data.results)))) {
      return { data: un.data, costUsd: streamCost, model: streamModel };
    }
    if (typeof row.item?.text === "string") {
      const inner = extractJsonPayload(row.item.text);
      if (inner.data !== null) return { data: inner.data, costUsd: streamCost, model: streamModel };
    }
  }

  // 3. Fenced ```json ... ``` blocks
  const fences = [...trimmed.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const parsed = tryJsonParse(fences[i][1].trim());
    if (parsed !== null) return { data: parsed, costUsd: streamCost, model: streamModel };
  }

  // 4. First balanced {...} or [...] slice from last occurrence
  for (const [open, close] of [["{", "}"], ["[", "]"]]) {
    const first = trimmed.indexOf(open);
    const last = trimmed.lastIndexOf(close);
    if (first !== -1 && last > first) {
      const parsed = tryJsonParse(trimmed.slice(first, last + 1));
      if (parsed !== null) return { data: parsed, costUsd: streamCost, model: streamModel };
    }
  }

  return { data: null, costUsd: streamCost, model: streamModel };
}

export function normalizeReviewFindings(payload, checkoutDir) {
  const arr = Array.isArray(payload) ? payload : isPlainObject(payload) && Array.isArray(payload.findings) ? payload.findings : null;
  if (!arr) return null;
  const out = [];
  for (const item of arr) {
    if (!isPlainObject(item) || typeof item.file !== "string" || typeof item.summary !== "string") return null;
    let file = item.file.trim();
    if (checkoutDir && path.isAbsolute(file) && file.startsWith(checkoutDir)) {
      file = path.relative(checkoutDir, file).split(path.sep).join("/");
    }
    const lineNum = item.line === null || item.line === undefined ? null : Number.parseInt(String(item.line), 10);
    const severity = VALID_SEVERITIES.includes(item.severity) ? item.severity : "important";
    out.push({
      file,
      line: Number.isSafeInteger(lineNum) && lineNum > 0 ? lineNum : null,
      severity,
      summary: item.summary.trim(),
      failure_scenario: typeof item.failure_scenario === "string" ? item.failure_scenario.trim() : "",
    });
  }
  return out;
}

export function normalizeJudgeResults(payload, expectedCount, actualCount) {
  if (!isPlainObject(payload) || !Array.isArray(payload.results)) return null;
  const rows = [];
  for (const r of payload.results) {
    if (
      !isPlainObject(r) ||
      !Number.isSafeInteger(r.number) ||
      typeof r.reason !== "string" ||
      !Array.isArray(r.findings) ||
      !r.findings.every((n) => Number.isSafeInteger(n))
    ) {
      return null;
    }
    rows.push({
      at: r.number - 1,
      reason: r.reason.trim(),
      findings: r.findings,
    });
  }
  rows.sort((a, b) => a.at - b.at);
  if (rows.length !== expectedCount) return null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].at !== i) return null;
    if (rows[i].findings.some((n) => n < 1 || n > actualCount)) return null;
  }
  return rows;
}

export async function invokeModel({
  cfg,
  role,
  label,
  cwd,
  scratchDir,
  prompt,
  meta = {},
  signal,
}) {
  const agent = resolveInnerAgent(cfg);
  const schema = role === "judge" ? JUDGE_OUTPUT_SCHEMA : REVIEW_OUTPUT_SCHEMA;

  if (agent === "openai") {
    let finalPrompt = prompt;
    if (role === "reviewer" && meta.base && meta.head) {
      // Plain HTTP API has no local repo tools, so embed the diff + rules directly
      const diffRes = await runGit(cwd, ["diff", `${meta.base}..${meta.head}`]);
      let rulesText = "";
      if (meta.rules?.length > 0 && meta.rulesCommit) {
        const parts = await Promise.all(
          meta.rules.map(async (r) => {
            const s = await runGit(cwd, ["show", `${meta.rulesCommit}:${r.path}`]);
            return `### ${r.path}\n${s.stdout}`;
          }),
        );
        rulesText = `\n\n## Loaded REVIEW.md Rules\n${parts.join("\n\n")}\n`;
      }
      finalPrompt = `${prompt}${rulesText}\n\n## Unified Diff (${meta.base}..${meta.head})\n\`\`\`diff\n${diffRes.stdout.slice(0, 180_000)}\n\`\`\`\n`;
    }
    const res = await runOpenAiHttp({ cfg, role, prompt: finalPrompt, schema, signal });
    const extracted = extractJsonPayload(res.rawText);
    return {
      payload: extracted.data,
      rawText: res.rawText,
      transcript: res.transcript,
      model: res.model,
      costUsd: res.costUsd ?? extracted.costUsd,
      agent,
    };
  }

  const jobId = `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const promptFile = path.join(scratchDir, `${jobId}-prompt.txt`);
  const schemaFile = path.join(scratchDir, `${jobId}-schema.json`);
  const outFile = path.join(scratchDir, `${jobId}-output.txt`);
  await Promise.all([
    writeFile(promptFile, prompt, "utf8"),
    writeFile(schemaFile, JSON.stringify(schema, null, 2), "utf8"),
  ]);

  const { shellCmd, modelHint } = buildCliCommand({
    agent,
    cfg,
    role,
    cwd,
    promptFile,
    schemaFile,
    outFile,
  });

  const envVars = {
    REVIEW_EVAL_ROLE: role,
    REVIEW_EVAL_CWD: cwd,
    REVIEW_EVAL_PROMPT_FILE: promptFile,
    REVIEW_EVAL_SCHEMA_FILE: schemaFile,
    REVIEW_EVAL_OUT_FILE: outFile,
    ...(meta.base ? { REVIEW_EVAL_BASE: meta.base } : {}),
    ...(meta.head ? { REVIEW_EVAL_HEAD: meta.head } : {}),
    ...(meta.rulesCommit ? { REVIEW_EVAL_RULES_COMMIT: meta.rulesCommit } : {}),
    ...(meta.caseName ? { REVIEW_EVAL_CASE: meta.caseName } : {}),
  };

  const timeoutMs = (cfg.timeout_sec ?? (role === "judge" ? 300 : 900)) * 1000;
  const execRes =
    cfg.backend === "herdr"
      ? await runInHerdrPane({
          sessionName: cfg.herdr_session ?? "review-eval",
          label: label ?? jobId,
          jobId,
          cwd,
          scratchDir,
          shellCmd,
          envVars,
          timeoutMs,
          keepPanes: Boolean(cfg.keep_panes),
          signal,
        })
      : await runDirectSubprocess({
          jobId,
          cwd,
          scratchDir,
          shellCmd,
          envVars,
          timeoutMs,
          signal,
        });

  const outText = await readFile(outFile, "utf8").catch(() => "");
  const combinedTranscript = `${execRes.log}\n--- OUTPUT ---\n${outText}`;

  if (execRes.exitCode !== 0 && outText.trim() === "") {
    const { next, waitMs } = classifyFailure(combinedTranscript, execRes.exitCode);
    const firstErrLine =
      combinedTranscript
        .split("\n")
        .map((l) => l.trim())
        .find((l) => /error|fail|denied|unauthorized|not found|limit/i.test(l)) ??
      combinedTranscript.trim().split("\n").at(-1) ??
      `exit code ${execRes.exitCode}`;
    throw new BackendError(`${agent} (${role}) failed (exit ${execRes.exitCode}): ${firstErrLine.slice(0, 220)}`, {
      next,
      waitMs,
      transcript: combinedTranscript,
    });
  }

  const fromOut = extractJsonPayload(outText);
  const fromLog = fromOut.data === null ? extractJsonPayload(execRes.log) : { data: null, costUsd: null, model: null };
  const payload = fromOut.data ?? fromLog.data;
  const costUsd = fromOut.costUsd ?? fromLog.costUsd;
  const model = fromOut.model ?? fromLog.model ?? modelHint;

  return {
    payload,
    rawText: outText || execRes.log,
    transcript: combinedTranscript,
    model,
    costUsd,
    agent,
  };
}
