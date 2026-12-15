import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { findGitCommonDir, literalPathspec, runGit, runGitOrThrow } from "./git.js";
import { DEFAULT_EVAL_DIR, isSubpath, plural, SHA_RE, unique } from "./schema.js";

const BRANCH_CHANGE = "refs/heads/change";
const ORIGIN_MAIN = "refs/remotes/origin/main";
const SHALLOW_LIMIT = 5000;
const ATTRIBUTES_DISABLE_FILTERS = "* -text -filter -ident -working-tree-encoding\n";
const TRACKING_CONFIG = '[branch "change"]\n\tremote = .\n\tmerge = refs/heads/main\n';
// Strip agent config/hook dirs that could hijack reviewer execution, keeping CLAUDE.md and rules/
const STRIP_AGENT_CFG_RE = /\/(?:\.claude(?:$|\/(?!CLAUDE\.md$|rules(?:$|\/)))|\.codex(?:$|\/)|\.herdr(?:$|\/))/i;

export class SandboxError extends Error {
  constructor(message) {
    super(message);
    this.name = "SandboxError";
  }
}

export function parseReviewMdIncludes(text) {
  const out = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^[\t\f\r ]*@([^\t\f\r @][^\t\f\r ]*)[\t\f\r ]*$/.exec(line);
    if (!m) continue;
    const raw = m[1].replace(/[#?].*$/s, "").replace(/^\/+/, "").replace(/\/$/, "");
    if (/^[\w.-]+$/.test(raw) && !raw.includes("..") && raw !== ".") {
      out.add(raw);
    }
  }
  return [...out];
}

export async function readWorkingTreeRules(repoDir) {
  const entries = await readdir(repoDir, { withFileTypes: true });
  const plainFiles = new Set();
  const reviewCandidates = [];
  for (const e of entries) {
    const full = path.join(repoDir, e.name);
    const st = await lstat(full).catch(() => null);
    if (st?.isFile()) plainFiles.add(e.name);
    if (st && !st.isDirectory() && e.name.toLowerCase() === "review.md") {
      reviewCandidates.push(e.name);
    }
  }
  reviewCandidates.sort();
  const rootName = reviewCandidates.includes("REVIEW.md") ? "REVIEW.md" : reviewCandidates[0];
  if (!rootName) return [];
  if (!plainFiles.has(rootName)) {
    throw new SandboxError(`${rootName} is not a plain file (symlinks are not followed).`);
  }
  const rootText = await readFile(path.join(repoDir, rootName), "utf8");
  const rootRule = { path: rootName, text: rootText };
  const includes = parseReviewMdIncludes(rootText).filter((f) => f !== rootName && plainFiles.has(f));
  if (includes.length === 0) return [rootRule];

  const trackedOut = await runGitOrThrow(repoDir, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...includes.map(literalPathspec),
  ]);
  const allowed = new Set(trackedOut.split("\x00").filter(Boolean));
  const extra = await Promise.all(
    includes
      .filter((f) => allowed.has(f))
      .map(async (f) => ({ path: f, text: await readFile(path.join(repoDir, f), "utf8") })),
  );
  return [rootRule, ...extra];
}

export async function warnSubdirReviewMds(repoDir) {
  const res = await runGit(repoDir, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ":(icase,glob)*/**/REVIEW.md",
  ]);
  if (res.code !== 0) return [];
  const files = res.stdout.split("\x00").filter(Boolean);
  if (files.length === 0) return [];
  return [`Not under test: ${files.length} subfolder REVIEW.md ${plural(files.length, "file")} (eval tests root REVIEW.md only).`];
}

function quoteFastImportPath(p) {
  return `"${p.replace(/[\0-\x1f\x7f"\\]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

function fastImportData(header, buf) {
  return Buffer.concat([
    Buffer.from(`${header}\ndata ${buf.length}\n`, "latin1"),
    buf,
    Buffer.from("\n"),
  ]);
}

function normalizeShaLines(text) {
  return text
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => SHA_RE.test(s))
    .map((s) => `${s}\n`)
    .join("");
}

function relativePosix(parent, child) {
  if (!isSubpath(parent, child, true)) return null;
  return path.relative(parent, child).split(path.sep).join("/");
}

async function catCommitsBatch(cwd, shas, opts) {
  const res = await runGit(cwd, ["cat-file", "--batch"], {
    ...opts,
    input: shas.map((s) => `${s}\n`).join(""),
    bytes: true,
  });
  if (res.code !== 0) {
    throw new SandboxError(`git cannot read commit history: ${res.stderr.trim()}`);
  }
  const raw = res.stdout;
  let offset = 0;
  return shas.map((sha) => {
    const nl = raw.indexOf("\n", offset);
    const meta = raw.slice(offset, nl).split(" ");
    if (meta[1] !== "commit") {
      throw new SandboxError(`${sha} is not a commit in this repository (try git fetch --unshallow).`);
    }
    const len = Number(meta[2]);
    const bodyStart = nl + 1;
    const content = raw.slice(bodyStart, bodyStart + len);
    offset = bodyStart + len + 1;
    const sep = content.indexOf("\n\n");
    return sep === -1
      ? { headers: content.split("\n"), message: "" }
      : { headers: content.slice(0, sep).split("\n"), message: content.slice(sep + 2) };
  });
}

async function buildStripCommands(stripDirs, evalCommits, cloneDir, headSha, gitOpts) {
  const diffOutside = ["diff-tree", "--stdin", "-s", "-r", "--root", "--", ".", ...stripDirs.map((d) => `:(exclude,literal)${d}`)];
  const diffInside = ["diff-tree", "--stdin", "-s", "-r", "--", ...stripDirs.map(literalPathspec)];

  const [revListOut, outsideOut] = await Promise.all([
    runGitOrThrow(cloneDir, ["rev-list", "--reverse", "--topo-order", "--parents", headSha], gitOpts),
    runGitOrThrow(cloneDir, diffOutside, { ...gitOpts, input: [...evalCommits, ""].join("\n") }),
  ]);

  const touchesOutside = new Set(outsideOut.split("\n").filter(Boolean));
  const renamed = new Map();
  const toRewrite = [];

  for (const line of revListOut.split("\n")) {
    if (!line) continue;
    const [sha, ...oldParents] = line.split(" ");
    if (!evalCommits.has(sha) && !oldParents.some((p) => renamed.has(p))) continue;
    const newParents = unique(oldParents.map((p) => (renamed.has(p) ? renamed.get(p) : p)).filter((p) => p != null));
    if (evalCommits.has(sha) && oldParents.length < 2 && !touchesOutside.has(sha)) {
      renamed.set(sha, newParents[0] ?? null);
    } else {
      toRewrite.push({ commit: sha, oldParents, parents: newParents });
      renamed.set(sha, `:${toRewrite.length}`);
    }
  }

  const mergeByParentIdx = [];
  for (const item of toRewrite) {
    if (item.oldParents.length > 1) {
      for (const [idx, parent] of item.oldParents.entries()) {
        (mergeByParentIdx[idx] ??= []).push(`${item.commit} ${parent}\n`);
      }
    }
  }

  const commitShas = toRewrite.map((x) => x.commit);
  const [parsedCommits, mergeChecks] = await Promise.all([
    commitShas.length > 0 ? catCommitsBatch(cloneDir, commitShas, gitOpts) : [],
    Promise.all(
      mergeByParentIdx.map((pairs) =>
        Promise.all([
          runGitOrThrow(cloneDir, diffOutside, { ...gitOpts, input: pairs.join("") }),
          runGitOrThrow(cloneDir, diffInside, { ...gitOpts, input: pairs.join("") }),
        ]),
      ),
    ),
  ]);

  const evalOnlyMerges = new Set(
    mergeChecks.flatMap(([outStr, inStr]) => {
      const outSet = new Set(outStr.split("\n").filter(Boolean));
      return inStr.split("\n").filter((sha) => sha && !outSet.has(sha));
    }),
  );

  const commands = toRewrite.flatMap(({ commit, oldParents, parents }, idx) => {
    const info = parsedCommits[idx] ?? { headers: [], message: "" };
    const treeSha = info.headers[0]?.slice(5) ?? "";
    const isTruncatedRoot = oldParents.length === 0 && info.headers.some((h) => h.startsWith("parent "));
    const msg = isTruncatedRoot
      ? "Older history\n"
      : evalOnlyMerges.has(commit)
        ? "Merge\n"
        : evalCommits.has(commit) && oldParents.length < 2
          ? "Change\n"
          : info.message;

    const headerLines = [
      `reset ${BRANCH_CHANGE}`,
      `commit ${BRANCH_CHANGE}`,
      `mark :${idx + 1}`,
      ...["author ", "committer ", "encoding "].flatMap((prefix) => info.headers.find((h) => h.startsWith(prefix)) ?? []),
    ].join("\n");

    const treeLines = [
      ...parents.map((p, pi) => `${pi === 0 ? "from" : "merge"} ${p}`),
      `M 040000 ${treeSha} ""`,
      ...stripDirs.map((d) => `D ${quoteFastImportPath(d)}`),
      "",
    ].join("\n");

    return [fastImportData(headerLines, Buffer.from(msg, "latin1")), Buffer.from(treeLines)];
  });

  return { commands, renamed };
}

async function computeShallowBoundary(cloneDir, baseSha, headSha, gitOpts) {
  const skip = await runGit(cloneDir, ["rev-list", "--first-parent", "--max-count=1", `--skip=${SHALLOW_LIMIT}`, baseSha], gitOpts);
  const cutoff = skip.stdout.trim();
  if (skip.code !== 0 || !SHA_RE.test(cutoff)) return "";
  const boundary = await runGit(cloneDir, ["rev-list", "--boundary", headSha, `^${cutoff}`], gitOpts);
  if (boundary.code !== 0) return "";
  return (boundary.stdout.match(/^-.*\n/gm) ?? []).join("").replaceAll("-", "");
}

async function sanitizeCheckedOutTree(cloneDir, headSha, signal) {
  const treeOut = await runGitOrThrow(cloneDir, ["ls-tree", "-r", "-z", headSha], { bytes: true, signal });
  const entries = treeOut.split("\x00").filter(Boolean);

  const safeRemove = async (relLatin1) => {
    const target = path.join(cloneDir, relLatin1);
    const parent = path.dirname(target);
    const resolvedParent = await realpath(parent).catch(() => null);
    if (!resolvedParent || !isSubpath(cloneDir, resolvedParent, true)) {
      throw new SandboxError("Commit contains a path traversing a symlink outside the repository.");
    }
    await rm(target, { recursive: true, force: true, maxRetries: 3 });
  };

  // Check symlinks first, then normal files
  const ordered = [
    ...entries.filter((e) => e.startsWith("120000 ")),
    ...entries.filter((e) => !e.startsWith("120000 ")),
  ];
  for (const entry of ordered) {
    const rel = entry.slice(entry.indexOf("\t") + 1);
    const utf8Rel = Buffer.from(rel, "latin1").toString("utf8");
    const isSymlink = entry.startsWith("120000 ");
    let unsafeSymlink = false;
    if (isSymlink) {
      const targetReal = await realpath(path.join(cloneDir, rel)).catch(() => null);
      unsafeSymlink = !targetReal || !isSubpath(cloneDir, targetReal, false);
    }
    if (STRIP_AGENT_CFG_RE.test(`/${utf8Rel}`) || unsafeSymlink) {
      await safeRemove(rel);
    }
  }

  // Mark removed files skip-worktree so `git status` / `git diff` stay clean
  const deleted = await runGitOrThrow(cloneDir, ["diff-files", "--name-only", "-z"], { bytes: true, signal });
  if (deleted !== "") {
    await runGitOrThrow(cloneDir, ["update-index", "--skip-worktree", "-z", "--stdin"], {
      input: Buffer.from(deleted, "latin1"),
      signal,
    });
  }
}

export async function prepareTimeCapsule({ repoDir, evalDir, base, head, rules = [], tmpRoot, signal }) {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) {
    throw new SandboxError("base and head must each be a full lowercase commit SHA.");
  }
  for (const r of rules) {
    if (!/^[\w.-]+$/.test(r.path)) {
      throw new SandboxError(`Rule file must live at repo root with safe filename: ${r.path}`);
    }
  }

  const commonDir = await findGitCommonDir(repoDir);
  if (!commonDir) throw new SandboxError(`${repoDir} is not a git working tree.`);
  const resolvedRepo = await realpath(repoDir);
  const resolvedEval = path.resolve(repoDir, evalDir);
  const stripDirs = unique(
    [
      DEFAULT_EVAL_DIR,
      ".claude/code-review/eval",
      relativePosix(path.resolve(repoDir), resolvedEval),
      relativePosix(resolvedRepo, resolvedEval),
      relativePosix(resolvedRepo, await realpath(resolvedEval).catch(() => resolvedEval)),
    ].filter((d) => d !== null && d !== ""),
  );

  const realTmp = await realpath(tmpRoot);
  const workParent = await mkdtemp(path.join(realTmp, "capsule-"));

  try {
    const safeRepoName =
      path
        .basename(resolvedRepo)
        .replace(/[^\w.-]+/g, "-")
        .replace(/^[.-]+/, "") || "repo";
    const cloneDir = path.join(workParent, safeRepoName);
    const gitDir = path.join(cloneDir, ".git");
    const tempObjects = path.join(workParent, ".objects");
    const marksFile = path.join(workParent, ".marks");

    await Promise.all([mkdir(cloneDir, { recursive: true }), mkdir(tempObjects, { recursive: true })]);
    await runGitOrThrow(
      cloneDir,
      ["init", "--quiet", "--template=", "--initial-branch=change", `--object-format=${head.length === 64 ? "sha256" : "sha1"}`],
      { env: { GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir }, signal },
    );

    const srcObjectsQuoted = quoteFastImportPath(path.join(commonDir, "objects"));
    const altOpts = { env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: srcObjectsQuoted }, signal };

    const shallowPath = path.join(gitDir, "shallow");
    const existingShallow = normalizeShaLines(await readFile(path.join(commonDir, "shallow"), "utf8").catch(() => ""));
    if (existingShallow) await writeFile(shallowPath, existingShallow);
    const fullShallow = existingShallow + (await computeShallowBoundary(cloneDir, base, head, altOpts));
    if (fullShallow !== existingShallow) await writeFile(shallowPath, fullShallow);

    const [baseHeadCommits, ancestorRes, evalHistRes, rootTreeRes, deepTreeRes] = await Promise.all([
      catCommitsBatch(cloneDir, [base, head], altOpts),
      runGit(cloneDir, ["merge-base", "--is-ancestor", base, head], altOpts),
      runGit(cloneDir, ["rev-list", "--full-history", head, "--", ...stripDirs.map(literalPathspec)], altOpts),
      runGit(cloneDir, ["ls-tree", "-z", base], altOpts),
      runGit(cloneDir, ["-c", "core.quotePath=true", "ls-tree", "-r", "--name-only", base], altOpts),
    ]);

    if (ancestorRes.exitCode === 1) {
      throw new SandboxError(`base ${base} is not an ancestor of head ${head}.`);
    }
    for (const r of [ancestorRes, evalHistRes, rootTreeRes, deepTreeRes]) {
      if (r.code !== 0) throw new SandboxError(`git failed preparing sandbox: ${r.stderr.trim()}`);
    }

    const evalCommits = new Set(evalHistRes.stdout.split("\n").filter(Boolean));
    const { commands: stripCommands, renamed } =
      evalCommits.size === 0
        ? { commands: [], renamed: new Map() }
        : await buildStripCommands(stripDirs, evalCommits, cloneDir, head, altOpts);

    const baseRef = renamed.has(base) ? renamed.get(base) : base;
    const headRef = renamed.has(head) ? renamed.get(head) : head;
    if (baseRef === headRef || headRef == null) {
      throw new SandboxError("base and head hold identical files outside the eval folder; nothing to review.");
    }
    if (baseRef == null) {
      throw new SandboxError(`base ${base} and prior commits hold only the eval folder.`);
    }

    // Delete any historical root/subdir REVIEW.md and root @includes on synthetic origin/main
    const includeNames = parseReviewMdIncludes(rules[0]?.text ?? "");
    const oldRootReviewFiles = rootTreeRes.stdout
      .split("\x00")
      .filter((e) => e && !e.startsWith("040000 "))
      .map((e) => e.slice(e.indexOf("\t") + 1))
      .filter((name) => name.toLowerCase() === "review.md" || includeNames.includes(name));
    const oldSubdirReviewFiles = deepTreeRes.stdout
      .split("\n")
      .filter((line) => /\/review\.md"?$/i.test(line) && !stripDirs.some((d) => line.startsWith(`${d}/`)));
    const oldReviewFiles = unique([...oldRootReviewFiles, ...oldSubdirReviewFiles]);

    const rulesMark = `:${renamed.size + 1}`;
    const needSyntheticRulesCommit = rules.length + oldReviewFiles.length > 0;
    const rulesTarget = needSyntheticRulesCommit ? rulesMark : baseRef;
    const baseCommitter =
      baseHeadCommits[0]?.headers.find((h) => h.startsWith("committer ")) ??
      "committer review-eval <review-eval@local> 0 +0000";

    const importChunks = [...stripCommands];
    if (needSyntheticRulesCommit) {
      importChunks.push(
        fastImportData(
          [`reset ${ORIGIN_MAIN}`, `commit ${ORIGIN_MAIN}`, `mark ${rulesMark}`, baseCommitter].join("\n"),
          Buffer.from("Update REVIEW.md\n"),
        ),
        Buffer.from([`from ${baseRef}`, ...oldReviewFiles.map((f) => `D ${f.startsWith('"') ? f : quoteFastImportPath(f)}`), ""].join("\n")),
        ...rules.map(({ path: p, text }) => fastImportData(`M 100644 inline ${quoteFastImportPath(p)}`, Buffer.from(text))),
      );
    }
    importChunks.push(
      Buffer.from(
        [
          `reset ${BRANCH_CHANGE}`,
          `from ${headRef}`,
          `reset ${ORIGIN_MAIN}`,
          `from ${rulesTarget}`,
          `reset refs/heads/main`,
          `from ${rulesTarget}`,
          "",
        ].join("\n"),
      ),
    );

    const fiRes = await runGit(
      cloneDir,
      ["-c", "core.ignoreCase=false", "fast-import", "--quiet", "--force", "--date-format=raw-permissive", `--export-marks=${marksFile}`],
      {
        input: Buffer.concat(importChunks),
        env: { ...altOpts.env, GIT_OBJECT_DIRECTORY: tempObjects },
        signal,
      },
    );
    if (fiRes.code !== 0) {
      throw new SandboxError(`git fast-import failed: ${fiRes.stderr.trim()}`);
    }

    const marksText = await readFile(marksFile, "utf8");
    const markMap = new Map([...marksText.matchAll(/^(:\d+) ([0-9a-f]+)$/gm)].map(([, m, sha]) => [m, sha]));
    const finalBase = markMap.get(baseRef) ?? baseRef;
    const finalHead = markMap.get(headRef) ?? headRef;
    const finalRulesCommit = markMap.get(rulesTarget) ?? rulesTarget;

    const packOpts = {
      env: {
        GIT_ALTERNATE_OBJECT_DIRECTORIES: [srcObjectsQuoted, quoteFastImportPath(tempObjects)].join(path.delimiter),
      },
      signal,
    };
    const [packRes, diffCheck] = await Promise.all([
      runGit(
        cloneDir,
        ["pack-objects", "--revs", "--quiet", "--window=0", "--delta-base-offset", path.join(gitDir, "objects", "pack", "pack")],
        { ...packOpts, input: `${finalHead}\n${finalRulesCommit}\n` },
      ),
      runGit(cloneDir, ["diff-tree", "--quiet", finalBase, finalHead], packOpts),
    ]);
    if (diffCheck.exitCode === 0) {
      throw new SandboxError("base and head hold identical files outside the eval folder; nothing to review.");
    }
    if (packRes.code !== 0) {
      throw new SandboxError(`git pack-objects failed: ${packRes.stderr.trim()}`);
    }

    // Remove temporary objects and marks — from here on, NO future commits exist in this repo!
    await Promise.all([
      rm(tempObjects, { recursive: true, force: true }),
      rm(marksFile, { force: true }),
      mkdir(path.join(gitDir, "info"), { recursive: true }),
    ]);

    if (fullShallow) {
      const existingCheck = normalizeShaLines(
        await runGitOrThrow(cloneDir, ["cat-file", "--batch-check=%(objectname)"], { input: fullShallow, signal }),
      );
      if (existingCheck) await writeFile(shallowPath, existingCheck);
      else await rm(shallowPath, { force: true });
    }

    await Promise.all([
      writeFile(path.join(gitDir, "info", "attributes"), ATTRIBUTES_DISABLE_FILTERS),
      appendFile(path.join(gitDir, "config"), TRACKING_CONFIG),
    ]);
    await Promise.all([
      runGitOrThrow(cloneDir, ["read-tree", "--reset", "-u", finalHead], { signal }),
      runGitOrThrow(cloneDir, ["symbolic-ref", "refs/remotes/origin/HEAD", ORIGIN_MAIN], { signal }),
    ]);
    await sanitizeCheckedOutTree(cloneDir, finalHead, signal);

    return {
      dir: cloneDir,
      base: finalBase,
      head: finalHead,
      rulesCommit: finalRulesCommit,
      reviewMdCommitted: rules.length > 0,
      dispose: () => rm(workParent, { recursive: true, force: true, maxRetries: 3 }),
    };
  } catch (err) {
    await rm(workParent, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    throw err;
  }
}
