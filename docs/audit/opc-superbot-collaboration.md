# OPC 全自动时 Super Bot 应否协同做完巡检失败项

结论：**部分成立**。6 项失败任务仍是 `failed`，决策包仍 `pending`，Super Bot 这次只交了审查 JSON；「全自动」并不等于他该组部门 bot 把活做完，运行中真正生效的是仲裁 prompt，不是总裁秘书委派合同。

## 当前模式真值与出处

运行进程：`scripts/zoom-local.mjs`（pid 19266）听 `127.0.0.1:52328`，打开的库是 `data/zoom-local/chatroom.db`（`data/zoom-local/service.env` 的 `DATA_PATH` 同此文件）。`127.0.0.1:8791` 只是转到 52328 的兼容代理。`GET /api/opc/arbitrator/status` 与 `GET /api/opc/kernel/decisions/policy`（52328 与 8791）均 401，策略真值取自该库，即 `getPolicy()` 读的表。

| 表 | key | 当前值 | updated_at |
|---|---|---|---|
| `opc_governance_policy` singleton=1 | `autonomy_mode` | `full_auto` | 2026-11-25T02:09:39.579Z |
| 同上 | `bot_arbitration_mode` | `full_delegated` | 同上 |
| 同上 | `auto_approve_low_risk` 等四旗标 | 全为 1 | 同上 |
| `opc_bot_arbitrator_policy` singleton=1 | `arbitration_mode` | `full_delegated` | 2026-11-25T02:09:39.524Z |
| 同上 | `auto_approve_verified_releases` | 1 | 同上 |
| 同上 | `preferred_bot_role` | `auto` | 同上 |
| 同上 | `release_merge_mode` | `merge_only` | 同上 |

两套模式不是一回事：

- 「全自动」对应 `autonomy_mode=full_auto`（`src/kernel/types.ts`）。它只打开低风险免审、信号晋升、配额收割、运维自愈。低风险免审还要求 `riskLevel=low` 且不在红线内（`src/kernel/decisions.ts` 的 `propose`）。本单 `patrol_alert` 的 `riskLevel` 是 `medium`（`src/domains/product/index.ts`），**不走**这条免审。
- Bot 拍板是另一字段：`off` / `advisory` / `delegated_safe` / `full_delegated`。当前是 `full_delegated`，不是「非 off」的统称，也不是 `full_auto` 的别名。新库默认仲裁是 `off`，这一档是后来写入的。

`arbitrateDecision` 在 `full_delegated` 且非 dry-run 时 `canExecute=true`（`src/server/bot-arbitrator.ts`，与 `delegated_safe` 相同）。含义：

- `approve` 会 `decisions.resolve`，执行匹配选项的 handler。巡检单推荐项是 `requeue`，handler `product.patrol_requeue` 把载荷里的 **全部** `taskIds` 改回 `todo` 并广播 `product.feature_ready`。这是整批重入队，不是把失败修完。
- `escalate` 只写仲裁日志（`executed=0`，`escalated=1`，门禁 `bot_escalated`），**不**改决策状态，**不**调用部门 bot。`arbitratePending` 每轮仍拉所有 `pending`，`src/server/index.ts` 每 10 分钟调度一次。本单 `dec_67f143d8ad6149` 已有 47 条 `escalate` 且 `executed=0`。
- `delegated` 不会把活交给五个部门 bot。`preferred_bot_role=auto` 时，非 `feature_admission` 的审查目标固定是 Super Bot（`resolveBotTarget` → `bot:super-bot`）。`botDelegated` 只表示「由 bot 身份执行已选审批项」。

最近一条：`arb_b8e248bf1d8a4f`，mode=`full_delegated`，bot=`super-bot`，`btask_3a965dcd7c5e418b93c159a48e095269`，verdict=`escalate`，2026-11-25T12:02:44.128Z。决策 `dec_67f143d8ad6149` 仍 `pending`，`chosen_option_id` 空。

## Super Bot 合同 vs 仲裁 prompt

合同（`GET http://127.0.0.1:23000/api/bot-work/status`，bot id `super-bot`，description 原文）：「日常拆解任务并委派给下辖 5 位部门统管 Bot，收集核对他们的结果，只在需要创始人做战略/资金/发版/高危权限拍板时整理成极简审批单呈报。」英文首句还有：`Never bypass another bot permission or approve for the user.`

仲裁 prompt（同一次任务 `btask_3a965dcd7c5e418b93c159a48e095269` 的 `input`，与 `buildDecisionPrompt` 一致）：「你是 OPC OS 代理拍板审查 Bot。请审慎评估以下待审批事项，严格只返回单个 JSON 对象（不要额外长文）。」规则句要求信息不足或高危时返回 `escalate` 或 `reject`。prompt 没有要求委托部门 bot。

运行时以仲裁 prompt 为准：回执只经 `parseBotVerdictJson` 收 verdict。这次 requester 与 target 都是 `super-bot`；tasks 列表里提到这 6 个 id 的 49 条，target 全部是 `super-bot`，五个部门 bot 没有巡检派工。

## 6 项现状

库：`opc_planning_tasks`。决策背景与下列 id 一致。`completed_at` 均为空。Agent Home 最新巡检任务 status=`completed`，result 即上面的 escalate JSON，nextStep 是「请负责人在原单优先核对…」，没有把任务标完成。

| id | 类型 | 项目 | status | 标题 |
|---|---|---|---|---|
| `tsk_ce5e36301a09` | bug | Context Graph/context-graph | failed | [A/B 降级 P0] 任务切换正则漏匹配“切回”且缺项目级作用域致 Zone 1 错置 |
| `tsk_24352fb42d58` | task | opc-gtm-kit | failed | Add CLI doctor manifest/license/SEO sanity command and regression tests |
| `tsk_2d15a090588d` | task | opc-commerce-kit | failed | Add CLI doctor diagnostics command and Ed25519 license edge-case tests |
| `tsk_331b53fa3325` | bug | Context Graph/context-graph | failed | [A/B 降级 P0] 分号拆句阈值与中文引号导致更正语句无法 supersede 旧节点 |
| `epc_16d6311b0139` | epic | Context Graph/context-graph | failed | 课题立项与价值验证：Context Graph 图结构上下文编排服务 |
| `epc_19eff664b056` | epic | Password One/password-one | failed | 课题立项与价值验证：Password One 零知识盲凭据代理服务 |

更新时间均在 2026-11-24T15:20Z–15:31Z，晚于 Super Bot 12:02Z 的「完成」。

## 必须回答

1. 「全自动」= `autonomy_mode` 的 `full_auto`。它和 `full_delegated` / 「非 off」不是一回事。现场两个开关都开着：治理是 `full_auto`，仲裁是 `full_delegated`。巡检告警因 risk=medium 进不了全自动免审，走的是仲裁。
2. 在 `full_delegated` 下，这条巡检走的是「代理审查 JSON」。Super Bot 回 `escalate` 后停在日志。没有「组部门 bot 把失败项做完」这条路径。
3. 期望差在派工与收口：合同要求拆给部门 bot 并核对回执；仲裁环只收 JSON，escalate 后决策仍 pending，10 分钟后再送给 Super Bot 本人。要补的方向：escalate 后对同一决策包停发或改派；按项拆给研发部 bot（P0 先取证）；做完或逐项处置后再关 `dec_67f143d8ad6149`。不要用整包 `approve` 代替修完。
4. 风险：`approve`→`requeue` 会同时动这 6 个 id（重置为 todo 并触发调度），包括两项标题带「A/B 降级 P0」的 Context Graph bug，以及两个立项 epic 和两个 CLI doctor 任务。Super Bot 原文：「6 项任务均标为失败，本次送审仍未附逐项运行记录。批量重排或归档缺少依据，统一暂缓 7 天可能延误两项 Context Graph P0 的核查。」P0 两项不该在没有失败样本的情况下盲重跑。

## 最小闭环

escalate 后停止对 `dec_67f143d8ad6149` 的 10 分钟重复审查。把 6 项拆开交给研发部统管 bot：两项 Context Graph P0 先补失败样本再决定是否重跑；两项 CLI doctor 与两项立项 epic 分开取首错/验收记录。部门回执齐了，再逐项 requeue、snooze 或 archive，然后关掉这张决策包。
