import {
  describeMainlineCommit,
  extractPrNumber,
  firstLine,
  GitError,
  isRebaseSibling,
  landingPosition,
  literalPathspec,
  resolveRef,
  runGit,
  runGitOrThrow,
  splitNullRecords,
  commitsCoveredByCases,
} from "./git.js";
import { count, plural, SHA_RE, sum, unique } from "./schema.js";

const DAY_MS = 86_400_000;
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_MIN_QUIET_DAYS = 30;

const FIX_RE_SRC =
  "(^|[^a-z0-9])(reverts?|(bug|hot)?fix(es|ed|ing)?|bugs?|regressions?|incident|inc-?[0-9]+)([^a-z0-9]|$)";
const FIX_RE = new RegExp(FIX_RE_SRC, "im");
const REVERT_BODY_RE = /^Reverts \S*#(\d+)|^This reverts commit ([0-9a-f]{7,64})/gm;
const EVIDENCE_ORDER = [
  "reverted",
  "named with lines",
  "changed_lines",
  "named",
  "next_to_lines",
  "not_product_code",
];

const LOCKFILE_RE = /(^|\/)(changelog(\.md)?|go\.sum)$|(\.lock|-lock\.(json|yaml))$/i;
const NON_PRODUCT_RE = new RegExp(
  [
    String.raw`(^|/)(tests?|__tests__|specs?|e2e[\w-]*|docs?|\.github)/`,
    String.raw`(^|/)test_[^/]+$|[._-](test|spec)\.\w+$|\.md$`,
    String.raw`(^|/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|go\.mod|Cargo\.toml|Gemfile|pom\.xml)$`,
    LOCKFILE_RE.source,
  ].join("|"),
  "i",
);

const NO_QUOTE_ARGS = ["-c", "core.quotePath=false"];
const DIFF_ZERO_ARGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--unified=0",
  "--inter-hunk-context=0",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const MAX_SCAN_FIXES = 500;
const MAX_TRACES = 100;
const MAX_MENTIONS = 50;
const MAX_BLAME_FILES = 20;
const MAX_BLAME_LINES = 50;
const MAX_CONTROL_NEAR = 10_000;
const MAX_CONTROL_PATH_FILTERED = 400;
const MAX_CONTROL_CANDIDATES = 40;
const CONTROL_SURVIVAL_COMMITS = 2000;
const MAX_CONTROL_FILES = 100;
const MAX_CHANGED_BY = 3;

function asyncLimit(limit, fn) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < limit && queue.length > 0) {
      const { args, resolve, reject } = queue.shift();
      active++;
      Promise.resolve(fn(...args))
        .then(resolve, reject)
        .finally(() => {
          active--;
          next();
        });
    }
  };
  return (...args) =>
    new Promise((resolve, reject) => {
      queue.push({ args, resolve, reject });
      next();
    });
}

const limitedGit = asyncLimit(8, (cwd, args) => runGit(cwd, args));

export function isFixText(text) {
  return FIX_RE.test(String(text ?? "").replaceAll(/^(\* |- \[ \] ).*/gm, ""));
}

function revertDepth(index, pos) {
  const title = index.mainLine[pos]?.title ?? "";
  const m = /^(?:Revert ")+/.exec(title)?.[0] ?? "";
  return m.split("Revert").length - 1;
}

function evidenceRank({ evidence, lines }) {
  return EVIDENCE_ORDER.indexOf(evidence === "named" && lines > 0 ? "named with lines" : evidence);
}

function sourceMatchRe(head, pr) {
  return new RegExp(`${head.slice(0, 7)}${pr === null ? "" : `|\\b${pr}\\b`}`);
}

function ageDays(index, seconds) {
  const tip = index.mainLine.at(-1)?.seconds ?? 0;
  return Math.floor(((tip - seconds) * 1000) / DAY_MS);
}

function parseDiffHunks(diffText) {
  const hunks = [];
  let skipped = false;
  let curPath = null;
  let remainingBody = 0;
  for (const line of diffText.split("\n")) {
    if (remainingBody > 0) {
      if (!line.startsWith("\\")) remainingBody--;
      continue;
    }
    if (line.startsWith("--- ")) {
      curPath = /^--- a\/(.*?)\t?$/.exec(line)?.[1] ?? null;
      if (line.startsWith('--- "')) skipped = true;
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const removed = Number(m[2] ?? 1);
    const added = Number(m[3] ?? 1);
    remainingBody = removed + added;
    if (curPath !== null) {
      hunks.push({ path: curPath, start: Number(m[1]), removed, added });
    }
  }
  return { hunks, skipped };
}

async function diffRemovedLines(index, fromRef, toRef, extraArgs = []) {
  const out = await runGitOrThrow(index.repoDir, [
    ...NO_QUOTE_ARGS,
    "diff",
    ...DIFF_ZERO_ARGS,
    "--find-renames",
    fromRef,
    toRef,
    ...extraArgs,
  ]);
  const { hunks, skipped } = parseDiffHunks(out);
  const files = new Map();
  for (const h of hunks) {
    if (h.start <= 0) continue;
    let lineMap = files.get(h.path);
    if (!lineMap) {
      lineMap = new Map();
      files.set(h.path, lineMap);
    }
    if (h.removed === 0) {
      lineMap.set(h.start, false); // pure insertion -> adjacent line
    } else {
      for (let ln = h.start; ln < h.start + h.removed; ln++) {
        lineMap.set(ln, true); // directly changed/removed line
      }
    }
  }
  return { files, skipped };
}

async function filterCommitsByPaths(index, commits, paths) {
  if (paths.length === 0 || commits.length === 0) return commits;
  const input = commits.map((c) => `${[c.id, ...c.parents.slice(0, 1)].join(" ")}\n`).join("");
  const out = await runGitOrThrow(
    index.repoDir,
    ["diff-tree", "--stdin", "--root", "-r", "--no-patch", "--", ...paths.map(literalPathspec)],
    { input },
  );
  const matching = new Set(out.split("\n"));
  return commits.filter((c) => matching.has(c.id));
}

function extractCommitMentions(index, body, maxPos) {
  const names = [];
  const elsewhere = [];
  const cleaned = body.replaceAll(/^changes made to \w+/gm, "");
  const matches = [...cleaned.matchAll(/(?:^|[^\w/])#(\d+)\b|\b([0-9a-f]{7,64})\b/g)].slice(0, MAX_MENTIONS);
  for (const [, prStr, shaStr = ""] of matches) {
    const hits =
      prStr !== undefined
        ? index.byPullRequest.get(Number(prStr)) ?? []
        : (index.byShortId.get(shaStr.slice(0, 7)) ?? []).filter((c) => c.id.startsWith(shaStr));
    const pos = hits.length === 1 ? (index.position.get(hits[0].id) ?? Infinity) : Infinity;
    if (hits.length === 1 && pos <= maxPos) {
      names.push(pos);
    } else if (hits.length === 0 && prStr === undefined) {
      elsewhere.push(shaStr);
    }
  }
  return { names, elsewhere };
}

async function extractRevertedPositions(index, body, title = "") {
  const out = [];
  const matches = [
    ...title.matchAll(/^Revert ".*?\(#(\d+)\)"/g),
    ...body.matchAll(REVERT_BODY_RE),
  ];
  for (const [, prNum, sha] of matches) {
    const targetRef = sha ?? `#${prNum}`;
    const resolved = await resolveRef(index, targetRef);
    if (resolved.ok) {
      const pos = index.position.get(resolved.value.head);
      if (pos !== undefined) out.push(pos);
    }
  }
  return out;
}

async function blameFixHunks(index, change, stopCommit) {
  const diff = await diffRemovedLines(index, change.base, change.head);
  const fileEntries = [...diff.files.entries()].slice(0, MAX_BLAME_FILES);
  const blamed = await Promise.all(
    fileEntries.map(async ([file, lineMap]) => {
      const lineArgs = [...lineMap.keys()].slice(0, MAX_BLAME_LINES).map((ln) => `-L${ln},${ln}`);
      const baseCmd = ["blame", "--porcelain", "--no-textconv", "-w", ...lineArgs];
      const rangeTail = [...(stopCommit ? [`^${stopCommit}`] : []), change.base, "--", file];
      let res = await limitedGit(index.repoDir, [
        ...baseCmd,
        ...(index.blameIgnoreList ? [`--ignore-revs-file=${index.blameIgnoreList}`] : []),
        ...rangeTail,
      ]);
      if (res.code !== 0 && index.blameIgnoreList) {
        res = await limitedGit(index.repoDir, [...baseCmd, "--no-ignore-revs-file", ...rangeTail]);
      }
      return { file, lineMap, res };
    }),
  );

  if (blamed.length > 0 && blamed.every((b) => b.res.code !== 0)) {
    throw new GitError(`git blame failed on ${blamed[0].file}: ${blamed[0].res.stderr.trim()}`);
  }

  const writers = [];
  for (const { file, lineMap, res } of blamed) {
    if (res.code !== 0) continue;
    let curHeader = null;
    for (const line of res.stdout.split("\n")) {
      if (curHeader === null) {
        curHeader = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(line);
        continue;
      }
      if (!line.startsWith("\t")) continue;
      if (/[\p{L}\p{N}]/u.test(line)) {
        const lineNo = Number(curHeader[2]);
        const ev = NON_PRODUCT_RE.test(file)
          ? "not_product_code"
          : lineMap.get(lineNo) === true
            ? "changed_lines"
            : "next_to_lines";
        writers.push({ commit: curHeader[1], evidence: ev });
      }
      curHeader = null;
    }
  }
  const truncated =
    diff.skipped ||
    diff.files.size > MAX_BLAME_FILES ||
    blamed.some((b) => b.lineMap.size > MAX_BLAME_LINES || b.res.code !== 0);
  return { writers, truncated };
}

async function traceChangeSuspects(index, change, savedCommits, opts) {
  const headPos = index.position.get(change.head) ?? -1;
  const basePos = index.position.get(change.base) ?? -1;
  const depth = revertDepth(index, headPos);
  if (depth > 0 && depth % 2 === 0) {
    return { suspects: [], truncated: false };
  }

  const body = await runGitOrThrow(index.repoDir, ["log", "--format=%B", `${change.base}..${change.head}`]);
  const evidenceByPos = new Map();

  for (const pos of await extractRevertedPositions(index, body, index.mainLine[headPos]?.title)) {
    if (pos <= basePos) evidenceByPos.set(pos, ["reverted"]);
  }

  let truncated = false;
  if (evidenceByPos.size === 0) {
    const { names, elsewhere } = extractCommitMentions(index, body, basePos);
    for (const shortHex of elsewhere) {
      const res = await runGit(index.repoDir, ["rev-parse", `--disambiguate=${shortHex}`]);
      const lines = res.stdout.trim().split("\n").filter(Boolean);
      if (lines.length === 1 && SHA_RE.test(lines[0])) {
        const pos = await landingPosition(index, lines[0]);
        if (pos !== null && pos <= basePos) names.push(pos);
      }
    }
    for (const pos of names) evidenceByPos.set(pos, ["named"]);

    const stopIdx = basePos - opts.maxLookbackCommits;
    const stopCommit = stopIdx >= 0 ? index.mainLine[stopIdx]?.id : undefined;
    const blamed = await blameFixHunks(index, change, stopCommit);
    truncated = blamed.truncated;
    for (const { commit, evidence } of blamed.writers) {
      const pos = await landingPosition(index, commit);
      if (pos === null || pos <= stopIdx || (pos === 0 && index.partial !== null)) {
        truncated = true;
      } else {
        const prev = evidenceByPos.get(pos) ?? [];
        prev.push(evidence);
        evidenceByPos.set(pos, prev);
      }
    }
  }

  const suspects = [];
  for (const [pos, evs] of evidenceByPos) {
    const desc = await describeMainlineCommit(index, pos);
    if (revertDepth(index, pos) % 2 === 1) {
      truncated = true;
      continue;
    }
    if (!desc.ok) continue;
    const explicit = evs.find((e) => e === "reverted" || e === "named");
    const lineKind =
      explicit !== undefined || evs.includes("changed_lines")
        ? "changed_lines"
        : evs.includes("next_to_lines")
          ? "next_to_lines"
          : "not_product_code";
    suspects.push({
      change: desc.value,
      evidence: explicit ?? lineKind,
      lines: count(evs, (e) => e === lineKind),
      in_set: desc.value.commits.some((c) => savedCommits.has(c)),
    });
  }

  suspects.sort((a, b) => evidenceRank(a) - evidenceRank(b) || b.lines - a.lines);
  return {
    suspects: suspects.slice(0, opts.maxSuspects),
    truncated: truncated || suspects.length > opts.maxSuspects,
  };
}

export async function traceFixRef(index, ref, cases) {
  const resolved = await resolveRef(index, ref);
  if (!resolved.ok) return resolved;
  try {
    const savedCommits = await commitsCoveredByCases(index, cases);
    const traced = await traceChangeSuspects(index, resolved.value, savedCommits, {
      maxLookbackCommits: Infinity,
      maxSuspects: 10,
    });
    return { ok: true, value: { fix: resolved.value, ...traced } };
  } catch (err) {
    if (err instanceof GitError) return { ok: false, error: err.message };
    throw err;
  }
}

async function listFixLogs(index, extraArgs, input) {
  const out = await runGitOrThrow(
    index.repoDir,
    [...NO_QUOTE_ARGS, "log", "--first-parent", "--name-only", "--no-renames", "--format=%x00%H%x00%B%x00", ...extraArgs],
    { input },
  );
  return splitNullRecords(out, 3);
}

async function discoverCandidateFixes(index, cutoffMs, paths) {
  const recentTitled = index.mainLine.filter((c) => c.seconds * 1000 >= cutoffMs && isFixText(c.title));
  const recentFiltered = (await filterCommitsByPaths(index, recentTitled, paths))
    .map((c) => `${c.title.startsWith('Revert "') ? "0" : "1"}${c.id}`)
    .sort()
    .slice(0, MAX_SCAN_FIXES)
    .map((s) => `${s.slice(1)}\n`);

  const tip = index.mainLine.at(-1)?.id;
  if (!tip) return { fixes: [], more: false };

  const [grepped, titledLogs] = await Promise.all([
    listFixLogs(index, ["--regexp-ignore-case", "--extended-regexp", `--grep=${FIX_RE_SRC}`, `--max-count=${MAX_SCAN_FIXES}`, tip]),
    recentFiltered.length === 0 ? [] : listFixLogs(index, ["--no-walk", "--stdin"], recentFiltered.join("")),
  ]);

  const seen = new Set();
  const merged = [];
  for (const row of [...grepped, ...titledLogs]) {
    if (!seen.has(row[0])) {
      seen.add(row[0]);
      merged.push(row);
    }
  }

  const matchedCommits = new Set(
    await filterCommitsByPaths(
      index,
      merged.map(([sha]) => index.mainLine[index.position.get(sha)]).filter(Boolean),
      paths,
    ),
  );

  const fixes = [];
  for (const [sha = "", body = "", fileList = ""] of merged) {
    const pos = index.position.get(sha);
    if (pos === undefined) continue;
    const c = index.mainLine[pos];
    const parent = c?.parents[0];
    if (!c || !parent || !matchedCommits.has(c) || !isFixText(body)) continue;
    const hasMention = extractCommitMentions(index, body, pos - 1).names.length > 0;
    const titleIsFix = isFixText(c.title);
    const touchesProduct = fileList.split("\n").some((f) => f !== "" && !NON_PRODUCT_RE.test(f));
    const group = touchesProduct && c.seconds * 1000 >= cutoffMs ? 0 : touchesProduct ? 1 : 2;
    const rank = [revertDepth(index, pos) > 0, titleIsFix && hasMention, titleIsFix, hasMention, true].indexOf(true);
    fixes.push({ at: pos, base: parent, head: sha, group, rank });
  }
  return { fixes, more: grepped.length === MAX_SCAN_FIXES };
}

export async function findBugCandidates(index, opts) {
  const limit = opts.limit ?? 10;
  const lookbackDays = opts.days ?? DEFAULT_LOOKBACK_DAYS;
  const maxTraces = opts.maxTraces ?? MAX_TRACES;
  const paths = opts.paths ?? [];
  const tipMs = (index.mainLine.at(-1)?.seconds ?? 0) * 1000;
  const cutoffMs = Math.min(opts.now.getTime(), tipMs) - lookbackDays * DAY_MS;

  const [caseCommitSets, discovered] = await Promise.all([
    Promise.all(opts.cases.map((c) => commitsCoveredByCases(index, [c]))),
    discoverCandidateFixes(index, cutoffMs, paths),
  ]);
  const allSavedCommits = new Set(caseCommitSets.flatMap((s) => [...s]));
  const allSources = opts.cases.map((c) => c.source ?? "").join("\n");

  const alreadyNamed = new Set(
    discovered.fixes.filter((f) =>
      sourceMatchRe(f.head, extractPrNumber(index.mainLine[f.at]?.subject ?? "")).test(allSources),
    ),
  );

  const queue = discovered.fixes
    .slice()
    .sort(
      (a, b) =>
        Number(alreadyNamed.has(a)) - Number(alreadyNamed.has(b)) ||
        a.group - b.group ||
        a.rank - b.rank ||
        (a.group === 0 ? a.head.localeCompare(b.head) : 0),
    )
    .slice(0, maxTraces);

  const candidates = [];
  const errors = [];
  const traceOne = asyncLimit(4, async (fixItem) => {
    try {
      const traced = await traceChangeSuspects(index, fixItem, allSavedCommits, {
        maxLookbackCommits: 5000,
        maxSuspects: 3,
      });
      const desc = await describeMainlineCommit(index, fixItem.at);
      if (!desc.ok || traced.suspects.length === 0) return [];
      const matcher = sourceMatchRe(desc.value.head, desc.value.pr);
      const alreadyCovered = opts.cases.some(
        (c, idx) =>
          traced.suspects.some((s) => s.change.commits.some((sha) => caseCommitSets[idx]?.has(sha))) &&
          (c.split === "test" || matcher.test(c.source ?? "")),
      );
      if (alreadyCovered) return [];
      return [{ fix: desc.value, ...traced, group: fixItem.group }];
    } catch (err) {
      if (err instanceof GitError) {
        errors.push(err.message);
        return [];
      }
      throw err;
    }
  });

  while (queue.length > 0 && candidates.length < limit) {
    const batch = queue.splice(0, limit - candidates.length);
    const res = await Promise.all(batch.map(traceOne));
    candidates.push(...res.flat());
  }

  candidates.sort(
    (a, b) =>
      a.group - b.group ||
      (a.suspects[0] && b.suspects[0] ? evidenceRank(a.suspects[0]) - evidenceRank(b.suspects[0]) : 0) ||
      Date.parse(b.fix.landed_at) - Date.parse(a.fix.landed_at),
  );

  const warnings = [];
  if (errors.length > 0) {
    warnings.push(`git failed on ${errors.length} ${plural(errors.length, "change")}. First error: ${errors[0]}`);
  }
  if (candidates.length < limit && (discovered.more || discovered.fixes.length > maxTraces)) {
    warnings.push(`Search stopped with fixes left (traces ${maxTraces} at most). Use git log and --trace for more.`);
  }
  return {
    candidates: candidates.map(({ group: _g, ...rest }) => rest),
    warnings,
  };
}

async function findLaterModifiers(index, headSha, untilSha, changedLines) {
  if (changedLines.length === 0) return [];
  const files = unique(changedLines.map((l) => l.file)).map(literalPathspec);
  const out = await runGitOrThrow(index.repoDir, [
    ...NO_QUOTE_ARGS,
    "log",
    "--first-parent",
    "--reverse",
    "--patch",
    ...DIFF_ZERO_ARGS,
    "--no-renames",
    "-w",
    "--format=%x00%H",
    `${headSha}..${untilSha}`,
    "--",
    ...files,
  ]);
  let tracked = changedLines;
  const modifiers = [];
  for (const chunk of out.split(/(?:^|\n)\x00/).slice(1)) {
    const sha = firstLine(chunk);
    const hunksByFile = new Map();
    for (const h of parseDiffHunks(chunk).hunks) {
      if (!hunksByFile.has(h.path)) hunksByFile.set(h.path, []);
      hunksByFile.get(h.path).push(h);
    }
    let hitLines = 0;
    const nextTracked = [];
    for (const item of tracked) {
      const relevant = (hunksByFile.get(item.file) ?? []).filter((h) => h.start <= item.line);
      const last = relevant.at(-1);
      const deleted = last !== undefined && item.line < last.start + last.removed;
      const insertedAt = last?.removed === 0 && last.start === item.line;
      if (deleted || insertedAt) hitLines++;
      const shift = sum(insertedAt ? relevant.slice(0, -1) : relevant, (h) => h.added - h.removed);
      if (!deleted) nextTracked.push({ file: item.file, line: item.line + shift });
    }
    tracked = nextTracked;
    if (hitLines > 0) {
      const pos = index.position.get(sha);
      modifiers.push({
        commit: sha,
        title: pos !== undefined ? index.mainLine[pos].title : "",
        lines: hitLines,
      });
    }
  }
  modifiers.sort((a, b) => Number(isFixText(b.title)) - Number(isFixText(a.title)) || b.lines - a.lines);
  return modifiers.slice(0, MAX_CHANGED_BY);
}

export async function findControlsFor(index, opts) {
  const limit = opts.limit ?? 5;
  const minQuietDays = opts.minQuietDays ?? DEFAULT_MIN_QUIET_DAYS;
  const paths = opts.paths ?? [];
  const targetMs = Date.parse(opts.like.landed_at);
  const targetPos = index.position.get(opts.like.head) ?? 0;
  const tip = index.mainLine.at(-1);
  if (!tip) return { controls: [], warnings: [] };

  const nearby = index.mainLine
    .map((c, at) => ({ ...c, at }))
    .filter((c) => ageDays(index, c.seconds) >= minQuietDays && !isFixText(c.title))
    .sort((a, b) => Math.abs(a.at - targetPos) - Math.abs(b.at - targetPos))
    .slice(0, MAX_CONTROL_NEAR);

  const filtered = (await filterCommitsByPaths(index, nearby, paths)).slice(0, MAX_CONTROL_PATH_FILTERED);
  const [savedCommits, numstatOut] = await Promise.all([
    commitsCoveredByCases(index, opts.cases),
    runGitOrThrow(
      index.repoDir,
      [...NO_QUOTE_ARGS, "log", "--no-walk", "--stdin", "--first-parent", "--numstat", "--no-renames", "--format=%x00%H%x00%B%x00"],
      { input: [...opts.like.commits, ...filtered.map((c) => c.id), ""].join("\n") },
    ),
  ]);

  const sized = splitNullRecords(numstatOut, 3).flatMap(([sha = "", msg = "", stats = ""]) => {
    const at = index.position.get(sha);
    if (at === undefined) return [];
    const rows = stats
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .filter(([, , file = ""]) => !LOCKFILE_RE.test(file));
    return [
      {
        at,
        commit: index.mainLine[at],
        message: msg,
        lines: sum(rows, ([a, d]) => (Number(a) || 0) + (Number(d) || 0)),
        files: rows.map(([, , f = ""]) => f).filter((f) => !NON_PRODUCT_RE.test(f)),
      },
    ];
  });

  const targetLines = Math.max(
    1,
    sum(
      sized.filter((s) => opts.like.commits.includes(s.commit.id)),
      (s) => s.lines,
    ),
  );

  const pool = [];
  const candidatesBySize = sized
    .filter(
      (s) =>
        s.lines > 0 &&
        s.files.length > 0 &&
        s.files.length <= MAX_CONTROL_FILES &&
        !isFixText(s.message) &&
        !savedCommits.has(s.commit.id) &&
        !opts.like.commits.includes(s.commit.id),
    )
    .sort(
      (a, b) =>
        Math.abs(Math.log(a.lines / targetLines)) - Math.abs(Math.log(b.lines / targetLines)) ||
        Math.abs(a.commit.seconds * 1000 - targetMs) - Math.abs(b.commit.seconds * 1000 - targetMs),
    );

  for (const item of candidatesBySize) {
    if (pool.length >= Math.max(MAX_CONTROL_CANDIDATES, limit)) break;
    const desc = await describeMainlineCommit(index, item.at);
    if (!desc.ok) continue;
    const ambiguous =
      desc.value.style === "commit"
        ? isRebaseSibling(index.mainLine[item.at - 1], item.commit) ||
          isRebaseSibling(index.mainLine[item.at + 1], item.commit)
        : desc.value.style === "merge"
          ? item.commit.parents.length > 2 || desc.value.carries.length > 0
          : desc.value.note !== null;
    if (!ambiguous) pool.push({ ...item, change: desc.value });
  }
  if (pool.length === 0) return { controls: [], warnings: [] };

  const oldestPos = Math.min(...pool.map((p) => p.at));
  const grepTerms = pool.flatMap((p) => [
    p.change.head.slice(0, 7),
    ...(p.change.pr !== null ? [`#${p.change.pr}`] : []),
  ]);
  const laterFixesOut = await runGitOrThrow(index.repoDir, [
    "log",
    "--extended-regexp",
    `--grep=${grepTerms.join("|")}`,
    "--grep=^This reverts commit ",
    "--format=%x00%H%x00%B",
    tip.id,
    `^${index.mainLine[oldestPos].id}`,
  ]);
  const fixedLater = new Set();
  for (const [sha = "", body = ""] of splitNullRecords(laterFixesOut, 2)) {
    if (!isFixText(body)) continue;
    const pos = ((await landingPosition(index, sha)) ?? 0) - 1;
    for (const refPos of [...extractCommitMentions(index, body, pos).names, ...(await extractRevertedPositions(index, body))]) {
      fixedLater.add(refPos);
    }
  }

  const scored = [];
  const errors = [];
  for (const item of pool) {
    if (count(scored, (s) => s.share === 0) >= limit) break;
    if (fixedLater.has(item.at)) continue;
    const pathArgs = ["-w", "--", ...item.files.map(literalPathspec)];
    const quietBoundaryIdx = index.mainLine.findLastIndex(
      (c) => (c.seconds - item.commit.seconds) * 1000 <= minQuietDays * DAY_MS,
    );
    const until = index.mainLine[Math.max(item.at + CONTROL_SURVIVAL_COMMITS, quietBoundaryIdx)] ?? tip;
    try {
      const [addedInPr, changedSince] = await Promise.all([
        diffRemovedLines(index, item.change.head, item.change.base, pathArgs),
        diffRemovedLines(index, item.change.head, until.id, pathArgs),
      ]);
      const allLines = [...addedInPr.files.entries()].flatMap(([file, lineMap]) =>
        [...lineMap.keys()].map((line) => ({ file, line })),
      );
      const touchedLater = allLines.filter((l) => changedSince.files.get(l.file)?.has(l.line));
      if (allLines.length > 0 && !item.files.some((f) => f.startsWith('"'))) {
        scored.push({
          control: {
            change: item.change,
            lines: item.lines,
            age_days: ageDays(index, item.commit.seconds),
            lines_changed_since: touchedLater.length,
          },
          share: touchedLater.length / allLines.length,
          until: until.id,
          changed: touchedLater,
        });
      }
    } catch (err) {
      if (err instanceof GitError) errors.push(err.message);
      else throw err;
    }
  }

  scored.sort((a, b) => a.share - b.share);
  const controls = [];
  for (const item of scored.slice(0, limit)) {
    try {
      const changedBy = await findLaterModifiers(index, item.control.change.head, item.until, item.changed);
      controls.push({ ...item.control, changed_by: changedBy });
    } catch (err) {
      if (err instanceof GitError) errors.push(err.message);
      else throw err;
    }
  }

  const warnings =
    errors.length > 0
      ? [`git failed on ${errors.length} ${plural(errors.length, "change")}. First error: ${errors[0]}`]
      : [];
  return { controls, warnings };
}
