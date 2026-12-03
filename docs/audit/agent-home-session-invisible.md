# 只读调研：Super Bot 这次工作在 Agent Home 里为什么看不见会话

调研时间：2026-11-25 20:0x（UTC+8）。只读，未改任何源码、设置或进程。

## 结论

**部分成立。**「通知没有反馈」成立：通知只有标题「Super Bot 完成了工作」，没有正文。点击后只进入 Bot 任务列表页，不会直接打开这次任务或会话。「看不到会话内容」字面上不成立：这次仲裁的完整往来写在 Super Bot 的 canonical 会话 `session_abea145f837a416ba979031117a144fc` 里（seq 3666–3669），任务详情也能看到 verdict JSON。但通知没有指向这些位置的深链，用户只能自己翻找，所以实际体验和「看不到」差不多。

## 运行现场（已核对）

- web：`127.0.0.1:23000`，PID 48497，next-server 15.5.15，cwd 是
  `~/.local/share/agent-home-rollout/releases/f732c663f2c6e2a32d8207826ed864c8360966e5/apps/web-console`
- daemon：`127.0.0.1:37070`，PID 74528，运行的是同一 release 下的 `apps/daemon/dist/server.js`（git `f732c663`）。
- 构建产物和源码一致。`.next/static/chunks/app/page-f350666c9cbee695.js` 里能搜到 `new Notification(title,{tag})`，onclick 是 `s.delegated||!s.sessionId?n("tasks","bots"):t(s.sessionId,…)`，与下面引用的源码一致。`dist/routes/bot-work.js` 里也有 `superBot.bot.id` 默认 requester 的逻辑。

## 一、通知从哪来、点开到哪

通知链路：`BotWorkStateProvider` 每 2 秒轮询一次 `/api/bot-work/status`（标签页隐藏时改为 5 秒），然后由 `useDesktopNotices` 比较前后两次快照。

- `apps/web-console/components/bot-work/BotWorkState.tsx:41-45`：轮询 status，把快照交给 `notice.current(snapshot)`。
- `apps/web-console/lib/desktop-notices.ts:41-51` `changes()`：
  - 第 42–45 行：只要 `taskCounts.completed` 比上次大，就推一条 `event(row,'completed',String(total),true)`。第 4 个参数 `delegated=true`，tag 是 `["super-bot","completed","<累计完成数>"]`（第 26 行）。tag 每次都不同，所以每完成一次就新弹一条，不会覆盖上一条。
  - 第 34–40 行 `sessionEvent()`：只有会话 status 变成 `waiting_approval` 或 `completed` 时才发「会话类」通知；而且只要本轮完成数上升（`delegatedCompletion=true`），completed 类的会话通知会被压掉。canonical 会话在 running 和 idle 之间切换，不会进入这两个分支。
- `apps/web-console/components/bot-work/DesktopNotices.tsx:13-22` `show()`：
  - 第 14–15 行：`new Notification(title, { tag })`，**没有 `body`**。
  - 第 16–21 行是点击处理：

    ```
    notice.onclick = () => {
      window.focus(); notice.close();
      if (event.delegated || !event.sessionId) navigate('tasks', 'bots');   // 第 19 行
      else void openSession(event.sessionId, { focusChat: true });          // 第 20 行
    };
    ```

  - 完成数上升触发的通知都是 `delegated=true`，所以**一律走第 19 行**，跳到 `#/tasks/bots`（`lib/nav.ts:69-77` 的 `formatHash`；`components/sections/tasks/TasksSection.tsx:23-27` 渲染 `BotTeamWork`）。即使 status 里带了 `sessionId`，也不会打开会话，更不会定位到具体的 btask。
  - 只有走 `sessionEvent` 分支（会话变成 waiting_approval，或者非委派的 completed）时才会用第 20 行打开会话。

## 二、这次 btask 的 id、sessionId、result 落点

最近一次是 `btask_3a965dcd7c5e418b93c159a48e095269`：requester 和 target 都是 `super-bot`，状态 completed，创建于 2026-11-25T12:02:33Z，完成于 12:02:43Z。它的 input 第 6 行是「标题: 任务巡检告警：0 项滞留 · 6 项失败」，审批单是 `dec_67f143d8ad6149`。今天同类自派任务有 49 条，从 01:19Z 到 12:02Z，大约每 10 分钟一条。

| 位置 | 是否有内容 |
|---|---|
| `GET /api/bot-work/tasks?limit=100` 列表项 | 有 `result` 字符串（verdict JSON），**没有 `sessionId` 字段**（列表项结构见 `packages/core/src/bots/bot-work.ts:160` `taskRow`） |
| `GET /api/bot-work/tasks/:id` 详情 | 有 `delivery.sessionId = session_abea145f837a416ba979031117a144fc`、`delivery.report`（就是 verdict JSON）、`transcriptRange {start:3666,end:3668}` |
| `GET /api/bot-work/status` 里的 Super Bot 行 | `sessionId=session_abea145f…`，`taskCounts.completed=63`，**`tasks: []`** |
| canonical 会话 `session_abea145f…` | seq 3666 是 user 消息「Message from Super Bot / super-bot: Delegated task btask_3a96…: 你是 OPC OS 代理拍板审查 Bot…」；3667 是 system 消息「[delegated executor] …」；3668 是 assistant 回复的 verdict JSON；3669 是 user 消息「Message from Super Bot / super-bot: Task btask_3a96… completed: {…}」。这些消息都在 `GET /api/sessions/:id` 的返回里（共 3642 条，最后一条 seq=3669） |

status 里 `tasks` 为空的原因：`botWorkStatus()` 只返回未完成的任务，`tasks` 来自 `unresolvedTaskRows`，过滤条件是 `status IN ('queued','running','waiting_approval','unknown')`，见 `packages/core/src/bots/bot-work.ts:161-163`、`:817-825`。已完成的历史只能在 tasks 分页接口里查到。

为什么是「自己派给自己」：OPC OS 的 `src/server/bot-arbitrator.ts:971-976` 调用 `StageHomeClient.send(botId, prompt, key)`，`src/server/stage-home-client.ts:211-212` 只发送 `{targetBotId, input, idempotencyKey}`，没有带 requester。daemon 的 `apps/daemon/src/routes/bot-work.ts:52` 在缺 requester 时默认用 `superBot.bot.id`；仲裁目标又是 `resolveBotTarget()` 返回的 `super-bot`（`bot-arbitrator.ts:917-934`），于是 requester 和 target 都成了 super-bot。执行时 `openBotWorkContext(targetBotId)` 打开的是 target 的 canonical 会话（`bot-work.ts:142-146`、`:424`），所以任务直接在 Super Bot 主会话里跑，没有独立的子会话。

## 三、逐题回答

1. **通知点进去打开什么？** 完成数上升触发的通知固定跳到 `#/tasks/bots`（`DesktopNotices.tsx:19`），这是 Bot 任务列表页，不是会话，也不定位到这条 btask。只有「会话进入 waiting_approval」或「非委派的会话 completed」这类事件，且带 sessionId 时，才会走 `DesktopNotices.tsx:20` 打开会话。没有 sessionId 时同样走第 19 行。
2. **btask 在 Agent Home 里是什么形态？** 同时存在三种形态：
   - 一条任务：`#/tasks/bots` →「历史任务」（`BotTeamWork.tsx:243-244`）。自派任务没有被归进协作组，前 50 条里有 48 条是这类任务，没有一条被 `groupedIds` 排除（`BotTeamWork.tsx:130-132`）。
   - 一段可打开的聊天：Super Bot canonical 会话 seq 3666–3669。
   - API 里的 result 和 delivery.report。

   所以「看不到会话内容」**字面上不属实**。但没有任何入口直接指向这条任务或这段消息，下面第四节说明为什么实际很难找到。
3. **自派会不会被当成协作藏起来？** 不会被藏起来，但会被折叠：
   - 任务列表不隐藏它。`botCollaborations` 只收录有分组的任务（`bot-work.ts:198-209`），这批任务经 `POST /api/bot-work/tasks` 派发，没有分组，`collaborations` 里也找不到它们。
   - 聊天里会折叠成一行。`lib/bot-relay-message.ts:36-42` 只要求 sender id 不以 `user_` 开头，自派消息因此也被当成 Bot 间转发。`ChatTurns.tsx:1116-1122` 用 `BotRelayTurn` 替换原消息，`components/BotRelayStrip.tsx:42-64` 只显示「Super Bot · 委派任务」和「Super Bot · 委派结果 · 已完成」两行，**`summary` 字段虽然算出来了，但没有渲染**。要看全文得点开对话框。中间那条 assistant 消息（seq 3668）的 verdict JSON 会作为普通气泡原样显示。seq 3667 的 system 消息由 `SystemMessageContent` 渲染成提示卡片。
4. **通知正文是不是只有「{name} 完成了工作」？** 是。key 是 `settings.desktopNotices.completed`，`apps/web-console/lib/i18n/messages/zh/settings.ts:11` 的值是 `"{name} 完成了工作"`；另一条是 `settings.desktopNotices.interaction`：`"{name} 需要你处理"`（第 12 行）。`DesktopNotices.tsx:15` 构造通知时只传了 `{ tag }`，没有 body，通知里没有 verdict、失败项，也没有下一步。事件结构 `DesktopEvent`（`desktop-notices.ts:23`）本身也不携带 taskId 或 result，后续想加正文也无数据可用。
5. **现有入口：**
   - `#/tasks/bots`（Bot 任务）→「历史任务」→ 对应行「详情」（`botWork.details`，`BotTeamWork.tsx:143-155`）→ 区块底部出现「结果」侧栏（`BotTeamWork.tsx:278-347`）→ `TaskDelivery` 把 `delivery.report` 渲染成 markdown（`TaskDelivery.tsx:82-84`），并提供「打开来源对话」按钮（`botWork.sourceTask`，`TaskDelivery.tsx:81`），点击后打开 `delivery.sessionId`，也就是 canonical 会话。
   - 同一侧栏还有「回到对话处理或补充要求」（`botWork.continueInChat`，`BotTeamWork.tsx:285-288`），经 `/api/bots/super-bot/open` 打开同一个 canonical 会话（`TasksSection.tsx:24-27`）。
   - 从 Bot 侧栏直接打开 Super Bot 聊天：canonical 会话不会被当作子任务从侧栏移除（`lib/bots.ts:86-91`）。
   - **缺口**：没有 `#/tasks/bots?task=btask_…` 这类单任务深链；通知不带 taskId；任务行没有标题，只显示「Super Bot: <整段 input>」；「结果」侧栏渲染在 50 条列表和「更多」之后。

## 四、用户看不见的机制

1. 完成数上升触发的通知一律是 `delegated=true`，点击固定跳 `#/tasks/bots`，丢掉了 sessionId 和 taskId（`DesktopNotices.tsx:19`，`desktop-notices.ts:44`）。
2. 通知没有 body；`DesktopEvent` 只有 name、kind、tag，拿不到 result（`DesktopNotices.tsx:15`，`desktop-notices.ts:23`）。
3. 落地页每条任务显示的是「Super Bot: 你是 OPC OS 代理拍板审查 Bot。请审慎评估…」整段 prompt（`BotTeamWork.tsx:135-139`），「任务巡检告警」在 input 第 6 行。49 条同模板任务每 10 分钟一条，挤占了 limit=50 中的 48 条，无法区分。
4. status 接口的 `tasks` 只含未完成任务（`bot-work.ts:818`），通知层和 status 都拿不到已完成历史。
5. 内容确实在 canonical 会话里，但自派消息被 `BotRelayTurn` 折叠成不带摘要的「委派任务 / 委派结果」两行，夹在 3642 条消息、约 50 轮相同模板的往来中。
6. 来源是 OPC OS 仲裁器：它派任务时没传 requester，daemon 默认 requester=Super Bot，目标又是 Super Bot（`stage-home-client.ts:212`，daemon `routes/bot-work.ts:52`，`bot-arbitrator.ts:934`）。任务不会生成独立的子会话，而是跑在 Super Bot 主会话里，也就没有一个「这次工作」的独立会话可以打开。

## 五、最小修复方向（不改代码，仅方向）

1. **通知深链（Agent Home）**：`DesktopEvent` 带上本次完成的 taskId（status 或通知层补查最近完成的任务），点击时打开 `delivery.sessionId` 并定位到 `transcriptRange`，或打开 `#/tasks/bots` 后自动选中该任务并展开「结果」。
2. **通知正文（Agent Home）**：`new Notification(title, { tag, body })`，body 取 delivery.report 的首行或摘要。对 JSON verdict 可以展示 `verdict · reason` 的前几十个字。
3. **任务行标题（Agent Home）**：`BotTeamWork` 任务行改为显示 input 首行或「标题:」字段并截断；`BotRelayTurn` 渲染已经算好的 `summary`。
4. **派发方（OPC OS）**：仲裁类任务改派给专用的审查 Bot，或者显式传 `requesterBotId` 并加上可识别的前缀（例如首行写「[仲裁] 任务巡检告警 dec_…」）。对内容未变的重复送审做去重或降频（当前是每 10 分钟一次），避免刷屏和每次都弹「完成了工作」。
5. **OPC OS 侧反馈**：仲裁器已经拿到 `botTaskId` 和 verdict（`bot-arbitrator.ts:976-1000`），可以在「待我拍板」卡片上展示 verdict、reason、nextStep，并给出 Agent Home 任务链接，不再只依赖 Agent Home 通知。
