# OPC OS 产品能力地图（PRD Map）

> 维护日期：2026-12-03 · 适用分支：`main` · [返回产品导读](../OPC_OS_PRODUCT_INTENT.md) · [执行协议](execution.md) · [验收记录](verification.md)
>
> 本图谱登记 **统一执行工作台（`#dispatch-hub`）**、**异步需求入队与 Orca 式 CLI 复用**、**开源库内容相关性自动定位**、**Herdr 闭环派发与回执清理** 以及 **多机运维全量发现** 的产品契约、关键实现路径、防回归红线与自动化测试入口。每次新增或迭代工作台能力，均同步更新本表并补齐回归测试。

---

## 一、核心特性总览（Feature Map）

| 编号 | 特性域 | 核心用户价值与行为契约 | 关键代码与路由 | 回归保障测试 |
| :--- | :--- | :--- | :--- | :--- |
| **F1** | **四态看板 UI 与批量管理**（`#dispatch-hub`） | 1. 桌面端（`>800px`）视口锁定：顶栏、`添加任务到待办`、筛选栏与批量栏整体固定，4 列（`Todo` / `Design` / `Working` / `Finish`）各自独立纵向滚动，每列列头与组内工具栏吸顶；支持 `收起对话 ▴` 释放纵向空间；移动端（`<=800px`）自动回退自然滚动且 0 横向溢出。<br>2. 「筛选」下拉面板按项目、来源、优先级、更新时间和排序即时更新看板，按钮标出已启用项数，面板可一键重置。全局搜索和刷新常驻一行。每列支持组内搜索、优先级筛选（`P10` / `P9` / `P7–P8` / `P4–P6` / `P1–P3`）、时间窗口筛选（今天/3天/7天/30天）与排序，角标实时显示 `命中/总数`。<br>3. 单选/列全选（含半选态）、单删、批量删除与批量状态流转（`Todo/Design/Working/Finish`）。<br>4. 每卡显示最后更新日期与 5 档柔和优先级底色；`Finish` 列保留原优先级底色并叠加浅灰半透明蒙层（悬停/选中淡化）；`Finish` 支持折叠归档区（默认隐藏，点开按需拉取）。 | `web/src/ExecutionWorkbench.tsx`<br>`web/src/PipelineTaskDrawer.tsx`<br>`web/src/execution-workbench.css`<br>`DELETE /api/opc/pipeline/tasks/:id`<br>`POST /api/opc/pipeline/tasks/batch-delete`<br>`POST /api/opc/pipeline/tasks/batch-stage`<br>`POST /api/opc/pipeline/tasks/:id/archive`<br>`POST /api/opc/pipeline/tasks/:id/unarchive` | `src/execution-pipeline.test.ts`<br>`src/opc-workbench-regression.test.ts`<br>`scripts/browser-regression.mjs` |
| **F2** | **顶部「添加任务到待办」三模式异步入队**（借鉴 `stablyai/orca`） | 1. 默认单行显示需求输入框、提交和「设置」，支持 ⌘ / Ctrl + Enter 提交。「设置」提供入队方式、项目提示、本地 CLI 执行器和快捷填单。收起录入区会保留草稿和选项。顶部入口只负责**收集需求 → 后台分析拆解与模式解析 → 自动发送到下方 `Todo · 待办池`**，绝不在固定顶栏展开重型会话卡片挤压看板；仅展示最多 1 行 32px 状态条并可一键打开新任务抽屉。<br>2. **`Agent Home 分析入队`（默认）**：`POST /api/opc/intake/submit` 立即返回 `202` 清空输入框，后台异步交由 Agent Home（若 `Super Bot` 忙则自动切空闲的 `OPC 产研与工程部 Bot`）解析项目、优先级、复杂度、风险、推荐队形与验收命令并自动写入 Todo；不可用时无缝降级到本地无头 CLI / 启发式。<br>3. **`本地 CLI 无头分析`（Orca 复用模式）**：以只读 `--permission-mode plan` + `--effort low` + `--json-schema` + 环境变量清洗 + 独立进程组超时强杀直接复用本机订阅 CLI（优先 `claude`，不新开杂乱 Herdr Tab）。<br>4. **`直接加入 Todo`**：毫秒级直入待办池。 | `src/server/intake-agent.ts`<br>`web/src/IntakeChatBar.tsx`<br>`POST /api/opc/intake/submit`<br>`GET /api/opc/intake/jobs`<br>`POST /api/opc/intake/jobs/:id/dismiss` | `src/intake-design.test.ts`<br>`src/opc-workbench-regression.test.ts`<br>`scripts/browser-regression.mjs` |
| **F3** | **开源库内容相关性自动定位工作目录与 Bot 订正**（`TaskRepoMatcher`） | 1. 自动扫描 `~/developer/ai-github`、`~/developer/self-test-grounding` 下自有开源库（`origin` 属于 `magele758`，排除 `-eval-*`/`-fix` 等临时克隆并按 `remoteSlug` 去重，预编译索引与记忆化缓存）并合并内核资产。<br>2. 显式 `cwd` 优先 → 非泛化项目按绑定目录直达 → 泛化/巡检项目（`opc-os` / `default` / `opc-分析与内核-strata` 等）按过滤日报同批清单噪声后的 IDF 内容相关性定位最匹配的开源库目录；仅无特定开源库命中时以 `agent-chatroom` 兜底。<br>3. 详情抽屉提供**全量自有开源库切换下拉框**、`恢复自动定位`、**内联编辑标题/摘要/验收命令**，以及 **Bot 订正摘要与目录**（`POST /api/opc/pipeline/tasks/:id/revise`，复用 Agent Home Bot 与本地无头 CLI 降级）；切换执行者绝不误锁定自动目录为 `手动指定`。<br>4. 工作目录旁的「让 Bot 重新识别」将任务发给 Agent Home，展示已登记的建议目录及依据。支持补充线索；点击「采用此目录」后保存，已派发会话继续使用原目录。 | `src/server/task-repo-matcher.ts`<br>`src/server/execution-pipeline.ts`<br>`src/server/intake-agent.ts`<br>`src/server/herdr-direct-dispatch.ts`<br>`src/server/http.ts`<br>`web/src/PipelineTaskDrawer.tsx`<br>`POST /api/opc/pipeline/tasks/rebind-repos`<br>`POST /api/opc/pipeline/tasks/:id/revise` | `src/task-repo-matcher.test.ts`<br>`src/opc-workbench-regression.test.ts` |
| **F4** | **Herdr 精准派发、按 Coding Agent 目录信任适配、双把关自动合并与回执/Tab 清理闭环** | 1. **Space 精准路由**：`herdr-space-router.ts` 按项目/仓库名称优先匹配 Herdr Space，禁止因旧 `folder` 劫持其他命名空间（如 `bazi-kanban`）；启动新 Tab 后自动聚焦前台。<br>2. **按 Coding Agent 官方目录信任适配（`coding-agent-adapters.ts`）**：严禁篡改状态文件或模拟按键绕过弹窗，全部使用各 CLI 官方文档化参数——`claude` 使用官方 `-p --dangerously-skip-permissions --session-id`（跳过首次目录信任弹窗，且支持 `sendFollowup` 自动 `--resume` 续接）、`agy` 传 `--settings trustedWorkspaces`、`codex` 传 `-c projects."<dir>".trust_level="trusted"` + `--dangerously-bypass-hook-trust`、`cursor-agent` 传 `--trust --workspace <cwd>`、`gemini` 传 `--skip-trust`、`grok` 传 `--sandbox disabled --cwd <cwd>`、`omp` 传 `--cwd=<cwd>`、`pi` 传 `--approve`、`opencode` 传 `[project]`；对遗留/自定义 CLI 触发的信任弹窗则由 `detectWorkspaceTrustPrompt()` 立即标为 `blocked` 并给出明确操作提示。<br>3. **交付与合并策略中心**：全局策略 + 仓库级覆写（`auto_merge` / `auto_merge_push` / `open_pr` / `manual`；`verify_and_audit` / `verify_only`；`autoCleanupHerdrTab` 默认开启），持久化至 PostgreSQL/SQLite。<br>4. **四层反钩子与对象态解析**：① 每任务独立 SHA-256 哈希 Bearer Token 主动回调；② Shell 退出 `process_exited` Trap；③ `hc get --json` 兼容对象态 `status: { app, state }` + `turn` 判断与终端屏幕终态/失败/信任弹窗识别；④ 25s 周期对账（按派发基线 `baseDirtyFiles` 排除原有脏文件）。<br>5. **自动关闭并清理 Herdr Tab**：任务合并完成、回调完成、PR 合入、手动标完成/停止/重派/删除，以及周期对账清扫已结束但 `herdrTabCleaned=false` 的遗留任务时，安全关闭自身独占 Tab（经 `herdr-app ls` 核验绝不误关共享 Tab）。<br>6. 代码交付区展示本次执行目录、失败原因、可编辑的修复指令、实际验收命令和交付动作。完整报告和文件列表按需展开，直接合并与提 PR 分别提示，提交哈希仅在交付确认为合并后标记成功。<br>7. 工作台按 Herdr 桌面标签和 Core 进程清单分别核对工作区。支持打开原会话或仍在的项目空间、关闭本任务会话、通过已保存的 CLI 会话续接，以及在独立 Space 重新派发。任务保留最近 10 次旧工作区及最后输出。Herdr 不可达时会显示状态未知。 | `src/server/coding-agent-adapters.ts`<br>`src/server/herdr-space-router.ts`<br>`src/server/herdr-tab-cleanup.ts`<br>`src/server/herdr-direct-dispatch.ts`<br>`src/server/intake-herdr-cli.ts`<br>`POST /api/opc/pipeline-hooks/tasks/:id/callback`<br>`POST /api/opc/pipeline/tasks/:id/close-tab`<br>`POST /api/opc/pipeline/tasks/:id/apply-closeout` | `src/herdr-direct-dispatch.test.ts`<br>`src/intake-herdr-cli.test.ts`<br>`src/opc-workbench-regression.test.ts` |
| **F5** | **运维部门多机全量服务发现**（`#operations-department`） | 对 `ubuntu1`、`ubuntu2`、`win4090` 执行全量服务探测（systemd、docker 容器、监听端口、Tailscale Serve 路由与 GPU/AI 推理服务），完整归类并展示服务健康状态。 | `src/server/ops-remote-discovery.ts`<br>`src/server/operations-department.ts`<br>`web/src/OperationsDepartment.tsx` | `src/ops-remote-discovery.test.ts` |

---

## 二、防回归红线清单（Regression Guardrails）

以下历史真实故障已全部固化为自动化断言，修改相关代码前必须跑通 `npm run test:workbench-regression`：

1. **禁止 `hc get --json` 把 `status` 对象拼成 `[object Object]`**：`hc` 返回 `{ state: "live", status: { app, state }, turn }`，必须通过 `extractHcStatusState()` 提取 `status.state` 并结合 `turn > 0` 判断回合结束。
2. **禁止已结束任务遗留未关 Herdr Tab**：`reconcileActiveDispatches()` 除巡检活跃任务外，必须持续清扫已处于 `done` / `published` / `archived` 但 `herdrTabCleaned === false` 的独占 Herdr Tab（仅在 `autoCleanupHerdrTab` 开启且不误关共享 Tab 时执行）。
3. **禁止失败/验收未通过的交互终端卡死在 `running`**：当终端已结束回合且屏幕报告验收失败/阻断且未推进主分支提交时，必须同步写入 `delivery.state = "verify_failed"`、`task.status = "failed"` 与对账事件，不能假死在“运行中”。
4. **禁止预存脏文件阻塞新提交自动完成**：派发时记录 `baseDirtyFiles`，只把本次新增脏文件计入阻塞项；仓库已有未提交改动但本次已规范提交并推进 `HEAD` 时，正常识别合并完成并清场。
5. **禁止 Herdr Space 路由被过期 `folder` 劫持**：`resolveProjectHerdrSpace()` 必须按空间名称优先匹配，绝不把 `agent-chatroom` 塞进同名目录过期但名称为 `bazi-kanban` 的空间。
6. **禁止全量 Todo 盲目落入 `agent-chatroom`**：泛化项目（`opc-os` / `default`）必须走 `TaskRepoMatcher` 按内容相关性匹配自有开源库，`agent-chatroom` 仅作兜底；已绑定具体开源库或用户手动指定的 `cwd` 不被覆盖。
7. **禁止顶部「添加任务到待办」反向膨胀成执行面板**：顶部入口只允许极简单行状态条，任务必须异步进入下方 `Todo · 待办池` 列表；本地 CLI 无头模式必须强制只读 Plan + 低推理预算 + 独立进程组清理，不新开 Herdr Tab。
8. **禁止不同 Coding Agent 进入新目录时反复卡死在首次信任弹窗**：所有 9 款 Coding Agent 统一经 `src/server/coding-agent-adapters.ts` 按官方参数适配（`claude` 用 `-p --session-id` / `--resume`，`agy` 用 `--settings trustedWorkspaces`，`codex` 用 `-c projects."<dir>".trust_level="trusted"`，`cursor-agent` 用 `--trust --workspace`，`gemini` 用 `--skip-trust`，`grok` 用 `--sandbox disabled --cwd`，`omp` 用 `--cwd=`，`pi` 用 `--approve`，`opencode` 传目录位置参数）；禁止写 `~/.claude.json` 或发送 `--force`/模拟按键绕过安全弹窗；若遗留终端命中信任弹窗则立即可见标为 `blocked`。

---

## 三、一键回归命令

```sh
# 1. 工作台核心特性全量回归（F1–F5，< 3 秒）
npm run test:workbench-regression

# 2. 类型检查与前端构建
npm run typecheck && npm run build

# 3. 存量 Todo 开源库目录预览 / 一键订正（需本机服务运行）
# POST /api/opc/pipeline/tasks/rebind-repos { "dryRun": true }
# POST /api/opc/pipeline/tasks/rebind-repos { "dryRun": false }
```
