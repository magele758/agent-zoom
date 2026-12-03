import { useCallback, useEffect, useRef, useState } from "react";
import {
  FORMATION_MODE_LABELS,
  type FleetNodeSummary,
  type IntakeJobView,
  type IntakeJobsListView,
  type IntakeSubmitMode,
  type PipelineExecutorOption,
} from "../../src/execution-pipeline-types";
import { request } from "./api";

export interface IntakeChatBarProps {
  projects: string[];
  fleetNodes: FleetNodeSummary[];
  executors?: PipelineExecutorOption[];
  defaultExecutorId?: string | null;
  herdrMachines?: string[];
  onTaskAdmitted: () => Promise<void> | void;
  onSelectTask?: (taskId: string) => void;
  onOpenQuickForm?: () => void;
}

const API = "/api/opc/intake";

const MODES: ReadonlyArray<{ key: IntakeSubmitMode; label: string; button: string; subtitle: string }> = [
  {
    key: "agent_home",
    label: "Agent Home 分析入队",
    button: "分析并加入 Todo",
    subtitle: "交给 Agent Home 在后台完成任务拆解、项目识别与队形模式解析，完成后自动发送到下方 Todo 列表",
  },
  {
    key: "local_cli",
    label: "本地 CLI 无头分析",
    button: "CLI 拆解入 Todo",
    subtitle: "借鉴 Orca 无头复用模式：只读调用本机订阅 CLI（不新开杂乱终端 Tab），解析后自动加入下方 Todo 列表",
  },
  {
    key: "direct",
    label: "直接加入 Todo",
    button: "直接加入 Todo",
    subtitle: "不等待 AI 分析，立即添加到下方 Todo · 待办池列表",
  },
];

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function IntakeChatBar(props: IntakeChatBarProps) {
  const { projects, executors = [], defaultExecutorId = null, onTaskAdmitted, onSelectTask, onOpenQuickForm } = props;
  const [mode, setMode] = useState<IntakeSubmitMode>("agent_home");
  const [text, setText] = useState("");
  const [projectHint, setProjectHint] = useState("");
  const [cliExecutor, setCliExecutor] = useState("auto");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [agentHomeAvailable, setAgentHomeAvailable] = useState<boolean | null>(null);
  const [localCliAvailable, setLocalCliAvailable] = useState<boolean | null>(null);
  const [jobs, setJobs] = useState<IntakeJobView[]>([]);

  const knownDoneIds = useRef<Set<string>>(new Set());
  const hydratedOnce = useRef(false);
  const onAdmittedRef = useRef(onTaskAdmitted);
  onAdmittedRef.current = onTaskAdmitted;

  const codingAgents = executors.filter((e) => e.kind === "coding_agent" && e.available);
  const defaultCodingAgent =
    (defaultExecutorId ? codingAgents.find((a) => a.id === defaultExecutorId) : null) ?? codingAgents[0] ?? null;
  const activeMode = MODES.find((m) => m.key === mode) ?? MODES[0];
  const hasAnalyzing = jobs.some((j) => j.status === "analyzing");

  const applyJobs = useCallback((data: IntakeJobsListView) => {
    setAgentHomeAvailable(data.agentHomeAvailable);
    setLocalCliAvailable(data.localPmCliAvailable);
    const nextJobs = Array.isArray(data.jobs) ? data.jobs : [];
    let newlyFinished = false;
    if (!hydratedOnce.current) {
      for (const j of nextJobs) {
        if (j.status === "done") knownDoneIds.current.add(j.id);
      }
      hydratedOnce.current = true;
    } else {
      for (const j of nextJobs) {
        if (j.status === "done" && !knownDoneIds.current.has(j.id)) {
          knownDoneIds.current.add(j.id);
          newlyFinished = true;
        }
      }
    }
    setJobs(nextJobs);
    if (newlyFinished) {
      void Promise.resolve(onAdmittedRef.current()).catch(() => {});
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let stopped = false;

    async function load() {
      try {
        const data = await request<IntakeJobsListView>(`${API}/jobs`, { signal: controller.signal });
        if (stopped || controller.signal.aborted) return;
        applyJobs(data);
      } catch {
        // tolerate transient reload
      }
    }

    void load();
    if (hasAnalyzing) {
      timer = window.setInterval(() => void load(), 2000);
    }
    return () => {
      stopped = true;
      controller.abort();
      if (timer) window.clearInterval(timer);
    };
  }, [hasAnalyzing, applyJobs]);

  async function onSubmit(event?: React.FormEvent) {
    event?.preventDefault();
    const message = text.trim();
    if (!message || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await request<{ job: IntakeJobView }>(`${API}/submit`, {
        method: "POST",
        body: JSON.stringify({
          text: message,
          projectHint: projectHint || undefined,
          mode,
          executorId: mode === "local_cli" && cliExecutor !== "auto" ? cliExecutor : null,
        }),
      });
      setText("");
      if (res.job.status === "done") {
        knownDoneIds.current.add(res.job.id);
        await Promise.resolve(onAdmittedRef.current()).catch(() => {});
      }
      setJobs((prev) => [res.job, ...prev.filter((item) => item.id !== res.job.id)].slice(0, 8));
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交任务失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  }

  async function onDismiss(jobId: string) {
    setJobs((prev) => prev.filter((item) => item.id !== jobId));
    try {
      await request(`${API}/jobs/${encodeURIComponent(jobId)}/dismiss`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    } catch {
      // ignore dismiss error
    }
  }

  // Show at most 2 active/recent jobs in a slim horizontal strip so the pinned top bar NEVER crowds the board
  const visibleJobs = [
    ...jobs.filter((j) => j.status === "analyzing"),
    ...jobs.filter((j) => j.status !== "analyzing").slice(0, 1),
  ].slice(0, 2);

  return (
    <section className="ewb-intake" aria-label="添加任务到待办">
      <header className="ewb-intake-head">
        <div className="ewb-intake-title">
          <h2>添加任务到待办</h2>
          <small>{activeMode.subtitle}</small>
        </div>
        <div className="ewb-provider-switch">
          <div className="ewb-provider-switch" role="group" aria-label="入队解析模式">
            {MODES.map((item) => {
              const available =
                item.key === "agent_home"
                  ? agentHomeAvailable
                  : item.key === "local_cli"
                    ? localCliAvailable
                    : true;
              const dotColor = available === false ? "var(--ewb-muted)" : "#1d6b3a";
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={mode === item.key}
                  style={{ borderRadius: 999 }}
                  onClick={() => setMode(item.key)}
                >
                  <span aria-hidden="true" style={{ color: dotColor }}>
                    {available === false ? "○" : "●"}
                  </span>{" "}
                  {item.label}
                </button>
              );
            })}
          </div>
          {onOpenQuickForm && (
            <button type="button" onClick={onOpenQuickForm}>
              快捷填单
            </button>
          )}
        </div>
      </header>

      {error && (
        <p role="alert" className="ewb-fallback-note">
          {error}
        </p>
      )}

      <form className="ewb-intake-composer" onSubmit={(event) => void onSubmit(event)}>
        <textarea
          aria-label="输入待办任务需求"
          aria-keyshortcuts="Meta+Enter Control+Enter"
          value={text}
          maxLength={4000}
          rows={2}
          placeholder="输入需求，自动分析并进入下方 Todo 列表…（⌘ / Ctrl + Enter 提交）"
          style={{ flex: "1 1 auto", minWidth: 0 }}
          readOnly={submitting}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        {projects.length > 0 && (
          <select
            aria-label="指定项目（选填）"
            style={{ width: "auto", maxWidth: "min(100%, 15rem)" }}
            value={projectHint}
            disabled={submitting}
            onChange={(event) => setProjectHint(event.target.value)}
          >
            <option value="">项目提示（自动识别）</option>
            {projects.map((project) => (
              <option key={project} value={project}>
                {project}
              </option>
            ))}
          </select>
        )}
        {mode === "local_cli" && (
          <select
            className="ewb-cli-executor"
            aria-label="本地无头 CLI"
            value={cliExecutor}
            disabled={submitting}
            onChange={(event) => setCliExecutor(event.target.value)}
          >
            <option value="auto">
              自动优选{defaultCodingAgent ? `（默认：${defaultCodingAgent.name}）` : ""}
            </option>
            {codingAgents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}{defaultExecutorId === agent.id ? " · 默认" : ""}
              </option>
            ))}
          </select>
        )}
        <button className="ewb-btn-primary" type="submit" disabled={submitting || !text.trim()}>
          {submitting ? "提交中…" : activeMode.button}
        </button>
      </form>

      {visibleJobs.length > 0 && (
        <div className="ewb-intake-strip-list" role="status" aria-live="polite">
          {visibleJobs.map((job) => {
            const firstTask = job.createdTasks[0];
            const formationLabel =
              firstTask && firstTask.formation && firstTask.formation !== "auto"
                ? FORMATION_MODE_LABELS[firstTask.formation] ?? firstTask.formation
                : null;
            return (
              <div
                key={job.id}
                className={`ewb-intake-strip is-${job.status}`}
                data-intake-job-status={job.status}
              >
                {job.status === "analyzing" ? (
                  <>
                    <span className="ewb-intake-dot is-pulse" aria-hidden="true" />
                    <span className="ewb-intake-strip-text">
                      <strong>{job.botName || "Agent Home"}</strong> 正在分析「{clip(job.text, 44)}」并解析模式，完成后自动进入下方 Todo 列表…
                    </span>
                  </>
                ) : job.status === "done" ? (
                  <>
                    <span className="ewb-intake-dot is-ok" aria-hidden="true" />
                    <span className="ewb-intake-strip-text">
                      <strong>{job.botName || "已完成"}</strong> 已写入{" "}
                      <strong>{job.createdTasks.length}</strong> 条待办到 Todo
                      {firstTask ? `（${firstTask.project}${formationLabel ? ` · ${formationLabel}` : ""}）` : ""}
                      {job.fallbackReason ? ` · ${job.fallbackReason}` : ""}
                    </span>
                    <div className="ewb-intake-strip-actions">
                      {job.createdTasks.slice(0, 2).map((task) => (
                        <button
                          key={task.taskId}
                          type="button"
                          className="ewb-intake-task-link"
                          onClick={() => onSelectTask?.(task.taskId)}
                          title={`打开任务详情：${task.title}`}
                        >
                          查看「{clip(task.title, 18)}」
                        </button>
                      ))}
                      <button
                        type="button"
                        className="ewb-intake-dismiss"
                        aria-label="关闭此提示"
                        onClick={() => void onDismiss(job.id)}
                      >
                        ×
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="ewb-intake-dot is-bad" aria-hidden="true" />
                    <span className="ewb-intake-strip-text">
                      分析未完成：{job.error || "请重试"}
                    </span>
                    <button
                      type="button"
                      className="ewb-intake-dismiss"
                      aria-label="关闭此提示"
                      onClick={() => void onDismiss(job.id)}
                    >
                      ×
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
