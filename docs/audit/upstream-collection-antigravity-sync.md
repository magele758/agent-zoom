# 上游采集与 Antigravity 同步审计

- 调查日期：2026-12-03（Asia/Shanghai）
- 任务：`upstream-antigravity-bridge`，run `run-0c336fddd505`，attempt `att-14166da23dfb`
- 交付状态：旧 Twitter 摘要修复和 Antigravity 文件桥接已实现，指定本地验收已完成。Agent Home 作业仍需处理 OpenAI 401；本次未解除暂停。

## Antigravity 正在更新哪些资料

| Sidecar | Cron | 已核实的输出或行为 |
| --- | --- | --- |
| `daily-report` | `0 8 * * *` | `~/developer/self-learning-ground/daily-review-learning/2026-12-03.md` 收录了 08:10 的一手信源核验与早报增量。同目录还有 HTML、发布 Markdown 和社交卡片 Markdown。 |
| `twitter-messages` | `0 */4 * * *` | Sidecar 指令要求并行读取 `following` 和 `for-you` 各 100 条。12 月 3 日根日志记录了 Twitter 超时，同一份日志还收录了 16 条 GitHub Trending 条目。 |
| `daily-chrome-review` | `0 22 * * *` | 写入 `browsing-history/YYYY-MM-DD.md`，与根日志分开。 |

依据为 `~/.gemini/config/sidecars/` 中三个 `sidecar.json` 和上述输出文件。

## 11 月 21–25 日下游为何停更

1. `信息流与 Learning 四小时摘要`（`cron_f3d690d9e2d241818520b53e2a532926`）最后一次成功运行的计划时间为 `2026-11-21T04:00:00.000Z`（上海 12:00）。它在上海时间 12:02:51 写入 `feed-2026-11-21-12.md`，这是桥接前 `~/.local/share/agent-home-workflows/outputs/` 中最新的 feed。
2. Agent Home `:37070` 的作业 `/runs` 和 `/health` 显示，之后七次运行均因 OpenAI 流式请求返回 HTTP 401 Unauthorized 被归为硬失败。最后一次失败为 `routine_run_795880f4271343aa9756b3a8772c413d`。健康状态为 `hardFailures=7`、`hardFailureThreshold=7`、`paused=true`、`pauseReason=hard_failure_threshold`。
3. 作业配置仍是 `enabled=true`，上海时间 `0 8,12,16,20 * * *`，`missedPolicy=coalesce`；`lastRunAt=2026-11-23T00:00:00.674Z`，`nextRunAt=2026-11-23T04:00:00.000Z`。部署版本 `10a4e0a93eead5c9d7976f7e6240a85967a423bb` 的 `packages/core/src/cron/routine-health.ts:90–93` 在达到阈值时暂停作业。`routine-runtime.ts:851` 在创建运行和推进计划时间前检查健康状态，所以 `nextRunAt` 停留在首次被拦住的时间点。
4. 修复前，`material-source.mjs` 只按文件名挑选已有 feed，不读取根日志。下游 `项目启发与双向评审` 另为 `enabled=false`。生成新 feed 不会解除摘要作业的健康暂停，也不会启用评审。

## Twitter 超时与飞书空卡

- 修复前，旧 LaunchAgent 和 Bash runner 均未配置此任务要求的代理变量，Python 子进程超时为 40 秒。缺少显式配置是配置缺口，不能据此判定历史请求实际走了哪条网络路径。
- `/tmp/twitter_digest_cron.log` 的 10 月 26 日记录显示，关注流命令非零退出、推荐流超时。两路均没有返回条目，飞书仍返回发送成功。10 月 28 日另有两路均超时记录。旧实现无条件调用 `send_feishu_cards()`，解释了为何抓取结果为零时仍发卡。
- Antigravity 的 12 月 3 日根日志记录 `curl: (28) Operation timed out`。抽样时，主进程和 SidecarRelay 未显示代理变量名，语言服务器分支和部分辅助进程显示了 HTTP(S) 和 NO_PROXY 变量名。样本中未看到 `TWITTER_PROXY`，也未捕获实际执行的 `twitter` 子进程。TCP 探测仅确认本机 `127.0.0.1:7897` 在探测时可连接，未证实故障请求的继承环境、路由或超时环节。
- 已安装的 `twitter_cli/client.py:111–128` 读取 `TWITTER_PROXY` 并将其作为显式代理传给 `curl_cffi`，HTTP 请求超时为 30 秒。已安装的 `curl_cffi` 默认 `trust_env=True`，文档说明其读取 `http_proxy` 和 `https_proxy`。本次提高的是旧摘要的 Python 子进程等待上限，不是 CLI 内部请求超时，也不改变 Antigravity 的进程环境。

## 文件变更

| 文件 | 变更 |
| --- | --- |
| `~/Library/LaunchAgents/com.penglei.twitter.reach.digest.plist` | 增加代理环境变量。保留 `StartInterval=14400`、`RunAtLoad=false` 和原启动参数。未重新加载 LaunchAgent。 |
| `~/developer/self-learning-ground/daily-review-learning/scripts/run_twitter_digest.sh` | 导出同一套代理环境变量；保留原工作目录、日志和 Python 调用。 |
| `~/developer/self-learning-ground/daily-review-learning/scripts/twitter_digest_cron.py` | `twitter` 子进程继承环境，等待上限改为 60 秒。新增 `--dry-run`，执行抓取与摘要但不发送飞书、不写摘要或已读状态。普通运行在没有新唯一推文时也跳过发送和状态写入，并分别记录抓取失败或零条、以及去重后无新条目。 |
| `~/.local/share/agent-home-workflows/material-source.mjs` | 读取最新的根目录 `YYYY-MM-DD.md`，在下游读取 feed 前按上海当前四小时档写入 `outputs/feed-YYYY-MM-DD-HH.md`。将来源、日报摘录、最近增量、原始链接和项目线索放在全文之前。以源文件名和原文的 SHA-256 检测同日追加；未变时不重写，有同样新或更新的非桥接 feed 时保留它。临时文件与目标同目录，权限 `0600`，以 rename 原子发布。 |
| `docs/audit/upstream-collection-antigravity-sync.md` | 记录证据、修改、验证和后续动作；为本仓唯一改动。 |

plist 和 Bash 的 `TWITTER_PROXY`、`HTTP_PROXY`、`HTTPS_PROXY`、`http_proxy`、`https_proxy` 均为 `http://127.0.0.1:7897`；`NO_PROXY` 和 `no_proxy` 均为 `127.0.0.1,localhost,open.feishu.cn,.feishu.cn,100.64.0.0/10`。不同客户端对 NO_PROXY 的 CIDR 语义可能不同；本次验证配置值，不宣称验证了每个客户端的绕行行为。

## 本地验收

| 检查 | 结果 |
| --- | --- |
| `plutil -lint`、`bash -n`、代理配置断言 | 通过。plist 返回 `OK`；单独执行 Bash 导出段，未调用会发送的 runner；核对两处七个变量。 |
| Python `py_compile` | 通过；字节码输出到临时路径。 |
| Python 无投递测试 | 通过。覆盖两路零条、全部已读、有新条目的 dry run；拦截任何发送尝试并校验状态未写入。另验证子进程 60 秒超时及继承环境。 |
| 指定代理环境下的 Python `--dry-run` | 修复前参数未识别，退出 `2`；修复后退出 `0`，关注流 50 条、推荐流 50 条、去重后 76 条新推文、6 条精读。未发送飞书、未写摘要或已读状态。 |
| `node --check material-source.mjs` | 通过。 |
| 隔离桥接测试 | 通过。覆盖选择根日志、忽略发布稿、首次生成、摘录包含完整链接、跳过非法 URL、不变时保留 mtime、同日追加（即使恢复源 mtime）后原子替换、权限 `0600`、临时文件清理、保留更新的非桥接 feed。未改真实日志。 |
| `node material-source.mjs --materials-only` | 上海时间约 11:31 退出 `0`，实生成 `~/.local/share/agent-home-workflows/outputs/feed-2026-12-03-08.md`。核对源文件哈希、上海 `08:00–12:00` 档、`08:10` 增量、前 2,750 字符内 6 个完整链接、权限 `0600` 及无残留临时文件。 |

指定的 live dry run 清除了 `SSL_CERT_FILE`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE`，显式设置大小写中的 `HTTP_PROXY` 和 `HTTPS_PROXY`，直接执行 Python。此检查证明两路可抓取；它未显式设置 `TWITTER_PROXY`、未执行 runner，也不验证 Antigravity 的实际请求路径。

`--materials-only` 仍记录两个基线已有的独立错误：`Error: Missing 内容审稿与发布清单`、`Error: Missing CubeSandbox 四小时巡检`。它们未阻止 feed 生成，且未在本任务中修复。该模式跳过群消息阶段，但已有逻辑仍可进行健康探测、写本地状态及按需 PATCH 作业输入；不等同于只读检查。本次未重启 Agent Home，未解除健康暂停、启用作业或发送测试卡片。

## 后续动作

1. 修复 Agent Home 的 OpenAI 401；凭据恢复后，由协调者决定何时解除健康暂停并核对下一次计划是否推进。是否启用下游评审另行决定。
2. 独立核实 Antigravity 启动的 `twitter` 子进程实际继承的代理配置和连接路径，只记录诊断所需信息，不记录凭据。旧摘要 plist 如需重新加载，由协调者安排；本次未重载或手动触发发送。
3. 轮换旧 Python 脚本内硬编码回退值对应的飞书 webhook，迁移到受控配置。此次未修改或验证该凭据。
