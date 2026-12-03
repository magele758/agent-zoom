# 只读调研：指派给 Super Bot 之后，他有没有去解决问题

结论：**成立**。

OPC OS 每 10 分钟把仍为 `pending` 的巡检审批单送给 Super Bot，合同只要求回一个 JSON verdict。Super Bot 把 Agent Home 审查单标成 `completed`，verdict 一律是 `escalate`。这条分支只写仲裁日志，不改审批单、不重排失败任务、不改产品代码、不派五个部门 bot。六项失败任务到复核时仍是 `failed`。完成的是审查单，不是那 6 个失败项。

复核时间：2026-11-25。只读 GET `http://127.0.0.1:37070/api/bot-work/tasks?limit=100`，以及只读 sqlite `data/zoom-local/chatroom.db`（本机 OPC 进程 `scripts/zoom-local.mjs` 打开的库）。`127.0.0.1:8791` 是兼容代理，其默认库 `data/chatroom.db` 不是这份现场。决策 HTTP 无 cookie 返回 401，未创建会话。

## 线索复核

- Agent Home UI `127.0.0.1:23000` 不提供 `/api/bot-work`。daemon `127.0.0.1:37070` 提供该接口。与线索一致。
- 首页 102 条任务里，47 条命中 `dec_67f143d8ad6149` 或标题「任务巡检告警」。全部 `status=completed`。requester=target=`super-bot`。最新一条 result 的 verdict=`escalate`。与线索一致。
- 决策包本身仍是 `pending`，不是 `completed`。线索里的 `status=completed` 指的是 Agent Home 任务，不是审批单。
- 六项失败任务仍在，状态都是 `failed`，`snoozed_until` 为空。与线索一致。
- 10 分钟调度、通用 prompt、`escalate` 不摘掉 pending、不派部门 bot：与代码一致，见下文行号。

## 证据

### 审批单（仍待拍板）

表 `opc_decision_packets`，id `dec_67f143d8ad6149`：

| 字段 | 值 |
| --- | --- |
| status | `pending` |
| domain / kind | `product` / `patrol_alert` |
| title | 任务巡检告警：0 项滞留 · 6 项失败 |
| recommended_option_id | `requeue` |
| chosen_option_id | 空 |
| decided_by | 空 |
| auto_approved | 0 |
| created_at = updated_at | `2026-11-25T04:33:27.270Z` |
| decided_at | 空 |

47 次审查之后 `updated_at` 没有变。同表另有历史单：`dec_ffaf85e553f645` 已由「本机」批准 `requeue`；`dec_608d34d1ee9b4b` 已被 `bot:arbitrator` 标为 `superseded`。本单没有走上这两条路。

### 六项失败任务（仍失败）

表 `opc_planning_tasks`，复核时全部 `status=failed`，`snoozed_until` 为空，更新时间都在本审批单创建之前：

| id | project | updated_at |
| --- | --- | --- |
| `tsk_ce5e36301a09` | Context Graph/context-graph | `2026-11-24T15:31:05.558Z` |
| `tsk_24352fb42d58` | opc-gtm-kit | `2026-11-24T15:31:05.493Z` |
| `tsk_2d15a090588d` | opc-commerce-kit | `2026-11-24T15:31:05.487Z` |
| `tsk_331b53fa3325` | Context Graph/context-graph | `2026-11-24T15:25:01.096Z` |
| `epc_16d6311b0139` | Context Graph/context-graph | `2026-11-24T15:21:00.999Z` |
| `epc_19eff664b056` | Password One/password-one | `2026-11-24T15:20:49.427Z` |

### 仲裁日志（47 次 escalate，0 次执行）

表 `opc_bot_arbitration_log`，`target_id=dec_67f143d8ad6149`：

- 47 行，verdict 全部 `escalate`，`executed=0`，`escalated=1`，门禁全部 `bot_escalated`。
- 首条 `2026-11-25T04:39:41.428Z`，末条 `2026-11-25T12:02:44.128Z`。间隔中位数 10.0 分钟。
- 有 5 段偏离 8–12 分钟：`06:04:11` 与 `06:04:39` 连打两下，以及 `09:25:40`。其余贴着 10 分钟调度。
- 最新一行：`arb_b8e248bf1d8a4f`，actor `bot:super-bot`，bot_id `super-bot`，bot_task_id `btask_3a965dcd7c5e418b93c159a48e095269`，mode `full_delegated`，created_at `2026-11-25T12:02:44.128Z`。
- reason：「6 项任务均标为失败，本次送审仍未附逐项运行记录。批量重排或归档缺少依据，统一暂缓 7 天可能延误两项 Context Graph P0 的核查。」
- next_step：请负责人逐项核对 `tsk_ce5e36301a09`、`tsk_331b53fa3325` 以及另外四项的报错和验收记录。

策略表 `opc_bot_arbitrator_policy`：`arbitration_mode=full_delegated`，`auto_approve_verified_releases=1`，`preferred_bot_role=auto`，`release_merge_mode=merge_only`，`updated_at=2026-11-25T02:09:39.524Z`。`full_delegated` 本来允许执行匹配选项，但 `escalate` 在 `decisions.resolve` 之前返回。

### Agent Home 任务

`GET http://127.0.0.1:37070/api/bot-work/tasks?limit=100`：

- keys：`tasks`、`activeTasks`、`historyTasks`、`hasMore`、`nextCursor`、`counts`、`collaborations`。
- counts：`cancelled=7`，`completed=110`，`failed=6`，`unknown=2`。`hasMore=true`。首页里与本单相关的 47 条全部 `completed`。
- 样本 `btask_3a965dcd7c5e418b93c159a48e095269`：requesterBotId=targetBotId=`super-bot`，status=`completed`，attempt=`1`，created `2026-11-25T12:02:33.452Z`，updated `2026-11-25T12:02:43.373Z`。
- input 是通用 JSON-only 审查 prompt，原文含审批单 id、类型 `product/patrol_alert`、上述 6 条失败行，以及选项 `requeue` / `snooze` / `archive`。
- result 与最新日志的 reason / nextStep 一致，verdict=`escalate`，没有 optionId。

## 必须回答

### 1. 「指派」在代码里是什么

指派是审 JSON 的仲裁调用，不是让 Super Bot 去修那 6 个失败任务。

入口在 `src/server/index.ts:119-137`：模式不是 `off` 时，每 10 分钟 `runScheduledBotArbitrator` → `botArbitrator.arbitratePending({ trigger: "scheduled" })`。

`arbitratePending`（`src/server/bot-arbitrator.ts:3076-3086`）只列出 `status=pending` 的审批单，再调用 `arbitrateDecision`。

巡检单不是 `feature_admission`，所以 `preferredRole` 固定为 `super`（`src/server/bot-arbitrator.ts:1858-1868`）。`resolveBotTarget`（同文件 `906-934`）因此把 botId 定为 `super-bot`（或配置里的 `superBotId`）。现场 requester 与 target 都是 `super-bot`，是调度器自己把审查单发给 Super Bot。

通用 prompt 在 `buildDecisionPrompt`（`src/server/bot-arbitrator.ts:1445-1461`），要点：

- 「你是 OPC OS 代理拍板审查 Bot。……严格只返回单个 JSON 对象（不要额外长文）」
- verdict 只能是 `approve|reject|changes|snooze|supersede|escalate`
- 「只有在改动清晰、风险可控、证据充分时才返回 approve；若存在明显风险、信息不足或涉及高危决策请返回 escalate 或 reject。」

`production_release` 才走另一段工程 diff 审查（同文件 `1374-1442`）。本单走的是通用分支。现场 Agent Home input 与这段模板一致。

真正能碰那 6 个任务的处理器在 `src/domains/product/index.ts:443-476` 的 `product.patrol_requeue`：把任务改回 `todo` 并发 `product.feature_ready`。它只在审批单被 `resolve` 且选项是 `requeue` 时运行。`proposePatrolDecision`（同文件 `505-560`）把推荐项设为 `requeue`，并写明「建议重置为 todo 触发配额调度器重试」。Super Bot 没有选这个选项。

### 2. `escalate` 之后决策包变不变，下次还会不会再发

决策包不变，下次 10 分钟调度会再发。

`arbitrateDecision` 在 `review.verdict === "escalate"` 时只调用 `recordLog`（`src/server/bot-arbitrator.ts:1884-1907`）：`executed: false`，`escalated: true`，`optionId: null`，`handlerResult: null`，门禁 `bot_escalated`。这里没有 `decisions.resolve`，也没有 `decisions.supersede`。

`recordLog`（同文件 `803-893`）只插入 `opc_bot_arbitration_log`。escalated 时再发事件 `arbitrator.item_escalated`。它不改审批单 status。

`arbitrateDecision` 开头若 status 不是 `pending` 会直接跳过，门禁 `already_resolved`（同文件 `1505-1527`）。本单一直是 `pending`，所以跳过条件不成立。

`arbitratePending` 每次重新 `list({ status: "pending" })`（同文件 `3079-3081`）。现场 47 条日志、审批单 `updated_at` 仍停在创建时刻，对得上。

### 3. 这条路径有没有改代码、重跑失败任务、或委托部门 bot

没有。函数停在 `arbitrateDecision` 的 escalate 分支 `recordLog`（`src/server/bot-arbitrator.ts:1884-1907`）。

之后唯一订阅者在 `src/server/zoom-http.ts:812-820`：仅当 Plannotator 已启用且 `pushEscalatedDecisions` 为真、审批单仍为 `pending` 时，把单子推到 Plannotator。这里不重排队、不叫部门 bot、不改代码。

部门 bot：`resolveBotTarget` 只在期望角色是 `rd` 且配置了 `departmentBotIds.rd` 时改派研发 bot（`src/server/bot-arbitrator.ts:931-934`）。巡检单期望角色是 `super`。escalate 返回后不再有第二次派发。五个部门 bot 不在这条路径上。

能执行动作的位置在后面：非 escalate、选项匹配、且 `canExecute`（非 dryRun，且模式为 `delegated_safe` 或 `full_delegated`）时才 `decisions.resolve`（同文件 `1994-2028`）。现场策略虽是 `full_delegated`，escalate 没有走到这里。因此 `product.patrol_requeue` / `patrol_snooze` / `patrol_archive` 都没有运行。

### 4. 「他没有去解决问题」是否准确

准确，指的是那 6 个失败项和它们背后的产品问题。

按这段 prompt 的合同，Super Bot 只该回一个 verdict。他回了合规 JSON，Agent Home 任务因此是 `completed`。他按规则在「信息不足」时选择 `escalate`：理由写明送审没有逐项运行记录，所以不肯批量重排或归档。

完成的是审查单 `btask_*` / 仲裁日志 `arb_*`。没有完成的是 `tsk_ce5e36301a09`、`tsk_24352fb42d58`、`tsk_2d15a090588d`、`tsk_331b53fa3325`、`epc_16d6311b0139`、`epc_19eff664b056`。这六项在审查开始前已是 `failed`，审查之后仍是 `failed`。

## 调用链

1. `src/server/index.ts:121-127` 每 10 分钟调用 `arbitratePending({ trigger: "scheduled" })`。
2. `src/server/bot-arbitrator.ts:3079-3086` 取出仍为 `pending` 的 `dec_67f143d8ad6149`，进入 `arbitrateDecision`。
3. 同文件 `1858-1868` 选定 `super-bot`，`buildDecisionPrompt`（`1445-1461`）生成只许返回 JSON 的审查 prompt，`invokeBotReviewer`（`937-1017`）经 Agent Home `send` 等待 `completed` 并解析 JSON。
4. verdict 为 `escalate` 时，同文件 `1884-1907` 调用 `recordLog`：`executed=false`，门禁 `bot_escalated`，不 `resolve`。
5. `recordLog`（`872-892`）写日志并发 `arbitrator.item_escalated`。`src/server/zoom-http.ts:812-820` 最多把仍 pending 的单子推给 Plannotator。审批单保持 `pending`，下一轮从步骤 1 再来。

## 他没做的事

- 没有把 `dec_67f143d8ad6149` 从 `pending` 摘掉，没有写入 `chosen_option_id` / `decided_by` / `decided_at`。
- 没有执行 `requeue`、`snooze`、`archive`。六项任务没有回到 `todo`，没有被延后，也没有归档。
- 没有重跑这六项的构筑或测试，没有修改 Context Graph、opc-gtm-kit、opc-commerce-kit、Password One 的产品代码。
- 没有把这六项委托给五个部门 bot。`product.feature_ready` 没有因这次 escalate 发出。
- 同一张证据不足的单被重复送审约 47 次。后几次回执仍是 escalate，并指出这是重复送审、仍缺逐项运行记录。

## 若要让他真去解决问题：最小改动方向

只写方向，本任务不改代码。

1. 巡检单的 `escalate` 不要再被当成「这件事做完了」。同一张 `pending` 单在补上新证据之前不要每 10 分钟重发。可以给已 escalate 的巡检单一个冷却，或在补齐逐项失败记录前把它移出 `arbitratePending` 的待审列表。
2. 若目标只是「重置失败任务让调度器再跑」，应让匹配的 `requeue` 走到 `decisions.resolve` → `product.patrol_requeue`（`src/domains/product/index.ts:443-476`）。这仍只改任务状态，不修那六个缺陷本身。
3. 若目标是修那六个缺陷，这条 prompt 禁止长文、只要 verdict，Super Bot 在这条路径上改不了仓库。需要另开派工：把六个任务 id 和各自失败日志交给对应仓库的实现 bot，做完再核验状态离开 `failed`。送审正文里补上逐项运行记录，否则按现有规则他还会继续 `escalate`。
