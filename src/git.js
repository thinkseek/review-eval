import { spawn } from "node:child_process";
import { readdir, lstat } from "node:fs/promises";
import path from "node:path";
import { SHA_RE, unique } from "./schema.js";

const SAFE_GIT_ARGS = [
  "-c", "core.logAllRefUpdates=false",
  "-c", "diff.submodule=short",
  "-c", "advice.graftFileDeprecated=false",
  "-c", "i18n.logOutputEncoding=UTF-8",
  "-c", "color.ui=never",
  "-c", "core.quotePath=true",
  "-c", "log.follow=false",
  "-c", "log.decorate=false",
];

const MERGE_SUBJECT_RE = /^(Merge (pull request|branch) |Merged in )/;
const MAX_MAINLINE_COMMITS = 200_000;
const MAX_MERGE_SUBJECTS = 1000;
const REBASE_ADJACENT_SEC = 3;
const MAX_TIMESTAMP_MS = 8.64e15;

export class GitError extends Error {
  constructor(message, code = "git_failed") {
    super(message);
    this.name = "GitError";
    this.code = code;
  }
}

export function literalPathspec(filePath) {
  return `:(literal)${filePath}`;
}

export function runGit(cwd, args, opts = {}) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_LITERAL_PATHSPECS: undefined,
      GIT_GLOB_PATHSPECS: undefined,
      GIT_NOGLOB_PATHSPECS: undefined,
      GIT_ICASE_PATHSPECS: undefined,
      ...opts.env,
    };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete env[k];
    }

    const child = spawn("git", [...SAFE_GIT_ARGS, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      signal: opts.signal,
    });

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    const timeoutMs = opts.timeoutMs ?? 600_000;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs)
        : null;

    child.stdout.on("data", (d) => outChunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, exitCode: -1, stdout: "", stderr: err.message, timedOut });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const enc = opts.bytes ? "latin1" : "utf8";
      const stdout = Buffer.concat(outChunks).toString(enc);
      const stderr = Buffer.concat(errChunks).toString("utf8");
      resolve({ code: code ?? -1, exitCode: code ?? -1, stdout, stderr, timedOut });
    });

    if (opts.input !== undefined) {
      child.stdin.end(opts.input);
    } else {
      child.stdin.end();
    }
  });
}

export async function runGitOrThrow(cwd, args, opts = {}) {
  const res = await runGit(cwd, args, opts);
  if (res.code !== 0) {
    const tail = res.stderr.trim().split("\n").at(-1) ?? "";
    const partialHint = res.stderr.includes("promisor")
      ? ". This looks like a partial clone, which lacks some file contents. Run in a full clone."
      : "";
    throw new GitError(`git ${args[0]} failed: ${tail}${partialHint}`);
  }
  return res.stdout;
}

export async function findRepoRoot(cwd) {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.code !== 0) return null;
  return res.stdout.trim() || null;
}

export async function findGitCommonDir(repoDir) {
  const res = await runGit(repoDir, ["rev-parse", "--git-common-dir"]);
  if (res.code !== 0) return null;
  const raw = res.stdout.trim();
  return path.isAbsolute(raw) ? raw : path.resolve(repoDir, raw);
}

export async function detectDefaultBranch(repoDir) {
  const sym = await runGit(repoDir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (sym.code === 0) {
    const ref = sym.stdout.trim();
    const m = /^refs\/remotes\/origin\/(.+)$/.exec(ref);
    if (m) return { ref, label: `origin/${m[1]}`, name: m[1] };
  }
  for (const cand of ["main", "master"]) {
    const ok = await runGit(repoDir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${cand}^{commit}`]);
    if (ok.code === 0) {
      return { ref: `refs/remotes/origin/${cand}`, label: `origin/${cand}`, name: cand };
    }
  }
  return { ref: "HEAD", label: "HEAD", name: null };
}

export function splitNullRecords(output, fields) {
  const parts = output.split("\x00").slice(1);
  const count = Math.floor(parts.length / fields);
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = parts.slice(i * fields, (i + 1) * fields);
  }
  return out;
}

export function firstLine(text) {
  const idx = text.indexOf("\n");
  return idx === -1 ? text : text.slice(0, idx);
}

export function extractPrNumber(subject) {
  const m =
    /\((?:pull request )?#(\d+)\)$/.exec(subject)?.[1] ??
    /^(?:Merge pull request #|Pull request #|Merged PR )(\d+)[: ]/.exec(subject)?.[1];
  return m === undefined ? null : Number(m);
}

export function isoFromSeconds(seconds) {
  return new Date(Math.min(seconds * 1000, MAX_TIMESTAMP_MS)).toISOString();
}

export function isRebaseSibling(a, b) {
  return (
    a !== undefined &&
    a.parents.length === 1 &&
    a.committer === b.committer &&
    Math.abs(a.seconds - b.seconds) <= REBASE_ADJACENT_SEC &&
    extractPrNumber(a.subject) === null
  );
}

export function contiguousRange(index, commits) {
  if (commits.length === 0) return null;
  const start = index.position.get(commits[0].id);
  if (start === undefined) return null;
  const ok = commits.every((c, i) => index.position.get(c.id) === start + i);
  return ok ? `${commits[0].id}..${commits.at(-1).id}` : null;
}

export async function loadMainlineIndex(repoDir, ref, label = ref, maxCommits = MAX_MAINLINE_COMMITS) {
  const baseLog = ["log", "--first-parent", `--max-count=${maxCommits}`];
  const tail = ["--end-of-options", ref, "--"];
  const [logRes, mergeRes, shallowRes, entries] = await Promise.all([
    runGit(repoDir, [...baseLog, "--format=%x00%H%x00%P%x00%T%x00%ct%x00%ce%x00%s%x00", ...tail]),
    runGit(repoDir, [...baseLog, "--extended-regexp", `--grep=${MERGE_SUBJECT_RE.source}`, "--format=%x00%H%x00%<(200,trunc)%b", ...tail]),
    runGit(repoDir, ["rev-parse", "--is-shallow-repository"]),
    readdir(repoDir, { withFileTypes: true }).catch(() => []),
  ]);

  const failed = [logRes, mergeRes].find((r) => r.code !== 0);
  if (failed) {
    if (/bad revision|unknown revision/.test(failed.stderr)) {
      throw new GitError(`This repository has no commit named ${label}.`, "no_history");
    }
    throw new GitError(`git could not read the history of ${label}: ${failed.stderr.trim()}`);
  }

  const mergeBodies = new Map(splitNullRecords(mergeRes.stdout, 2).map(([h = "", b = ""]) => [h, b]));
  const rows = splitNullRecords(logRes.stdout, 7);
  const mainLine = rows
    .map(([id = "", parents = "", tree = "", sec = "0", committer = "", subject = ""]) => ({
      id,
      parents: parents === "" ? [] : parents.split(" "),
      tree,
      seconds: Number(sec),
      committer,
      subject,
      title: MERGE_SUBJECT_RE.test(subject)
        ? firstLine((mergeBodies.get(id) ?? "").trim()) || subject
        : subject.replace(/^(Pull request #|Merged PR )\d+: /, ""),
    }))
    .reverse();

  const position = new Map();
  const byShortId = new Map();
  const byPullRequest = new Map();
  for (const [idx, c] of mainLine.entries()) {
    position.set(c.id, idx);
    const short = c.id.slice(0, 7);
    if (!byShortId.has(short)) byShortId.set(short, []);
    byShortId.get(short).push(c);
    const pr = extractPrNumber(c.subject);
    if (pr !== null) {
      if (!byPullRequest.has(pr)) byPullRequest.set(pr, []);
      byPullRequest.get(pr).push(c);
    }
  }

  let blameIgnoreList = null;
  const ignoreEntry = entries.find((e) => e.name === ".git-blame-ignore-revs");
  if (ignoreEntry) {
    const p = path.join(repoDir, ".git-blame-ignore-revs");
    const st = await lstat(p).catch(() => null);
    if (st?.isFile()) blameIgnoreList = p;
  }

  const partial =
    shallowRes.stdout.trim() === "true"
      ? "This is a shallow clone, so git holds only the newest part of the history. Run git fetch --unshallow to get the rest."
      : (mainLine[0]?.parents.length ?? 0) > 0
        ? `Only the newest ${mainLine.length.toLocaleString("en-US")} commits of ${label} were read.`
        : null;

  return {
    repoDir,
    branch: label,
    mainLine,
    position,
    byShortId,
    byPullRequest,
    partial,
    blameIgnoreList,
    landings: null,
  };
}

async function computeBranchLandings(index) {
  const map = new Map();
  if (index.mainLine.length < 2) return map;
  const out = await runGitOrThrow(index.repoDir, [
    "rev-list",
    "--parents",
    index.mainLine.at(-1).id,
    `^${index.mainLine[0].id}`,
  ]);
  const parentsMap = new Map();
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [sha, ...ps] = line.split(" ");
    parentsMap.set(sha, ps);
  }
  for (const [pos, commit] of index.mainLine.entries()) {
    const stack = commit.parents.slice(1);
    while (stack.length > 0) {
      const cur = stack.pop();
      const ps = parentsMap.get(cur);
      if (ps && !index.position.has(cur) && !map.has(cur)) {
        map.set(cur, pos);
        stack.push(...ps);
      }
    }
  }
  return map;
}

export async function landingPosition(index, sha) {
  const direct = index.position.get(sha);
  if (direct !== undefined) return direct;
  if (!index.landings) index.landings = computeBranchLandings(index);
  return (await index.landings).get(sha) ?? null;
}

export async function resolveCommitSha(index, ref) {
  if (index.position.has(ref)) return ref;
  const res = await runGit(index.repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  const sha = res.stdout.trim();
  return res.code === 0 && SHA_RE.test(sha) ? sha : null;
}

export async function describeMainlineCommit(index, pos) {
  const c = index.mainLine[pos];
  const parent = c?.parents[0];
  if (!c || !parent) {
    return {
      ok: false,
      error: `${c?.id ?? pos} has no parent here (initial commit or shallow boundary), so there is no commit to review it against.`,
    };
  }
  if (index.mainLine[pos - 1]?.tree === c.tree) {
    return { ok: false, error: `${c.id} changes no file, so there is nothing to review.` };
  }
  const pr = extractPrNumber(c.subject);
  const notes = [];
  let carries = [];
  if (c.parents.length > 1) {
    const r = await runGit(index.repoDir, [
      "log",
      "--format=%s",
      `--max-count=${MAX_MERGE_SUBJECTS}`,
      "--end-of-options",
      `${parent}..${c.id}`,
    ]);
    carries = unique(
      r.stdout
        .split("\n")
        .map(extractPrNumber)
        .filter((n) => n !== null && n !== pr),
    ).sort((a, b) => a - b);
    const lineCount = r.stdout.split("\n").filter(Boolean).length;
    if (pr === null && lineCount !== 2) {
      notes.push("This merge's subject names no PR: it may be one PR, a branch sync, or a release.");
    }
    if (c.parents.length > 2) notes.push(`This merge joins ${c.parents.length - 1} branches at once.`);
    if (carries.length > 0) {
      notes.push(`This merge brought in commits naming other PRs (${carries.map((n) => `#${n}`).join(", ")}).`);
    }
    if (r.code !== 0) notes.push("git could not list the commits that this merge brought in.");
  } else if (pr === null) {
    let lo = pos;
    let hi = pos;
    while (isRebaseSibling(index.mainLine[lo - 1], c)) lo--;
    while (isRebaseSibling(index.mainLine[hi + 1], c)) hi++;
    notes.push(
      "This commit's subject names no PR; it may be a direct push or part of a rebase merge.",
      lo < hi
        ? `${hi - lo + 1} commits landed within seconds; if they are one PR, resolve ${index.mainLine[lo].id}..${index.mainLine[hi].id}.`
        : "If it is one of several, resolve FIRST..LAST instead.",
    );
  }
  const samePr = pr === null ? [] : index.byPullRequest.get(pr) ?? [];
  if (samePr.length > 1) {
    const range = contiguousRange(index, samePr);
    notes.push(
      `${samePr.length} commits on ${index.branch} name PR #${pr}.${range ? ` If merged by rebase, resolve ${range}.` : ""}`,
    );
  }
  return {
    ok: true,
    value: {
      base: parent,
      head: c.id,
      style: c.parents.length > 1 ? "merge" : pr !== null ? "squash" : "commit",
      pr,
      carries,
      subject: c.subject,
      commits: [c.id],
      landed_at: isoFromSeconds(c.seconds),
      note: notes.length > 0 ? notes.join(" ") : null,
    },
  };
}

export async function resolveRef(index, ref) {
  const partialHint = index.partial ? ` ${index.partial}` : "";
  const prMatch = /^(?:#(\d+)|(\d{1,6}))$/.exec(ref);
  if (prMatch) {
    const num = Number(prMatch[1] ?? prMatch[2]);
    const hits = index.byPullRequest.get(num) ?? [];
    if (hits.length === 1) {
      return describeMainlineCommit(index, index.position.get(hits[0].id));
    }
    if (hits.length === 0) {
      return {
        ok: false,
        error: `No commit on ${index.branch} names PR #${num}. It may have been merged by rebase (give FIRST..LAST) or into another branch.${partialHint}`,
      };
    }
    const range = contiguousRange(index, hits);
    return {
      ok: false,
      error: `${hits.length} commits on ${index.branch} name PR #${num}: ${hits.map((h) => h.id).join(", ")}.${range ? ` If rebase-merged, give ${range}.` : ""}`,
    };
  }

  const parts = ref.split("..");
  if (parts.length > 2 || parts[0] === "" || (parts.length === 2 && parts[1] === "")) {
    return { ok: false, error: `Invalid ref "${ref}". Give a PR number (#12), a commit SHA, or FIRST..LAST.` };
  }
  const firstSha = await resolveCommitSha(index, parts[0]);
  const lastSha = parts.length === 1 ? firstSha : await resolveCommitSha(index, parts[1]);
  if (!firstSha || !lastSha) {
    return { ok: false, error: `git knows no commit called ${!firstSha ? parts[0] : parts[1]}.` };
  }
  const endPos = await landingPosition(index, lastSha);
  if (endPos === null) {
    return { ok: false, error: `${lastSha} is not part of ${index.branch}.${partialHint}` };
  }

  if (firstSha === lastSha) {
    const desc = await describeMainlineCommit(index, endPos);
    if (!desc.ok || desc.value.head === lastSha) return desc;
    return {
      ok: true,
      value: {
        ...desc.value,
        note: `${desc.value.note ? `${desc.value.note} ` : ""}${lastSha} landed via merge ${desc.value.head}, whose diff may include more than one PR.`,
      },
    };
  }

  if (index.mainLine[endPos]?.id !== lastSha) {
    return { ok: false, error: `${lastSha} came into ${index.branch} through merge ${index.mainLine[endPos]?.id}. Give that commit instead.` };
  }
  const startPos = index.position.get(firstSha);
  if (startPos === undefined || startPos > endPos) {
    return { ok: false, error: `${ref} is not an oldest-first commit range on ${index.branch}.` };
  }
  const slice = index.mainLine.slice(startPos, endPos + 1);
  const base = slice[0].parents[0];
  if (!base) return describeMainlineCommit(index, startPos);
  const mergeInside = slice.find((c) => c.parents.length > 1);
  if (mergeInside) {
    return { ok: false, error: `${mergeInside.id} is a merge, so ${ref} is not a single rebase-merged PR.` };
  }
  if (index.mainLine[startPos - 1]?.tree === slice.at(-1).tree) {
    return { ok: false, error: `${ref} changes no file in the end.` };
  }
  const prs = unique(slice.map((c) => extractPrNumber(c.subject)));
  const nonNullPrs = prs.filter((n) => n !== null);
  const singlePr = prs.length === 1 ? (nonNullPrs[0] ?? null) : null;
  return {
    ok: true,
    value: {
      base,
      head: lastSha,
      style: "rebase",
      pr: singlePr,
      carries: singlePr === null ? nonNullPrs : [],
      subject: slice.at(-1).subject,
      commits: slice.map((c) => c.id),
      landed_at: isoFromSeconds(slice.at(-1).seconds),
      note:
        singlePr !== null || nonNullPrs.length === 0
          ? null
          : `Commits in this range name ${nonNullPrs.map((n) => `#${n}`).join(", ")}; confirm this is one PR.`,
    },
  };
}

export async function commitsCoveredByCases(index, cases) {
  const sets = await Promise.all(
    cases.map(async ({ base, head }) => {
      const headPos = await landingPosition(index, head);
      if (headPos === null) return [];
      const basePos = index.position.get(base);
      const start = index.position.has(head) && basePos !== undefined && basePos < headPos ? basePos + 1 : headPos;
      return index.mainLine.slice(start, headPos + 1).map((c) => c.id);
    }),
  );
  return new Set(sets.flat());
}
