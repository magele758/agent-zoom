# Orca Coding-Agent 记忆与身份架构深度研究及融合路线图

> 状态：研究沉淀（不含代码改造）。证据基线：本机 Orca `1.4.287` 安装包（`/Applications/Orca.app/Contents/Resources/orcad-template/`）静态追踪 + `ppeng-agent-core` HEAD `9cc2a68c`。
> 方法边界：只做静态追踪与目录元数据核对；未读取任何本地 bot 文件内容/凭据，未运行改写记忆的命令，**未做运行态能力实验**。凡"未验证"处均不得当作结论使用。
> 对应结构化待办：`research:orca-memory-identity:p0` / `:p1` / `:p2`（由 `src/server/orca-research-backlog.ts` 幂等写入）。

## 0. 摘要

1. Orca 把"我是谁"拆成三个互不替代的机制：**用户可编辑人格**（`SOUL.md`）、**宿主受控契约**（`AGENTS.md` / bot 目录 `CLAUDE.md` / `bot.json`）、**跨宿主会话身份**（`agent-identity-worker` SQLite）。目前没有一个统一对象同时定义三者。
2. Orca 的记忆是"小索引 + 按需详情"：`MEMORY.md` 单行事实（带日期与可选 provenance，启动读前 200 行）+ `memory/<topic>.md`；在结构化 `turnEnded` 做基线对账防误删，显式 `forget` 同步擦除，另有 90 天审计撤销链。
3. `ppeng-agent-core` 已具备更强的结构化底座（五层 `AgentMemoryStore`、scope 隔离、`deletion-suppression`、用户侧记忆附录保 Prompt Cache）。**可借鉴的是"可见性与回执"，不是文件同步协议。**
4. 结论：**暂缓改写核心记忆同步与系统前缀**，先落地 OPC-OS 只读视图（P0），其余拆成受能力评估门禁保护的课题（P1/P2）。

## 1. 身份层深度拆解

### 1.1 三类文件的职责分离

| 文件 | 属主 | 内容 | 写入策略 | 是否承担授权 |
| --- | --- | --- | --- | --- |
| `SOUL.md` | 用户（owner） | 风格、长期偏好、人格 | 以独占创建写入默认值，已有文件保留；生成说明要求仅按 owner 请求修改；名称冲突时取宿主名称 | 否 |
| `AGENTS.md` | 宿主 | 宿主生成的行为/环境契约 | `r3h` 生成；`Dnr` 在已追踪的创建与有条件更新路径比较内容并回写差异 | 否（说明性） |
| `CLAUDE.md`（bot 目录） | 宿主 | 仅含 `@AGENTS.md`，让 Claude 读取同一份契约 | 同上 | 否 |
| `bot.json` | 宿主 | bot ID、名称、agent、头像等 metadata 投影 | 同上 | 否 |

要点与限制：

- "宿主生成"是**写入归属约定**；现有证据只支持生命周期重建，**未验证** ACL 强制只读或后台持续覆盖。
- Claude 另有一份同名 `CLAUDE.md`：隔离 profile home 的 setup 分支导入 `@~/.claude/CLAUDE.md`，属用户配置层；bot 目录的 `CLAUDE.md` 才导入 `@AGENTS.md`。二者不可混淆。
- 启示：人格文案可独立编辑与展示来源，但授权（owner、tenant、工具、共享范围）必须留在结构化策略里。

### 1.2 Canonical Session 映射（`agent-identity-worker`）

- 独立 worker 用 SQLite 两张表持久化：`identities`（Orca canonical 会话）与 `provider_links`（provider 会话映射）。
- 记录维度：执行宿主、WSL distro、agent、provider session ID。
- 调用面：`identify` / `has` / `providerKeyOf` / `idsOfProviderSession`；canonical ID 附到状态与观察记录。
- 启示：跨 CLI、跨宿主关联时，外部 ID 必须以 **宿主 + provider** 维度消歧，产品侧只引用 canonical ID。这与 OPC-OS 现有 `cli-ledger:<sessionId>` / `herdr:<addr>` 作为 `sourceRef` 的做法同向，但 OPC-OS 目前没有 provider 维度的统一映射表。

### 1.3 多 CLI Profile 目录隔离

| CLI | 已观察机制 | 未验证 |
| --- | --- | --- |
| Claude | wrapper 区分选中 profile 指针、显式 `CLAUDE_CONFIG_DIR`、Orca 注入继承值、用户配置、回归默认；本机与 WSL 均有 profile home 构造路径 | 实际选中值、全 provider 优先级 |
| Codex | 处理显式 `CODEX_HOME`、`ORCA_CODEX_HOME`、默认 home、shell 启动配置；WSL 分支传递运行时路径 | 同上 |
| OMP | 声明 `PI_CODING_AGENT_DIR`，默认 `~/.omp/agent` | 同上 |

### 1.4 系统指令物化适配器

`wGi` 委托 provider adapter 物化指令，传输方式因 CLI 而异：

| CLI | 物化方式 |
| --- | --- |
| Kimi | `.kimi-code/AGENTS.md` |
| Qwen Code | `QWEN.md` |
| Auggie / OMP | `--append-system-prompt=<file>` |
| Droid | `--append-system-prompt-file <file>` |
| Codex | `developerInstructions` |
| Antigravity / OpenCode 系 | 会话 metadata 与配置处理（附近代码，未逐条追通） |

启示：共享"指令内容 + 来源标记"，传输交给 adapter；不同 CLI 指令优先级须按各自启动链分别验证。OMP 扩展的 `ORCA_OMP_PREFILL` 只证明编辑器预填与遥测，不能当作记忆对账证据；Claude/Codex 本地 hooks 未追通至记忆对账。

## 2. 记忆层深度拆解

### 2.1 入口索引与渐进披露

- 根 `MEMORY.md` 行格式：`- YYYY-MM-DD <fact>`，可附 ` · from: <provenance>`；解析层拆出日期、事实、来源，插入有去重路径。
- 启动最多读取前 **200 个物理行**作为参考笔记（预算）；主题详情放 `memory/<topic>.md`，启动指引建议按有区分度的关键词查找、需要时再打开 → **渐进披露**。
- 日期仅便于人读：已查路径没有独立日期索引或向量召回。

### 2.2 回合结束回执（`turnEnded`）

- 结构化会话在 `launched` / `launchUpdate` / `plan` / `turnEnded` 阶段跟踪并披露变化。
- 主题扫描：排序后最多 100 个 `memory/` 顶层 Markdown 取指纹；约 20,000 字节内保留文本供 diff；小 diff 约 20 行、通知约 3,000 字符；新文件/大改动可只报路径；**不递归**至 `memory/journal/`。
- 这些是回执的显示上限，与启动 200 行预算用途不同。

### 2.3 基线对账与误删恢复（`hSa` / `oPm`）

- 触发点：已验证的仅 **结构化 `turnEnded`**。
- `hSa` 按 bot 维护基线并串行化变更；`oPm` 对照当前文件与基线：补回丢失的已解析事实、规范化新增条目、补 provenance，有条件替换最多重试 3 次。
- **未证实**：任意时刻文件监听即时恢复、未入基线条目也能恢复、所有 CLI 均进入该对账。

### 2.4 显式 forget 的同步擦除

- `orca bot memory forget --fact "<fact text>" [--bot <name>] [--json]` → `bots.memory.forget` → 服务端解析 bot 与调用者 → `hSa.forget` 串行处理，**同时更新根文件与基线**，返回 `{ forgot: boolean }`。
- 匹配规则：规范化空白后的已解析事实精确匹配；未见模糊或大小写不敏感匹配。
- 擦除范围仅为活动根索引；主题文件、归档、会话历史不同步清除，history 可保留移除记录。**若产品要承诺"隐私擦除"，必须单独定义范围与保留期。**

### 2.5 审计历史、归档与 SQLite

- 撤销/变更历史：daemon 数据根下 per-bot `bot-memory-history/<encoded bot ID>.json`，90 天截止，含位置与来源；撤销前检查后续历史；脱敏记录可标记不可撤销。
- 归档：完成/取消的 Item 可写入按月 `memory/journal/YYYY-MM.md`（条件替换 + item/date 去重）。Tidy-up 约 60 行为整理目标；pilot 的 `merge` / `retire` / `demote` 可涉及归档迁移（实际开关未验证）。
- SQLite：持久化 canonical identity 与工作状态（`items`、`item_events`、`item_links`、`item_waiting_asks`、`bot_work`）；**未见 standing facts 表或 FTS**。

## 3. 与 ppeng-agent-core / OPC-OS 的逐项对照

| 维度 | Orca | ppeng-agent-core | OPC-OS（本仓） | 结论 |
| --- | --- | --- | --- | --- |
| 人格 vs 权限 | `SOUL.md` 人格；契约由宿主生成 | `BotPrincipal`（用户 + 可选 tenant）、工具 allowlist、shared-memory scope 各自约束 | 角色 bot / 能力身份（`capability-identity.ts`、`role-bots.ts`） | 人格可独立编辑，授权保持结构化（P1） |
| 会话身份 | identity worker SQLite 映射 | session 作用域按 `session_id` 隔离 | `cli-ledger:` / `herdr:` sourceRef 绑定 | 可借鉴 provider 维度消歧；暂无必要引入新库 |
| 存储与作用域 | Markdown 为主，无 standing facts 表 | `agent` / `session` / `dual` 后端；SQLite 带 scope/namespace/key/owner/revision；五层 `AgentMemoryStore` | 以任务、日志与项目记忆为主 | ppeng 结构化底座更强，不退化为文件 |
| 索引与披露 | `MEMORY.md` 前 200 行 + `memory/<topic>.md` | Recall 组装 profile、语义/核心记忆、working rows、工作文件匹配，含去重、scope 过滤、混合排序 | 无统一只读记忆视图 | **P0 视图**：把渐进披露体现在人看的界面，不动模型输入 |
| 提示词位置 | 指令经 adapter 物化 | 稳定 system prefix（identity/repo/workspace/mode）；`prompt-builder.ts` 的 `buildMemoryAppendix` 把召回放**用户侧附录**以保 Prompt Cache | — | 可变记忆/高频人格更新不得进稳定前缀，须实测（P2） |
| 删除语义 | forget 擦根文件 + 基线；history 可保留 | `deletion-suppression.ts`：`deleteAndSuppress` 保留 scoped 规范化 `user_deleted` 抑制记录，`set` 检查抑制，`restoreSuppression` 恢复；过期/驱逐 TTL 不同 | — | ppeng 已优于 Orca；导入/回放/重试不得绕过 suppression |
| 误删恢复 | `turnEnded` 基线对账 | `memory-turn-end.ts` 回合末处理（未做对账等价性验证） | — | 仅在引入文件编辑时才需要基线对账（P2） |
| 工作日志 | `memory/journal/YYYY-MM.md` 归档 | `session/working-log.ts` 提供用户侧 fallback | `company-journal.ts` | 概念对应，无需新增 |
| 审计/撤销 | 90 天 `bot-memory-history` | 抑制记录可恢复；撤销与擦除需分别定义 | 变更回执（待建） | P0 回执先展示计数与受权链接 |
| 控制台 i18n | CLI 与 UI 文案 | `apps/web-console/lib/i18n/messages/{en,zh}/memory.ts` 已含作用域、增删文案 | Lab 中英双语 | 复用既有词汇；Lab 入口/API/locale 矩阵待追踪（P1） |

ppeng-agent-core 源码锚点（相对 `packages/core/src/`）：`bots/bot-identity.ts:5`、`bots/bot-policy.ts:16`、`bots/shared-memory-port.ts:15`、`memory/memory-backend.ts:2`、`memory/session-memory-bridge.ts`、`memory/bot-memory-scope.ts`、`memory/store.ts`、`memory/deletion-suppression.ts:37`、`memory/memory-recall.ts`、`memory/memory-hybrid.ts`、`memory/memory-turn-end.ts`、`session/working-log.ts`、`model/prompt-builder.ts`。`STABLE_SYSTEM_VERSION` 仅是 trace metadata，不进入 cache key。

## 4. 评估结论：为什么暂缓大改

直接改写 `ppeng-agent-core` 核心记忆同步与系统前缀，改动面与风险过大：

1. **多层 Scope 隔离**：`agent` / `session` / `dual` 后端与 scope、namespace、owner、revision 维度；Markdown 同步若按"事实文本 + 日期"建身份，会让同名事实/同日期/跨 scope 记录串号。
2. **Prompt Cache 命中率**：把可变记忆或高频人格更新放入稳定前缀会破坏前缀复用，收益与损失必须用冷/热 cache 实测，不可凭推断。
3. **Lab UI 中英双语 i18n**：新增操作（移除/恢复/保留范围）需完整 locale 矩阵、权限、确认文案与无障碍标签。
4. **真实模型 A/B 能力评估风险**：涉及核心 Agent 能力的改动受 `ppeng-agent-core` 门禁约束，仅单测通过不得收尾合入或发布；本次研究**未执行**任何能力评估。
5. **正确性风险彼此独立**：可编辑 Markdown 同步、跨 CLI profile 解析、prompt 位置调整应各自验证，不宜捆绑为一次大改。

策略：**先研究沉淀 → 拆成受能力评估门禁保护的结构化待办 → 人工批准后再进入实现**。

## 5. 路线图（P0 / P1 / P2）

| 阶段 | sourceRef | 项目 | 课题 | 交付与验收 |
| --- | --- | --- | --- | --- |
| P0 | `research:orca-memory-identity:p0` | OPC-OS（`agent-chatroom`） | 带日期只读记忆视图与变更回执 | 从已有授权数据渲染有上限的日期/来源/scope/事实摘要与详情入口；回执优先显示计数与受权链接；仅在调用者有权限时展示正文。验收：空态、长条目、同名跨 scope、防越权、生成视图前后模型请求布局一致 |
| P1 | `research:orca-memory-identity:p1` | `ppeng-agent-core` | `SOUL.md` 人格与宿主契约分离及跨 CLI Profile 适配 | 定义 persona 字段写入权、版本、生效时点与显示名冲突行为；先选一个 adapter 再扩矩阵（本机/WSL、显式 home、默认 home、恢复 session）；profile 诊断仅公开来源类型。验收：变更前后 tenant、owner、工具权限、shared-memory scope 不变 |
| P2 | `research:orca-memory-identity:p2` | `ppeng-agent-core` | 渐进式记忆索引对账与 Prompt Cache / Live A/B 能力评估实验 | 控制组 + 单变量实验组；固定 provider/model、任务集、工具授权、数据快照；测冷/热 cache read/write token、成本、延迟、成功率、相关事实召回、过期事实干扰、删除后复现、跨 scope 泄漏；scope 泄漏与删除后复现视为契约失败；双向文件编辑仅在外部需求明确时再立项 |

### 5.1 待办的门禁约束（由 `ensureOrcaResearchBacklogTasks` 固化）

- 三项均 `metadata.pipeline.autoQueue = false`，状态 `todo`，停留待审/设计评估态，**未经人工批准不得被夜间调度器入队**。
- P1/P2：`project: 'ppeng-agent-core'`、`complexity: 'complex'`、`riskTier: 'high'`，描述内置能力评估不降级说明：
  - `node scripts/build-workspace.mjs && node scripts/ci/core-unit.mjs`
  - `node scripts/agent-eval/runner.mjs --mode fast --exit-on-fail --out <外部目录>`
  - 收尾/发布前 `hflow rules check --repo <repo_path> --stage closeout|release`（可加 `--produce`），真实能力评估不得降级
  - 修改 `packages/agent-loop` 须同步 `skills/agent-loop/SKILL.md`；不得触碰冻结 floor 文件
- 写入幂等：以 `sourceRef` 去重（含已归档任务），重复调用不会新建。
- 默认启动时跳过播种。仅在非演示模式下设置 `OPC_SEED_ORCA_BACKLOG=1` 才会在启动时播种，也可通过 `POST /api/opc/pipeline/research/orca-backlog/seed` 手动播种。

## 6. 非目标与未决问题

- 非目标：本次不修改 `ppeng-agent-core`、不引入 Markdown 双向同步、不调整 system prefix。
- 未决：Orca 各 CLI 实际 profile 选中值与优先级；Claude/Codex hooks 与记忆对账的关系；Tidy-up/pilot 的本地开关；Lab 页面到 API 的完整调用链。
- 运行态证据（A/B、cache 命中率、延迟）全部缺失，须由 P2 补齐后才能对"是否值得改前缀"下结论。
