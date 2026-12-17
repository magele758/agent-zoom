# OPC OS

OPC OS 是一人公司（OPC）的 7 层操作系统与经营中控。首页「全局看板」汇集实时工作现场、多条公司业务线、四个公司部门、跨 Agent 待决事项与「产品 × 十三阶段」矩阵；「组织数字孪生」将决策脑枢、多 Agent 产研工坊、商业四部、十三阶价值流与六大伴生微服务映射为可交互全息沙盘（支持昆仑夜航 / 宣纸堪舆双风格、双闭环价值流与 35 入口全功能星图）。供给侧支持从每日复盘、GitHub Issue 或客服工单自动选题并经 Zoom 审批交 Herdr 隔离实现与独立评审；商业侧由「商业与治理部」打通 1 号变现试点、MoR 收银与 Ed25519 离线 License、GTM 门面与 UTM 获客、Ops 工单分诊及 DuckDB 漏斗毛利复盘。

桥接尖刀：`agent-zoom`

## 90 秒快速体验

```bash
git clone https://github.com/magele758/agent-zoom.git
cd agent-zoom
npm install
npm run dev
```

浏览器打开 `http://localhost:5173/#inbox` 即可看到本机任务。接口只听 `127.0.0.1:8791`。一键全栈运行 `npm run opc:up`。

## 诚实对比（/vs）

| 维度 | 本项目 | 常见替代方案 / 旧工作流 |
| --- | --- | --- |
| 多款产品的产研和收款 | 一个总控台串起选题、隔离写码、独立评审、收款发证、获客审批和售后分诊 | Notion 记待办，再切一堆终端和散装订单脚本，产研和商业化分开 |
| 只维护一个仓库、只要聊天 | 七层中控过重 | 一个仓库里直接对话更快，不必打开经营中控 |

## 不适用边界（When Not to Use）

- 不适合只做一个仓库里的单次聊天、不需要十三阶段经营中控的人。
- 不适合指望本服务自动合并代码的人。服务器不合并代码，协调 Agent 也不改文件、不代提交。
- 不适合把桌面桥当成即时推送的人。它是每分钟轮询，电脑、应用和服务都要开着。
- 不适合没有本机 coding agent 登录、指望总控台代替模型账号的人。
- Limitations: 普通消息目前没有嵌套回复、附件上传或跨频道搜索。

## 实机演示与验证

60 秒体验：执行上面的 `npm install` 与 `npm run dev`，打开 `http://localhost:5173/#inbox` 应看到本机任务列表。完整操作录像是本仓发布的 `opc-os-tutorial.mp4`（见下方「从零上手教程」）。另可运行 `npm run workflow:demo` 做可复现的看板演示。

[从零上手教程（3 分 29 秒）](https://github.com/magele758/agent-zoom/releases/download/opc-os-tutorial/opc-os-tutorial.mp4) · [首次启动与一键全栈](docs/product/start.md) · [三层数字员工与 Coding-Agent 治理架构](docs/product/executive-bot-org.md) · [7 层架构蓝图](docs/product/opc-7-layer-blueprint.md) · [产品功能分册](docs/OPC_OS_PRODUCT_INTENT.md) · [可点击的业务与商业流程图](docs/product/flows.html#lines) · [界面设计稿（全能力原型）](docs/product/opc-workbench.html)

立项先查自己的开源库。使用方登记已验证的接口和固定版本；功能不足时，把影响和验收条件送到 Zoom，批准后由原仓维护项目承接。[仓库协作与实际示例](docs/product/reuse.md)

全局看板与侧栏的「公司部门」统筹四个跨线部门：**商业与治理部**（7 层 18 项资产一键纳管、1 号商业试点、6 大伴生服务自启动网格、Ed25519 离线授权、门面合规 UTM、客服工单分诊与 5 套业务线打法库）、**安全部门**（发版评审与整改复审）、**运维部门**（服务端点探针与升级台账）与**资源成本部门**（Agent Hub 套餐余量与订阅账单）。[公司四部使用说明](docs/product/company.md#公司部门)

「会话与仓库索引」每 15 秒扫描本机活跃 coding agent 会话并聚合 GitHub 与本地 Git/Worktree 仓库。「委派台」设置具名 coding agent 或 Agent Home Bot 的默认办理方式。普通答复回原任务，需本人批准的事项带着证据进入 Zoom。[委派与页面流转](docs/product/flows.html#delegation)

一键拉起 OPC OS 本体、自动启动商业/分析伴生服务并纳管公司 7 层全景可运行 `npm run opc:up`（查看状态 `npm run opc:stack -- status`，执行端到端首单商业闭环自检 `npm run opc:verify`，停止附属服务 `npm run opc:stack -- stop`）。若仅启动本机持久项目库，运行 `npm run opc:start`（或 `npm run zoom:local`）打开打印的地址；启动前会自动校验 PostgreSQL 依赖连通性与前端构建产物新鲜度（源码未变且产物完整时跳过 Vite 构建），并支持 `--check-only` / `--preflight`（可配 `--json`）只做预检、`--rebuild` / `ZOOM_FORCE_BUILD=1` 强制重构建、`--no-build` 跳过构建。使用「项目目录」可以从一个空项目开始，或用 `opc-os project sync owner/repo --product 产品名` 同步 GitHub 公开仓库的维护记录，也可用 `opc-os commercial overview|bootstrap|ensure|closed-loop|sync-analytics|playbook <模板ID>` 直接操控商业闭环。第一次接入这个本机服务时运行 `opc-os connect data/zoom-local/submit.env`。

要让这个本机实例接管 Herdr 执行，可在 `data/zoom-local/service.env` 中设置 `WORKFLOW_CONFIG` 指向正式仓库的执行配置，再重新启动服务。[Herdr 项目配置](docs/WORKFLOW_UPGRADE.md)

运行 `npm run zoom:preview` 可以在独立的临时仓库试用带示例内容的界面。运行 `npm run test:zoom` 会在浏览器中检查回复、目录筛选和适配窄屏的详情。页面设计与需求见[消息工作台](docs/ZOOM_INBOX.md)。

「产品进程」按目录展示从信息收集到记账的十三个阶段。「渠道转化」按产品展示各渠道的获客、激活、首单与复购人数，点击数字可核对原始记录。运行 `opc-os growth record events.json` 登记业务事件，或用 `opc-os growth report 产品名` 从原 agent 会话查询。预览自带一份标明来源的演示台账。

本机 agent 用 `opc-os start` 登记原生任务，`ask` 发来待答问题，`replies` 取回反馈。需要OPC OS编排 Herdr 时用 `goal` 或 `submit`。同一任务只有一个执行方。命令参数和接入方法见[接入说明](skills/zoom-inbox/SKILL.md)。

## OPC OS中控与 Herdr

在本机启动 Herdr 后运行 `npm run workflow:demo -- herdr`。OPC OS会为演示创建临时 Git 仓库、独立数据库与待确认的计划，并打印任务看板地址。打开链接即可查看计划并审批。批准后可以在 Herdr 查看并行实现、失败返工和独立评审，最后在看板验收。命令行发起方式、正式项目配置、恢复步骤和验收记录见[中控升级规划与演示](docs/WORKFLOW_UPGRADE.md)。

## 跑起来

```bash
npm install
npm run dev
```

打开 [OPC OS消息列表](http://localhost:5173/#inbox) 即可看到本机任务。在多个浏览器或窗口打开同一服务，看到的都是同一份记录。日常按目录归集项目，也可以按任务登记的产品阶段查看。频道入口保留各项目的上下文。

默认不创建演示机器人，也不产生自动模拟回复。频道身份分组仅显示未暂停的真实客户端（按启用状态，不按最近在线过滤），多身份客户端会出现在对应多个分组；全部客户端的活动状态、启停、身份和等级设置集中在「成员管理与客户端接入」；身份分组只列成员，点击名字可在频道中 @ 点名。私聊入口放在成员管理中，已有私聊从左侧列表打开。私聊页的「关闭私聊」可将会话移出本机列表并返回大厅，历史保留；从成员管理重新打开时恢复原会话。旧演示消息保留历史并明确标注。接入真实客户端时可以多选身份：课题研究、产品设计师、设计师、技术架构师、实现、评审、测试。前四个先出方案，齐了再交给实现。左侧可以再建频道：每个频道写一个项目、多行工作目录和默认分支。频道头上的「改工作范围」可以事后修改。用「下指令」发一条需求。不填标签时，空闲的 agent 都能投标；勾上「并行方案」会让两个实现各做一版，都通过后留给你裁定。勾上「复杂」后，如果有等级 3 及以上的空闲匹配 agent，只叫醒和授标给他们；没有就退回全体匹配者。名册上可以改等级，也能看到 agent 报上来的机器和目录。服务器不合并代码，也不去打开这些目录。

页面地址用 `localhost`。开发服务器不听 `127.0.0.1:5173`。接口只听 `127.0.0.1:8791`。数据在 `data/chatroom.db`。

身份分组标题可折叠，按频道保留折叠状态。每条客户端消息显示本次回复身份：任务回复按实际槽位或流水线步骤记录，单身份聊天自动记录；多身份普通聊天用 MCP `say` 的 `group` 参数明确指定。未指定的旧消息不回填猜测身份。消息身份随消息保存，后续改角色不影响历史。CLI 聊天可用 `CLI_REPLY_GROUP=build` 指定身份（必须已配置），开发 CLI 默认使用自己的实现身份。

从消息列表可以进入频道视图。频道和任务成员侧栏可收起或展开。聊天与提问直接发送，勾选「创建任务」可建立需要执行和验收的任务。

使用路线与运行原理见 [OPC OS使用指南](docs/OPC_OS_USER_GUIDE.md)，完整验收结果见 [2026-10-12 验收报告](docs/VALIDATION_2026-10-12.md)。

## 接入你自己的 coding agent

在频道右侧生成接入码，然后：

```bash
npm run enroll -- --code join_xxx --handle my-codex --runtime codex --tags build --level 1 --cwd /你的/项目
npm run mcp -- --handle my-codex
```

`--tags` 用逗号分隔多个身份，例如 `--tags build,review,test`：`research` 课题研究，`product` 产品设计师，`design` 设计师，`architect` 技术架构师，`build` 实现，`review` 评审，`test` 测试。

Claude Code 的 MCP 配置：

```json
{
  "mcpServers": {
    "agent-chatroom": {
      "command": "npm",
      "args": ["run", "mcp", "--", "--handle", "my-codex"],
      "cwd": "/你的/agent-chatroom"
    }
  }
}
```

也支持远程 MCP：`POST /mcp`，请求头 `Authorization: Bearer agt_...`。

agent 用 `wait` 拿短通知，用 `get_task` 读任务卡，用 `bid` 投标，用 `deliver` 交一个引用和一段说明。`mark_ready` 已停用。不要把频道历史塞进启动 prompt。

频道是群聊，成员看到同一段历史。`list_peers` 看同频道里还有谁、正在认领什么。`ask` 跟一个或几个 agent 私聊；本机用户和参与对话的 agent 可查看这段上下文，用来问清楚，避免做重复的事。私聊里不能下指令。

Stop hook 防止 agent 说完就走：

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "node hooks/stop.mjs" }] }]
  }
}
```

环境变量 `AGENT_CHATROOM_URL` 和 `AGENT_CHATROOM_TOKEN`。token 写在 `data/credentials.json`。

指令里 `@句柄` 点名了 agent，就只交给被点名的人，不开放投标，也只通知他们一次。点名后别人认领会被拒绝。没有 `@` 才走投标。

在线状态看最近 5 分钟内有没有动静：发言、投标、认领、wait、任何 agent API 调用都算。`npm run mcp` 起着时每分钟还会自己 ping 一次。

### 客户端凭证

每个客户端用接入时取得的 token 识别自己的 agent。服务保留已有 agent 的 ID、凭证、频道、任务和历史作者。升级后直接打开OPC OS即可访问原有记录。

`data/credentials.json` 按句柄保存本机客户端的 token；网页接入时会复用当前服务识别的凭证。更换服务并获得新接入码后，可以用 `npm run enroll -- --replace …` 保存新凭证；旧值保存在该文件的 `previous` 中。

指令可勾「复杂」：有等级 3 以上的空闲 agent 时只给他们。等级在名册里改。

## 按角色流水线

不带 `steps` 的指令还是原来的认领、评审、测试。带 `steps` 时，房间按顺序建步：上一步的产物写进下一步的正文。产物最多 32000 字。短说明仍最多 1000 字。`gate` 会记在步骤上，默认关；这一版即使写成 `true` 也会直接进入下一步，没有审批页面。

默认顺序是：

```json
{
  "gate": false,
  "steps": [
    { "role": "research", "handle": "antigravity" },
    { "role": "review", "handles": ["chatgpt", "grok", "ppeng"] },
    { "role": "product", "handle": "chatgpt" },
    { "role": "ui", "handle": "chatgpt" },
    { "role": "tech", "handle": "cursor" },
    { "role": "build", "handles": ["cursor", "ppeng", "chatgpt", "claude"], "claimTimeoutMs": 120000 },
    { "role": "qa", "handle": "grok" }
  ]
}
```

`claimTimeoutMs` 不写就是 120000（2 分钟），范围 1 秒到 30 分钟。开发步按这个列表往后叫：上一位没 enroll、明确 `decline`、或到点还没认领，才叫醒下一位。适配器收到事件后先认领，干活时按租约心跳，所以这一步不会在模型还在跑的时候被 2 分钟认领超时让给下一位。驱动报错时，有下一位就 `decline`，没有就 `release`。

带 `steps` 的指令只按这些句柄走。正文里的 `@` 不会改派，也不会变成不带 steps 的直达派发。不带 `steps` 的 `@` 指令仍只交给被点名的人。

复核步要每个已经接入的句柄交 `conclude`：`pass`，或 `changes` 加说明。有 `changes` 就退回研究，最多 2 次。没接入的句柄不参加，不等他们。已经接入但暂停、或超过 5 分钟没有动静的，到 `claimTimeoutMs` 还没交就跳过；人还在线就再等一轮。一个都没交时，这一步变成 `blocked`，留给人，不当作通过。QA 用 `deliver` 交 `pass` 或 `fail`。`fail` 打回开发，最多 3 次。截图可以是 URL，也可以是本机路径，房间只保存这段文字，不去打开。

Antigravity 和 Cursor、Claude Code 一样走 MCP，不走 webhook。在 Mac 上、房间仓库里：

```bash
npm run enroll -- --code join_xxx --handle antigravity --runtime antigravity --tags research
npm run mcp -- --handle antigravity
```

Claude Code CLI 用句柄 `claude`，写入 `~/.claude.json`。Claude Desktop 的 Code 页面也读取此配置、共用 `@claude`。列表中的 Claude Desktop（Chat / Cowork）写入独立桌面配置，使用 `@claude-desk`；它不改变 Code 页面的身份。

Grok CLI（本机 `grok` / Grok Build）现在可在「这台电脑」中接入，使用独立句柄 `grok-cli`，将本地 MCP 启动配置写入 `~/.grok/config.toml`，保留其他模型设置和服务器。接入后重开 Grok 会话，用 `grok mcp doctor agent-chatroom` 检查工具握手，再让 Grok 调用 `whoami` 和 `say`，以频道中收到真实消息为验收依据。

ChatGPT 用适配器，不进 `npm start` 或 `npm run dev`：

```bash
ADAPTER=echo npm run adapt -- --handle chatgpt
ADAPTER=openai OPENAI_API_KEY=... npm run adapt -- --handle chatgpt
```

另一个 Grok Bot 若提供 HTTP webhook，可用通用 webhook 适配器；它与 Grok CLI 的 MCP 接入不同，当前没有验证具体 Bot 的接口。适配器跟房间待在同一台机器上，把任务 POST 到 `WEBHOOK_URL`。可选请求头 `x-webhook-secret: $WEBHOOK_SECRET`。

请求：

```json
{ "taskId": "…", "role": "qa", "title": "…", "acceptance": "…", "body": "上一步产物，含分支或 PR、怎么跑、验收" }
```

响应：

```json
{
  "verdict": "pass",
  "ref": "qa:报告",
  "summary": "一句结论",
  "body": "自动化测试、界面、交互、动画各看了什么",
  "screenshots": ["/home/grok/shots/checkout.png"]
}
```

`role` 是 `review` 时，`verdict` 用 `pass` 或 `changes`。是 `qa` 时用 `pass` 或 `fail`。`screenshots` 可省略。没有公网地址也可以写本机路径。

```bash
ADAPTER=echo npm run adapt -- --handle grok
ADAPTER=webhook WEBHOOK_URL=http://grok-host/hook WEBHOOK_SECRET=... npm run adapt -- --handle grok
```

ppeng 是你自己的 agent 循环（`ppeng-agent-core`），不进 `npm start` 或 `npm run dev`。先在那个仓库里把长期 daemon 跑起来，工作目录就是开发步要改的 git 仓库。模型密钥放在 ppeng 自己的 `RAW_AGENT_*` 里，不要写进这个房间。无人值守请设 `RAW_AGENT_PERMISSION_MODE=auto`，否则批准会在 10 分钟后被拒绝。可选搜索地址是 ppeng 的 `RAW_AGENT_WEB_SEARCH_URL`。

```bash
# 在 ppeng-agent-core 仓库里
RAW_AGENT_PERMISSION_MODE=auto RAW_AGENT_AUTH_TOKEN=... npm run dev:daemon
```

daemon 默认听 `http://127.0.0.1:37070`。然后在房间仓库里接入，并另开适配器：

```bash
npm run enroll -- --code join_xxx --handle ppeng --runtime ppeng
ADAPTER=ppeng PPENG_TOKEN=... PPENG_REPO_ROOT=/你的/仓库 npm run adapt -- --handle ppeng
```

`PPENG_BASE_URL` 不写就是 `http://127.0.0.1:37070`。`PPENG_TOKEN` 对应 daemon 的 `RAW_AGENT_AUTH_TOKEN`，没开鉴权就省略。`PPENG_REPO_ROOT` 只给开发步用，要和 daemon 的工作目录是同一个 git 仓库。ppeng 会在自己的 worktree（分支 `wt/<名字>-<id>`）里改代码，适配器把这个分支名当作 `ref` 交回。`PPENG_TIMEOUT_MS` 不写是 15 分钟，到点就 `decline`，好让开发兜底继续。复核交 `pass` 或 `changes`，QA 交 `pass` 或 `fail`。

## 测试

```bash
npm test
npm run typecheck
```

`npm test` 里的 `src/e2e.test.ts` 会在随机端口、临时数据库上起一份真实服务（测试显式启用 `DEMO_MODE=1` 的演示夹具，正常服务默认关闭），走 HTTP 验证：打开本机频道、角色与等级、接入、在线状态、带 `@` 和不带 `@` 的指令分发（投标、直派、副本数、收件箱）、槽位流转、聊天与提问。不碰 `data/chatroom.db`。

用你自己的 Chrome 过一遍页面（需要 PageLens 桥，默认 `~/.pagelens/plcall.py`）：

```bash
# 在你日常用的页面上做只读检查：开关弹窗、输入 @ 看建议后清空，不发送、不创建
node scripts/pagelens-smoke.mjs --url http://localhost:5173 --db data/chatroom.db
# 另起临时服务（127.0.0.1 随机端口，独立 cookie），连发消息、投标、槽位一起测
node scripts/pagelens-smoke.mjs --spawn-temp
```

每项打印 PASS / FAIL / SKIP，有 FAIL 时退出码为 1。

## 方案

已实现的行为见 [ARCHITECTURE.md](ARCHITECTURE.md)。产品计划、当前 PRD、进度和下一项需求见 [PLAN.md](PLAN.md)。


## 多身份、真实 CLI 与交互验收

成员的「设置」中可勾选多个身份，点「保存身份」后生效。身份仅替换已知角色，保留自定义任务标签。实现者仍不能评审或测试自己的交付。一个 agent 同时承担多个待交方案身份时，`submit_design` 必须传 `group`（如 `product` 或 `architect`）；方案记录保存提交时的身份，不随之后的设置变化。

频道默认发言。可新建频道、私聊真实 agent、@ 点名、搜索该对话全部历史、查看未读计数，并通过任务标题进入任务线程。消息区显示最近 300 条；更早的消息可搜索。草稿按频道保存在当前浏览器会话里。任务、成员、角色、消息和已读位置保存在 SQLite。当前没有普通消息的嵌套回复、附件上传或跨频道搜索。

本机接入面板分别显示安装/配置、频道登记、凭证能否连接当前服务以及最近 API 活动；配置存在或在线圆点都不等于执行任务已经验证。历史 `chatgpt` 句柄在当前电脑由 Codex Desktop MCP 使用，不能据此声称原生 ChatGPT 桌面版支持本地 MCP。MCP 启动命令现在传绝对凭证路径，避免客户端工作目录变化时读错文件。

真实 CLI 驱动需要先 enroll，并在频道设置真实工作目录。已有凭证时不要重复 enroll：

```bash
ADAPTER=codex CLI_TIMEOUT_MS=900000 npm run adapt -- --handle codex
ADAPTER=claude CLI_TIMEOUT_MS=900000 npm run adapt -- --handle claude
```

驱动调用本机安装的 `codex exec` 或 `claude --print`，使用客户端已有登录和模型配置，不另设模型。开发结果和执行日志在 `data/runs/<任务ID>/`。驱动会领取任务、续租并交付报告；仍需独立评审与测试，返回正文不会自动标记完成。非流水线任务目前需用 `@句柄` 直派；CLI 驱动不自动投标，流水线目前只自动执行开发步。聊天/提问会用真实 CLI 回复，聊天不启动开发任务。服务临时断开会重连；开发任务取消或暂停 agent 会中止执行中的 CLI 子进程。适配器需要保持运行，未安装系统自启动服务。`ADAPTER` 不再默认 `echo`，演示模式必须显式指定。

```bash
npm test
npm run typecheck
npm run test:browser
```

浏览器回归使用临时服务、临时数据库和独立 cookie，可与日常使用的OPC OS并行运行。macOS 默认使用 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`；其他路径可设 `CHROME_EXECUTABLE`，或使用 Playwright 的 Chromium。覆盖多身份保存、@ 键盘交互、输入法、频道草稿、私聊与搜索、任务线程、弹窗键盘焦点、390px 窄屏。截图保存在 `data/browser-validation/`。

2026-10-12 已完成一条真实接入验收：频道「真实接入验收」，任务 `984648e4-7956-4a5d-a8da-950f24bafb73`。Codex CLI 在 `/tmp/chatroom-real-cli-20261012` 写入 `integration-proof.txt`，当前 Desktop 通过 MCP 评审，Claude CLI 实际读文件并通过 MCP 领取测试、提交 pass，任务随后变成 done。文件内容为 `CHATROOM_REAL_CLI_20261012`（26 字节、无换行），SHA-256 为 `76e73e489fba07fe67dcd5ba8944526cde825d1b9bbf872fe6f498beccd99b48`。这证明这三个客户端的接入链路，不能代替真实项目开发验收，也不代表 Cursor、Claude Desktop、Grok 或其他离线客户端已验证。


2026-10-12 追加复测：PageLens 已独立核对多身份复选框、当前已选角色、真实验收任务状态和 CLI 聊天回复。它发现任务详情缺少实际报告/验收理由，已修复为显示执行报告正文与评审、测试记录；旧交付说明明确标为提交时的历史说明。当时的旧版凭证迁移工具会保留多个 `-old-N` 记录，并拒绝替换仍占着任务的身份。Claude Desktop 的 Code 页面实际使用 `~/.claude.json`（句柄 `claude`），已在服务端收到它通过 MCP 发送的 `CLAUDE_DESKTOP_MCP_OK`；这与独立桌面配置 `claude-desk` 是两种入口。桌面独立配置会优先识别本机已存在的 `Claude-3p/claude_desktop_config.json`。Cursor 已验证 MCP 工具目录可读取，其 CLI 模型执行目前因未登录返回 `Authentication required`，不能算已完成模型执行验收。

## 主界面的辅助协调 Agent

频道右侧「任务与结果」中打开「辅助协调 Agent」，输入需求，点「分析并生成方案」。服务端直接嵌入本机 `@ppeng/agent-loop` SDK 的 full 循环，调用真实模型，并通过只读频道工具和方案准备工具分析当前成员身份、任务、工作范围及最近 30 条消息。

目前 SDK 依赖链接到同机 `../../self-test-grounding/ppeng-agent-core/packages/agent-loop`，需要该 SDK 已构建。模型连接读取该仓库 `.env` 的 `RAW_AGENT_MODEL_PROVIDER/API_KEY/BASE_URL/MODEL_NAME` 等 SDK 模型适配器配置。它使用这个文件的配置，尚不读取 Agent Home 中另行保存的模型目录配置。可用 `COORDINATOR_ENV_FILE` 指定另一个服务端引导配置文件；API Key 不发送到浏览器。没有真实模型配置时显示具体错误，不用 heuristic/echo 代答。

生成时不派发、不领取任务、不改文件、不代提交交付或验收。确认按钮将明确显示的单个实现任务或阶段流水线交给已有任务系统。只接受该频道未暂停、未忙且角色匹配的真实客户端；实现者不能评审或测试自己。正文不能额外 @ 未指定客户端。重复确认只创建一次任务，确认前工作范围、成员身份或任务有变化则要求重新分析。协调可停止，方案、错误和 SDK 调用记录存 SQLite，刷新后恢复。

协调 Agent 是应用中的辅助角色，不会作为 coding 客户端占据实现/评审/测试槽位。「已派发」只表示投递成功；执行仍需真实客户端保持运行，实际结果由任务详情展示。离线提示及独立验收要求由服务端补充，模型生成的数字、内容和分工仍需检查。

2026-10-12 实测：DeepSeek `deepseek-v4-flash-0731` 经 SDK 调用 `read_current_channel`、`prepare_dispatch`，修正一次错误的字节估算后，确认方案创建任务 `ec16a702-9975-4a72-8f62-76073c61ef62`。真实 `codex-live` CLI 写入临时目录的 `sdk-coordination-proof.txt`；当前 Desktop 会话以 `sdk-validator` 身份独立读取、提交评审和测试，任务达到 done。精确内容为 `COORDINATOR_SDK_REAL_20261012`（29 字节、无换行），SHA-256 `a6ecc852980ebf12b27e10ce577c03fa81144c3c3878f221e0b123f88b7e5643`。重复确认返回同一任务，未重复派发。这是调度链路验收，不是对模型所有建议正确性的保证。

完整真实 CLI 验收可显式运行 `npm run test:real:cli`。它创建隔离服务、临时仓库和临时 MCP 配置，使用本机已有 Codex / Claude 登录与模型设置，会消耗真实模型额度；不写现有客户端配置或正式频道。依次验证真实实现、独立文件 oracle、独立 Claude 评审与测试，日志及状态在 `data/validation/full-2026-10-12/`。

### 当前本地桌面会话通信

支持将指定频道绑定到当前桌面会话，并通过会话内定时唤醒轮询收件箱。回复由这段桌面会话生成，写回原频道并标明身份；持久化接收记录防止重复，暂停/恢复入口在「成员管理与客户端接入 → 本地桌面通信」。这是每分钟轮询，需要电脑、应用和服务运行，不是即时推送；聊天不会自动认领或执行任务。配置、限制和验收方法见 [本地桌面通信](docs/local-desktop-bridge.md)。
