import type { DirectHerdrDispatchRecord, HerdrWorkspacePresence, PastHerdrWorkspace } from "../../src/execution-pipeline-types";

export function workspaceLabel(state?: HerdrWorkspacePresence) {
  if (state?.tab === "open") return state.process === "ended" ? "标签仍在，进程已结束" : "工作区标签已打开";
  if (state?.process === "live") return state.tab === "closed" ? "标签已关闭，终端仍在后台" : "终端在运行，桌面状态未知";
  if (state?.tab === "closed") return state.process === "unknown" ? "标签已关闭，进程状态未知" : "任务工作区已关闭";
  return state?.process === "ended" ? "进程已结束，桌面状态未知" : "工作区状态待核实";
}

export function HerdrWorkspacePanel({ direct, presence, history, busy, onFocus, onClose, onStart, onRefresh }: {
  direct: DirectHerdrDispatchRecord; presence?: HerdrWorkspacePresence; history?: PastHerdrWorkspace[];
  busy: boolean; onFocus: () => void; onClose: () => void; onStart: () => void; onRefresh: () => void;
}) {
  const tabOpen = presence?.tab === "open";
  const live = presence?.process === "live";
  return <section className="ewb-herdr-workspace" aria-label="Herdr 工作区">
    <div className="ewb-section-head">
      <strong>{direct.herdrTerminal ? workspaceLabel(presence) : "尚未创建工作区"}</strong>
      <button type="button" disabled={busy} onClick={onRefresh}>刷新工作区状态</button>
    </div>
    {tabOpen && <p>{presence?.spaceName ?? direct.herdrSpaceName} · 终端 <code>{direct.herdrTerminal}</code></p>}
    {presence?.tab === "closed" && presence.spaceId && <p>原项目空间「{presence.spaceName || presence.spaceId}」仍可打开。</p>}
    {!presence ? <p>服务尚未返回工作区状态。更新并重载本机 OPC OS 服务后可操作工作区。</p>
      : presence.tab === "unknown" && <p>暂时无法核实 Herdr 桌面中的标签。</p>}
    <div className="ewb-workspace-actions">
      {(tabOpen || presence?.spaceId) && <button type="button" disabled={busy} onClick={onFocus}>
        {tabOpen ? "打开原会话" : "打开原项目空间"}
      </button>}
      {(tabOpen || live) && <button type="button" disabled={busy} onClick={onClose}>
        {tabOpen ? "关闭本任务会话" : "结束后台终端"}
      </button>}
      <button type="button" className="ewb-btn-primary" disabled={busy || !presence} onClick={onStart}>
        {live ? "结束旧会话并开启新工作区" : presence?.process === "unknown" ? "替换旧会话并开启新工作区" : "开启新工作区"}
      </button>
    </div>
    {history && history.length > 0 && <details>
      <summary>历史工作区（{history.length}）</summary>
      {history.map((run) => <div className="ewb-past-workspace" key={`${run.dispatchedAt}/${run.herdrTerminal}`}>
        <strong>{run.herdrSpaceName || run.executorName}</strong>
        <span>{new Date(run.dispatchedAt).toLocaleString("zh-CN")} · {run.executorName} · 原终端 {run.herdrTerminal}</span>
        <code>{run.repoPath}</code>
        {run.lastScreen && <details><summary>最后的终端输出</summary><pre className="ewb-log-tail">{run.lastScreen}</pre></details>}
      </div>)}
    </details>}
  </section>;
}
