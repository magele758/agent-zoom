import { useState } from "react";
import type { DirectHerdrDispatchRecord, HerdrWorkspacePresence, PastHerdrWorkspace } from "../../src/execution-pipeline-types";
import { request } from "./api";

export function workspaceLabel(state?: HerdrWorkspacePresence) {
  if (state?.tab === "open") return state.process === "ended" ? "标签仍在，进程已结束" : "工作区标签已打开";
  if (state?.process === "live") return state.tab === "closed" ? "标签已关闭，终端仍在后台" : "终端在运行，桌面状态未知";
  if (state?.tab === "closed") return state.process === "unknown" ? "标签已关闭，进程状态未知" : "任务工作区已关闭";
  return state?.process === "ended" ? "进程已结束，桌面状态未知" : "工作区状态待核实";
}

export function HerdrWorkspacePanel({ direct, presence, history, busy, runId, repoPath, onFocus, onClose, onStart, onRefresh }: {
  direct: DirectHerdrDispatchRecord; presence?: HerdrWorkspacePresence; history?: PastHerdrWorkspace[];
  busy: boolean; runId?: string | null; repoPath?: string | null;
  onFocus: () => void; onClose: () => void; onStart: () => void; onRefresh: () => void;
}) {
  const [modBusy, setModBusy] = useState(false);
  const [modNotice, setModNotice] = useState<{ text: string; isError: boolean } | null>(null);

  const tabOpen = presence?.tab === "open";
  const live = presence?.process === "live";
  const effectiveRunId =
    runId ??
    presence?.activeRunId ??
    direct.activeRunId ??
    direct.delivery?.activeRunId ??
    direct.delivery?.pendingRunId ??
    null;

  const childWorkers = presence?.childWorkers ?? [];
  const liveChildren = childWorkers.filter((w) => w.state === "live");
  const hiddenChildren = liveChildren.filter((w) => w.hidden);
  const sortedChildWorkers = [...childWorkers].sort((a, b) => {
    const rank = (w: typeof a) => (w.state === "live" ? (w.hidden ? 0 : 1) : w.state === "unknown" ? 2 : 3);
    return rank(a) - rank(b);
  });
  const visibleChildWorkers = sortedChildWorkers.slice(0, 8);
  const hiddenOverflowCount = Math.max(0, sortedChildWorkers.length - visibleChildWorkers.length);

  const handleOpenGraph = async () => {
    if (modBusy) return;
    setModBusy(true);
    setModNotice(null);
    try {
      await request("/api/opc/herdr/open-graph", {
        method: "POST",
        body: JSON.stringify({
          spaceId: presence?.spaceId ?? direct.herdrSpaceId ?? undefined,
          runId: effectiveRunId ?? undefined,
          repoPath: (repoPath ?? direct.repoPath) || undefined,
        }),
      });
      setModNotice({ text: "已在 Herdr 打开拓扑图", isError: false });
    } catch (cause) {
      setModNotice({ text: cause instanceof Error ? cause.message : "打开 Herdr 拓扑图失败", isError: true });
    } finally {
      setModBusy(false);
    }
  };

  const handleOpenWorkers = async () => {
    if (modBusy) return;
    setModBusy(true);
    setModNotice(null);
    try {
      await request("/api/opc/herdr/open-workers", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setModNotice({ text: "已在 Herdr 打开 Worker 实况墙", isError: false });
    } catch (cause) {
      setModNotice({ text: cause instanceof Error ? cause.message : "打开 Worker 实况墙失败", isError: true });
    } finally {
      setModBusy(false);
    }
  };

  const handleFocusChildWorker = async (address: string, label: string) => {
    if (!address || modBusy) return;
    setModBusy(true);
    setModNotice(null);
    try {
      await request("/api/opc/herdr/focus", {
        method: "POST",
        body: JSON.stringify({ address }),
      });
      setModNotice({ text: `已切到子 Worker 终端 ${label}`, isError: false });
    } catch (cause) {
      setModNotice({ text: cause instanceof Error ? cause.message : `切换终端 ${address} 失败`, isError: true });
    } finally {
      setModBusy(false);
    }
  };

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
      <button type="button" disabled={busy || modBusy} onClick={() => void handleOpenGraph()}>
        Herdr 拓扑图 ↗
      </button>
      <button type="button" disabled={busy || modBusy} onClick={() => void handleOpenWorkers()}>
        Worker 实况墙 ↗
      </button>
    </div>
    {modNotice && (
      <p
        className={`ewb-banner ${modNotice.isError ? "is-error" : "is-ok"}`}
        role={modNotice.isError ? "alert" : "status"}
      >
        {modNotice.text}
      </p>
    )}
    {childWorkers.length > 0 && (
      <div className="ewb-child-workers" aria-label="子 Worker 状态">
        <div className="ewb-child-workers-meta">
          子 Worker：{liveChildren.length} 运行中{hiddenChildren.length > 0 ? `（${hiddenChildren.length} 隐藏）` : ""} / 共 {childWorkers.length}
        </div>
        <div className="ewb-v3-run-workers">
          {visibleChildWorkers.map((w, idx) => {
            const label = w.name || w.address;
            const statusText = w.rawStatus || w.state;
            const cls = `ewb-worker-chip${w.hidden ? " is-hidden" : ""}`;
            const content = (
              <>
                <span>{label}</span>
                {w.hidden && <span className="ewb-worker-hidden-tag">hidden</span>}
                <span>{statusText}</span>
              </>
            );
            if (w.state === "live" && w.address) {
              return (
                <button
                  key={w.address || `${label}-${idx}`}
                  type="button"
                  className={cls}
                  disabled={busy || modBusy}
                  title={`点击切换到终端 ${w.address}${w.hidden ? "（隐藏）" : ""}`}
                  onClick={() => void handleFocusChildWorker(w.address, label)}
                >
                  {content}
                </button>
              );
            }
            return (
              <span key={w.address || `${label}-${idx}`} className={cls} title={w.address || undefined}>
                {content}
              </span>
            );
          })}
          {hiddenOverflowCount > 0 && (
            <span className="ewb-worker-chip">+{hiddenOverflowCount} 更多</span>
          )}
        </div>
      </div>
    )}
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
