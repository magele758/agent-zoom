# Skill / Harness 演化原因账本（Google SIM 四元组规范）

> 借鉴 Google Research **Self-Improvement Memory (SIM, arXiv:2611.18856)**：静态的 `scripts/`、`skills/`、`hooks/` 与 `AGENTS.md` 只记录了“最终改成了什么”，一旦更换基座模型或多人/多 Agent 连续迭代，就极易丢失“当时为了解决什么故障、基于什么假设而改”，进而引发规则静默失效或互相冲突。

本仓库以 Git 托管的 JSONL 账本 [`docs/harness/evolution-ledger.jsonl`](./evolution-ledger.jsonl) 作为离线真相源，同时在 OPC OS 后端提供 `/api/opc/evolution-ledger` 持久化存储与检索/冲突检测接口。

## 1. 受治理路径范围

凡修改以下任一受治理 Skill / Harness / 规则文件（不含代码测试文件 `*.test.<ext>`、`*.spec.<ext>` 与 `__tests__/*.<ext>`，其中 `<ext>` 为 `ts`/`tsx`/`mts`/`cts`/`js`/`jsx`/`mjs`/`cjs`/`py`/`sh`/`go`/`rs`，也不含 `docs/harness/evolution-ledger.jsonl` 与 `docs/harness/EVOLUTION_LEDGER.md` 自身；非代码 `.md`/`.yaml` 等规则文件不豁免），均须同步在演化原因账本中登记或更新对应 SIM 条目：

- `scripts/**`
- `skills/**`、`.cursor/skills/**`、`.claude/skills/**`、`.agents/skills/**`
- `hooks/**`
- `AGENTS.md` / `**/AGENTS.md`、`CLAUDE.md` / `**/CLAUDE.md`、`SKILL.md` / `**/SKILL.md`

## 2. Google SIM 四元组 + 故障用例字段

每条演化记录必须包含：

| 字段 | 对应 SIM 要素 | 说明 |
| --- | --- | --- |
| `problemCluster` + `problemDescription` | **1. 问题描述** | 缺陷聚簇标签（如 `stop-hook-pending-events`）+ 触发问题的具体现象 |
| `rationale` | **2. 修改动机** | 为何提出该改动、依赖的前提假设与替代方案取舍 |
| `predictedOutcome` | **3. 预期结果** | 改动后期望出现的行为变化或边界保障 |
| `observedOutcome` | **4. 实测变化** | 验证命令或基准套件的真实测量结果（未验证前为 `null`，会触发提醒） |
| `failureCase` | **触发故障用例** | `{ title, failureTrace, reproCommand?, exitCode?, sourceRef? }`，保留可复现证据锚点 |
| `evalContext` | **评测上下文** | `{ model, provider?, benchmarkOrSuite?, verifyCommand?, commitSha?, verifiedAt? }` |
| `ruleKey` & `supersedes` | **规则标识与演化链** | 同 `ruleKey` 的新规则须显式 `supersedes` 旧条目，防止并行矛盾规则悄悄并存 |
| `modelValidations` | **跨模型复验记录** | 切换基座模型后补录 `pass` / `fail` / `degraded`，退化条目自动转 `needs_revalidation` |

## 3. 标准操作闭环（CLI）

### ① 修改前：先检索历史演化原因（禁止盲改）

```bash
npm run evolution-ledger -- query --path scripts/workflow-cli-agent.mjs
npm run evolution-ledger -- conflicts --target-model "gpt-6.2"
```

### ② 修改时：同步登记 SIM 四元组与故障用例

```bash
npm run evolution-ledger -- record \
  --target-kind harness_script \
  --path scripts/workflow-cli-agent.mjs \
  --rule-key harness.cli-agent.stderr-tail \
  --cluster truncated-stderr-timeout \
  --problem "子进程超时退出时 stderr 被截断导致上游无法定位报错行" \
  --rationale "保留末尾 4KB stderr 与真实 exit_code，供上游按错误指纹决定是否切 Runner" \
  --predicted "超时场景下错误指纹稳定命中且不再误判为网络抖动" \
  --observed "workflow-cli-agent.test.mjs 新增超时断言 12/12 通过" \
  --failure-title "timeout 场景 stderr 为空" \
  --failure-trace "Command exited with code 124; stderr=''" \
  --repro "npx tsx --test scripts/workflow-cli-agent.test.mjs" \
  --exit-code 124 \
  --model "gemini-4-neon" \
  --verify "npx tsx --test scripts/workflow-cli-agent.test.mjs"
```

若本条改动替换某条旧规则，追加 `--supersedes <old_id>`；旧条目将自动从 `active` 转为 `superseded`。

### ③ 实测补录与换模型复验

```bash
# 补录实测变化（SIM #4）
npm run evolution-ledger -- outcome <entry_id> --observed "typecheck + 18 项单测全部通过" --commit <sha>

# 切换模型后登记复验结果（fail/degraded 会自动将条目标记为 needs_revalidation）
npm run evolution-ledger -- validate <entry_id> \
  --model "claude-opus-5-5" \
  --status pass \
  --observed "在 Claude Opus 5.5 上复跑原故障用例全部通过，无规则退化"
```

### ④ 提交前 / CI 门禁校验（失败返回 exit code 2）

```bash
# 本地提交前（Pre-commit）：检查暂存区所有受治理 Skill/Harness 文件变更是否已同步登记账本条目
npm run evolution-ledger -- check-diff --staged --strict

# CI / PR 流水线：自动解析与目标分支（如 origin/main）的 merge-base，仅校验当前分支变更
# 注：CI checkout 需配置 fetch-depth: 0（完整历史），若缺少共同祖先门禁会显式报错而不静默回退
npm run evolution-ledger -- check-diff --base origin/main --strict

# 检查并行规则冲突及指定目标模型的跨模型漂移
npm run evolution-ledger -- conflicts --strict --target-model "gemini-4-neon"
```

## 4. OPC OS HTTP API

服务启动后同步提供 REST 接口（需本地会话 Cookie 或 `Authorization: Bearer $WORKFLOW_SUBMIT_TOKEN`）：

- `GET /api/opc/evolution-ledger` — 按 `path`、`ruleKey`、`cluster`、`model`、`status`、`targetKind`、`q`、`targetModel` 检索账本与冲突摘要
- `GET /api/opc/evolution-ledger/conflicts` — 运行冲突与跨模型漂移诊断
- `GET /api/opc/evolution-ledger/:id` — 查看单条记录及 `supersedes` / `supersededBy` 演化链
- `POST /api/opc/evolution-ledger` — 写入 SIM 四元组条目（支持按 `id` 幂等与 DAG 环路校验）
- `PATCH /api/opc/evolution-ledger/:id/outcome` — 补录实测变化
- `POST /api/opc/evolution-ledger/:id/validations` — 追加跨模型复验结果
- `POST /api/opc/evolution-ledger/check-diff` — 校验变更路径列表的账本覆盖度
- `POST /api/opc/evolution-ledger/sync-file` — 与仓库 `docs/harness/evolution-ledger.jsonl` 双向同步（`import` / `export` / `both`）
