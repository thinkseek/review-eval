# review-eval

> Model-agnostic, hermetic code review evaluation builder & runner — turn past bug-introducing PRs into statistically rigorous evals for `REVIEW.md` tuning.

独立、模型无关的代码审查评测引擎与配套 Skill，围绕「历史 Bug PR 反查 → 防穿越时空胶囊沙箱 → 多轮并发评审 & 严格根因 Judge → 留出盲测集 + 方差显著性检验」构建完整闭环。默认以 **`herdr`** 作为隔离并发运行层，自动复用本机已登录的 CLI 订阅（`Codex` / `AgY` / `Hermes` / `Claude Code` / `Gemini CLI`）与 API Key，零厂商锁死（也支持脱离 `herdr` 直接以 `--backend codex|agy|claude|hermes|openai|cmd` 运行）。

## 安装

需要 `Node.js >= 22` 与 `git`（可选安装 [herdr](https://herdr.dev) 以获得隔离并发面板与实时旁观能力）：

```bash
git clone https://github.com/thinkseek/review-eval.git
cd review-eval
npm install
npm link
review-eval doctor
```

## 核心能力

1. **Git 缺陷反查 & 对照组配对 (`find`)**
   - 扫描主线 `--first-parent` 历史，自动识别 Revert 与 Fix 提交，通过 `Revert` 标题/正文、`#PR`/SHA 引用、`git diff -U0` + `git blame --porcelain -w` 反查引入 Bug 的源 PR。
   - `--controls-for <ref>` 自动为每个 Bug PR 配对同量级（`|log(lines/bug_lines)|`）、同时间段、合入 ≥30 天且后续 0 改动的健康对照 PR，用来量化 **Noise（误报率）**。
2. **防穿越 + 防作弊“时空胶囊”沙箱 (`sandbox.js`)**
   - 每次评审在临时目录新建隔离 Git 仓库，用 `git fast-import` 擦除历史中的评测集目录（`.review-eval/`、`.claude/code-review/eval/`），用 `git pack-objects --revs` **物理裁断 `head` 之后的全部未来提交**。
   - 自动将当前工作区未提交的根 `REVIEW.md`（含 `@include` 文件）合成提交注入到沙箱的 `origin/main`，同时剥离 `.claude`/`.codex`/`.herdr` 钩子配置与越界软链。
3. **`herdr` 默认执行引擎 + 本地订阅/API Key 自动复用 (`backends.js`)**
   - 默认在独立隔离会话 `herdr --session review-eval` 中为每条评审创建带标签的 workspace/pane，可用 `herdr session attach review-eval` 实时旁观并发评审，跑完自动清理且绝不干扰现有 Herdr 会话。
   - `agent: auto` 自动探测并复用本机已登录订阅与 API Key（按序：`codex` 订阅 → `agy` Antigravity 订阅 → `hermes` OAuth/API 池 → `claude` Claude Code 订阅/`ANTHROPIC_API_KEY` → `gemini` 订阅 → `openai` 兼容 API Key），且在 `agent: auto` 模式下若首个订阅在启动阶段遇到鉴权/封禁/配额耗尽（0 条评审完成前），会自动把整场 Run 切换到下一个健康订阅（单场 Run 内严格锁定同一订阅，保证得分可比性）。也可通过 `--agent codex|agy|hermes|claude|gemini|openai` 或 `config.yaml` 手动指定。
4. **严格双模式 LLM Judge & 统计显著性引擎 (`scoring.js`)**
   - Bug PR 判分要求**指出缺陷且命中根因**；Healthy PR 自动复用人类 `label` 标注（`real` / `not_worth_raising`）。
   - 多数投票（`> reps/2`）+ **95% Wilson Score 置信区间** + **≥20 Bug PR 自动 1/3 永久留出盲测集（`split: test`）** + 经验组内方差检验（**`more than chance`** vs **`within chance`**）。

## 快速开始

```bash
# 1. 检查本机自动探测到的 Herdr / CLI 订阅 / API Key
review-eval doctor

# 2. 在目标 Git 仓库中挖掘历史 Bug PR 线索
cd /path/to/your-repo
review-eval find --limit 10
review-eval find --trace <fix-pr-or-sha>
review-eval find --resolve <bug-pr-or-sha>
review-eval find --controls-for <bug-pr-or-sha>

# 3. 初始化评测集并写入确认后的 cases
review-eval init --add-cases - <<'EOF'
cases:
  - name: pr-123
    base: <full-40-char-base-sha>
    head: <full-40-char-head-sha>
    expected_findings:
      - file: src/foo.ts
        line: 42
        severity: important
        summary: "What breaks and why."
        failure_scenario: "Concrete input -> wrong result."
    source: fixed in PR 130
  - name: pr-120
    base: <full-40-char-base-sha>
    head: <full-40-char-head-sha>
    expected_findings: []
    source: control for pr-123
EOF

# 4. 运行评测（默认走 herdr + 自动复用本机订阅/Key；支持 --sample / --continue / --max-cost）
review-eval run --sample 6

# 5. 查看分数、单条详情、标注健康 PR 额外评论、对比 REVIEW.md 改动显著性
review-eval show
review-eval show pr-123
review-eval show --extras
review-eval label real <comment-id>
review-eval show --compare
review-eval show --history
```

## 挂载配套 Agent Skill

将 [`skill/SKILL.md`](./skill/SKILL.md) 软链或复制到你使用的 Agent Skill 目录（如 `~/.agents/skills/review-eval/SKILL.md`、`~/.codex/skills/review-eval/SKILL.md`、`~/.hermes/skills/review-eval/SKILL.md`），即可在任意仓库中交互式引导完成建集、评测与 `REVIEW.md` 调优闭环。

## 测试

```bash
npm test
```
