import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  DELIVERY_CLOSEOUT_LABELS,
  FORMATION_MODES,
  FORMATION_MODE_LABELS,
  HERDR_CLOSEOUT_LABELS,
  HERDR_CLOSEOUT_MODES,
  HERDR_ISOLATION_LABELS,
  HERDR_ISOLATION_MODES,
  PIPELINE_STAGE_LABELS,
  TASK_ORIGIN_SOURCE_LABELS,
  TASK_RISK_TIER_LABELS,
  WORKING_SUBPHASE_LABELS,
  isArchivedTaskStatus,
  isCompletedFinishStatus,
  type AvailableRepoOption,
  directVerifyCommand,
  herdrWorkspaceKey,
  resolveCloseoutRules,
  type DirectDispatchDeliveryInfo,
  type FleetNodeSummary,
  type FormationMode,
  type HerdrCloseoutMode,
  type HerdrFlowDispatchParams,
  type HerdrIsolationMode,
  type PipelineDeliverySettings,
  type PipelineExecutorOption,
  type PipelineStage,
  type RepoCloseoutOverride,
  type RepoMatchSource,
  type RepoQualityGateOverride,
  type ReviseTaskResult,
  type TaskPipelineMetadata,
} from "../../src/execution-pipeline-types";
import type { HflowV3RunProjection } from "../../src/hflow-v3-fusion-types";
import type { PlanningTask } from "../../src/task-planning-types";
import { request } from "./api";
import { HflowGraphPanel } from "./HflowGraphPanel";
import { HerdrWorkspacePanel } from "./HerdrWorkspacePanel";
import { RepoRecognition } from "./RepoRecognition";
import { TaskCloseoutPanel } from "./TaskCloseoutPanel";
import { repoRecommendationPatch } from "./repo-recognition";

export interface RepoDeliveryPolicyItem {
  repo: string;
  protectedRepo: boolean;
  autoPush: boolean;
  defaultHost: string;
  closeoutMode?: RepoCloseoutOverride;
  qualityGate?: RepoQualityGateOverride;
  defaultVerifyCommand?: string | null;
  updatedAt: string;
}

export interface WorkbenchCardItem extends PlanningTask {
  stage: PipelineStage;
  pipeline: TaskPipelineMetadata;
}

export interface PipelineTaskDrawerProps {
  task: WorkbenchCardItem | null;
  fleetNodes: FleetNodeSummary[];
  executors: PipelineExecutorOption[];
  defaultExecutorId?: string | null;
  herdrMachines?: string[];
  deliverySettings?: PipelineDeliverySettings;
  repoPolicies?: RepoDeliveryPolicyItem[];
  availableRepos?: AvailableRepoOption[];
  onOpenDeliveryPolicy?: () => void;
  onSetDefaultExecutor?: (executorId: string | null) => Promise<void> | void;
  onRescanExecutors?: () => Promise<void> | void;
  onArchiveTask?: (task: WorkbenchCardItem) => Promise<void>;
  onUnarchiveTask?: (task: WorkbenchCardItem) => Promise<void>;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

const BASE = "/api/opc/pipeline/tasks/";
const MODE_CHOICES: FormationMode[] = ["pair", "race", "relay", "decompose"];

type TailView = { output?: string; logTail?: string[]; worker?: string | null; batchId?: string | null };
type LiveStatusView = {
  status: string;
  rawState: string;
  screen: string;
  herdrTerminal: string | null;
  herdrSpaceName: string | null;
  delivery?: DirectDispatchDeliveryInfo | null;
  autoFinished?: boolean;
};

const DIRECT_STATUS_LABELS: Record<string, { label: string; cls: string }> = {
  queued: { label: "排队等待空位", cls: "is-queued" },
  dispatched: { label: "已派发", cls: "is-qa" },
  running: { label: "运行中", cls: "is-qa" },
  done: { label: "已完成", cls: "is-ok" },
  blocked: { label: "需确认/阻塞", cls: "is-warn" },
  failed: { label: "异常退出", cls: "is-bad" },
  stopped: { label: "已停止", cls: "is-warn" },
};

function queueBadgeLabel(direct: { queuePosition?: number | null; queueHost?: string | null }): string {
  const pos = typeof direct.queuePosition === "number" ? ` #${direct.queuePosition}` : "";
  const host = direct.queueHost?.trim() || "待分配";
  return `排队中${pos} · ${host}`;
}

function formatStamp(iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const CALLBACK_EVENT_LABELS: Record<string, string> = {
  started: "已派发",
  progress: "进展",
  verify_passed: "硬验收通过",
  verify_failed: "硬验收失败",
  audit_passed: "异构审计 PASS",
  audit_failed: "异构审计阻断",
  awaiting_closeout: "待落盘合并",
  pr_open: "PR 已创建",
  merged: "已合并落盘",
  completed: "已完成交付",
  failed: "执行失败",
  process_exited: "进程退出",
};

const CALLBACK_SOURCE_LABELS: Record<string, string> = {
  agent_hook: "Agent 反钩子",
  shell_trap: "进程退出钩子",
  bot_hook: "Bot 反钩子",
  reconciler: "巡检回流",
};

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function externalUrl(raw?: string | null): string {
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

function cleanAnsi(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "");
}

const REPO_MATCH_BADGES: Record<RepoMatchSource, { label: string; className: string }> = {
  content_match: { label: "自动定位", className: "is-ok" },
  project_exact: { label: "项目绑定", className: "is-neutral" },
  explicit: { label: "手动指定", className: "is-explicit" },
  fallback: { label: "兜底目录", className: "is-fallback" },
};

function repoChipLabel(name: string, repoPath: string): string {
  const clean = name.trim();
  if (clean) return clean;
  return repoPath.split("/").filter(Boolean).at(-1) ?? repoPath;
}

function formatExecutorOptionLabel(executor: PipelineExecutorOption, isPinnedDefault: boolean): string {
  const base = executor.modelId ? `${executor.name} [${executor.modelId}]` : executor.name;
  const tags: string[] = [];
  if (executor.healthStatus === "blocked") {
    tags.push("配额退避");
  } else if (executor.degraded || executor.healthStatus === "degraded") {
    tags.push("降级");
  }
  if (isPinnedDefault) {
    tags.push("默认");
  }
  return tags.length > 0 ? `${base} · ${tags.join(" · ")}` : base;
}

export function PipelineTaskDrawer(props: PipelineTaskDrawerProps) {
  return props.task ? <OpenTaskDrawer key={props.task.id} {...props} task={props.task} /> : null;
}

function OpenTaskDrawer({
  task,
  fleetNodes,
  executors,
  defaultExecutorId,
  herdrMachines = [],
  deliverySettings,
  repoPolicies = [],
  availableRepos = [],
  onOpenDeliveryPolicy,
  onSetDefaultExecutor,
  onRescanExecutors,
  onArchiveTask,
  onUnarchiveTask,
  onClose,
  onRefresh,
}: PipelineTaskDrawerProps & { task: WorkbenchCardItem }) {
  const titleId = useId();
  const executorSelectId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const pipeline = task.pipeline;
  const design = pipeline.design;
  const execution = pipeline.execution;
  const direct = pipeline.directDispatch;
  const gtm = pipeline.gtmSource;

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [savingDefault, setSavingDefault] = useState(false);
  const [graphOpen, setGraphOpen] = useState(true);

  // Simplified dispatch state (executor + target dir + optional herdr-flow params)
  const [executorId, setExecutorId] = useState<string>(pipeline.executorId ?? "auto");
  const [cwd, setCwd] = useState<string>(pipeline.herdrFlow?.cwd ?? pipeline.resolvedRepoPath ?? "");
  const cwdEditedRef = useRef(false);
  const [flowMode, setFlowMode] = useState<FormationMode>(pipeline.herdrFlow?.mode ?? (pipeline.formation !== "auto" ? pipeline.formation : "auto"));
  const [flowIsolation, setFlowIsolation] = useState<HerdrIsolationMode>(pipeline.herdrFlow?.isolation ?? "auto");
  const [flowCloseout, setFlowCloseout] = useState<HerdrCloseoutMode>(pipeline.herdrFlow?.closeout ?? "auto");
  const [flowHost, setFlowHost] = useState<string>(pipeline.herdrFlow?.host ?? (pipeline.targetHost !== "auto" ? pipeline.targetHost : "auto"));
  const [flowVerify, setFlowVerify] = useState<string>(pipeline.herdrFlow?.verify ?? task.verifyCommand ?? "");
  const [flowPaths, setFlowPaths] = useState<string>(pipeline.herdrFlow?.paths ?? "");

  // Design & live follow-up state
  const [markdown, setMarkdown] = useState(design?.designMarkdown ?? "");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [escalation, setEscalation] = useState<FormationMode>("pair");
  const [tail, setTail] = useState(direct?.lastScreen ?? "");
  const [followup, setFollowup] = useState("");
  const [applyPush, setApplyPush] = useState(false);
  useEffect(() => setFollowup(""), [direct?.dispatchedAt, direct?.herdrTabId]);
  const [applying, setApplying] = useState(false);
  const [waivingUi, setWaivingUi] = useState(false);
  const [closeoutError, setCloseoutError] = useState("");
  const [v3Run, setV3Run] = useState<HflowV3RunProjection | null>(null);
  const [focusingWorker, setFocusingWorker] = useState<string | null>(null);
  const followupRef = useRef<HTMLInputElement>(null);

  // Inline task editing & Bot revision state
  const [editingTask, setEditingTask] = useState(false);
  const [editTitle, setEditTitle] = useState(task.title);
  const [editDescription, setEditDescription] = useState(task.description ?? "");
  const [editVerify, setEditVerify] = useState(task.verifyCommand ?? "");
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseInstruction, setReviseInstruction] = useState("");
  const [reviseMode, setReviseMode] = useState<"agent_home" | "local_cli">("agent_home");
  const [revising, setRevising] = useState(false);
  const [repoJustSwitched, setRepoJustSwitched] = useState(false);

  const repoMatchBadge = pipeline.repoMatchSource ? REPO_MATCH_BADGES[pipeline.repoMatchSource] : null;
  const repoCandidates = (pipeline.repoCandidates ?? []).slice(0, 4);
  const showRepoMatch = Boolean(repoMatchBadge || pipeline.repoMatchReason || repoCandidates.length > 0 || availableRepos.length > 0);
  const matchedCatalogRepo = useMemo(
    () => availableRepos.find((r) => cwd.trim() ? r.repoPath === cwd.trim() : r.name.toLowerCase() === task.project.trim().toLowerCase()) ?? null,
    [availableRepos, cwd, task.project],
  );

  useEffect(() => {
    setEditTitle(task.title);
    setEditDescription(task.description ?? "");
    setEditVerify(task.verifyCommand ?? "");
  }, [task.id, task.title, task.description, task.verifyCommand]);

  useEffect(() => {
    if (cwdEditedRef.current) return;
    setCwd(pipeline.herdrFlow?.cwd ?? pipeline.resolvedRepoPath ?? "");
  }, [task.id, pipeline.resolvedRepoPath, pipeline.herdrFlow?.cwd]);

  const delivery = direct?.delivery ?? null;
  const workspace = pipeline.workspacePresence;
  const resolvedRunId =
    execution?.runId ??
    direct?.activeRunId ??
    direct?.delivery?.activeRunId ??
    direct?.delivery?.pendingRunId ??
    workspace?.activeRunId ??
    null;
  const isHerdr = direct?.channel === "herdr_coding_agent";
  const isTerminalBlocked = direct?.status === "blocked" || workspace?.rawStatus === "blocked";
  const resumeSession = isHerdr && workspace?.process === "ended" && direct.launchAdapterMode === "print_session" && Boolean(direct.cliSessionId);
  const canSendFollowup = direct?.channel === "agent_home_bot" ? Boolean(direct.botId)
    : resumeSession || (workspace?.process === "live" && direct?.launchAdapterMode !== "print_session");
  const hasMergedCommit = delivery?.state === "merged" && Boolean(delivery.commitSha);

  useEffect(() => {
    if (!resolvedRunId) {
      setV3Run(null);
      return;
    }
    setV3Run((prev) => (prev && prev.runId === resolvedRunId ? prev : null));
    const controller = new AbortController();
    let active = true;
    void request<{ ok: true; run: HflowV3RunProjection }>(
      `/api/opc/hflow/runs/${encodeURIComponent(resolvedRunId)}/summary`,
      { signal: controller.signal },
    )
      .then((res) => {
        if (active && !controller.signal.aborted) {
          setV3Run(res.run ?? null);
        }
      })
      .catch(() => {
        if (active && !controller.signal.aborted) {
          setV3Run(null);
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [resolvedRunId, direct?.updatedAt, execution?.updatedAt, task.updatedAt]);

  const effectiveDelivery: DirectDispatchDeliveryInfo | null = useMemo(() => {
    if (delivery) {
      return {
        ...delivery,
        deliveryEngine: delivery.deliveryEngine ?? v3Run?.delivery ?? null,
        uiVerify: delivery.uiVerify ?? v3Run?.uiVerify ?? null,
        activeRunId: delivery.activeRunId ?? resolvedRunId,
      };
    }
    if (v3Run && (v3Run.delivery?.status === "needs_human" || v3Run.uiVerify?.blocked)) {
      return {
        state: v3Run.uiVerify?.blocked ? "verify_failed" : "awaiting_closeout",
        phase: v3Run.uiVerify?.blocked ? "ui_blocked" : "needs_human",
        activeRunId: v3Run.runId,
        deliveryEngine: v3Run.delivery,
        uiVerify: v3Run.uiVerify,
        checkedAt: v3Run.updatedAt,
      };
    }
    return null;
  }, [delivery, v3Run, resolvedRunId]);

  const v3DoneShards = useMemo(
    () => (v3Run ? v3Run.attempts.filter((a) => /^(done|completed|passed|ok|merged|succeeded)$/i.test(a.status)).length : 0),
    [v3Run],
  );

  const v3WorkerChips = useMemo(() => {
    if (!v3Run) return [];
    const children = workspace?.childWorkers ?? [];
    const matchedChildAddresses = new Set<string>();
    const matchedChildAttemptIds = new Set<string>();
    const chips: Array<{
      key: string;
      label: string;
      runner: string | null;
      status: string;
      hidden: boolean;
      address: string | null;
      title: string;
    }> = [];

    for (const attempt of v3Run.attempts) {
      const matchedChild = children.find(
        (c) =>
          (attempt.terminalId && c.address === attempt.terminalId) ||
          (attempt.attemptId && c.attemptId === attempt.attemptId),
      );
      if (matchedChild) {
        if (matchedChild.address) matchedChildAddresses.add(matchedChild.address);
        if (matchedChild.attemptId) matchedChildAttemptIds.add(matchedChild.attemptId);
      }
      const address = (attempt.terminalId || matchedChild?.address || "").trim() || null;
      const attemptLabel =
        attempt.taskId && attempt.role && attempt.taskId !== attempt.role
          ? `${attempt.taskId} · ${attempt.role}`
          : attempt.taskId || attempt.role || attempt.attemptId;
      const label = matchedChild?.name || attemptLabel;
      const runner = attempt.runner?.trim() || null;
      const status = matchedChild?.rawStatus || attempt.status || matchedChild?.state || "unknown";
      const hidden = Boolean(matchedChild?.hidden);
      chips.push({
        key: `attempt:${attempt.attemptId || attempt.taskId || address || chips.length}`,
        label,
        runner,
        status,
        hidden,
        address,
        title: [
          label,
          attempt.role && !label.includes(attempt.role) ? `角色 ${attempt.role}` : "",
          runner ? `Runner ${runner}` : "",
          status,
          address ? `终端 ${address}` : "",
          hidden ? "隐藏 Worker" : "",
        ].filter(Boolean).join(" · "),
      });
    }

    for (const child of children) {
      if (
        (child.address && matchedChildAddresses.has(child.address)) ||
        (child.attemptId && matchedChildAttemptIds.has(child.attemptId))
      ) {
        continue;
      }
      const address = child.address?.trim() || null;
      const label = child.name || child.taskId || child.address;
      const status = child.rawStatus || child.state;
      chips.push({
        key: `child:${child.address || child.attemptId || chips.length}`,
        label,
        runner: null,
        status,
        hidden: Boolean(child.hidden),
        address,
        title: [
          label,
          status,
          address ? `终端 ${address}` : "",
          child.hidden ? "隐藏 Worker" : "",
        ].filter(Boolean).join(" · "),
      });
    }

    return chips;
  }, [v3Run, workspace?.childWorkers]);
  const isArchived = isArchivedTaskStatus(task.status);
  const canArchive = isCompletedFinishStatus(task.status);
  const url = externalUrl(gtm?.sourceUrl);
  const prUrl = externalUrl(execution?.closeout?.prUrl ?? delivery?.prUrl ?? task.prUrl);
  const id = encodeURIComponent(task.id);

  const repoPolicy = repoPolicies.find((p) => p.repo === task.project);
  const dispatchPolicy = resolveCloseoutRules(deliverySettings, repoPolicy, flowCloseout);
  const sessionPolicy = resolveCloseoutRules(deliverySettings, repoPolicy, (direct?.herdrFlowParams ?? pipeline.herdrFlow)?.closeout);
  const verifyCommand = directVerifyCommand(direct?.herdrFlowParams?.verify, task.verifyCommand, repoPolicy?.defaultVerifyCommand);
  useEffect(() => {
    setApplyPush(sessionPolicy.autoPush);
  }, [sessionPolicy.autoPush]);

  useEffect(() => {
    setMarkdown(design?.designMarkdown ?? "");
  }, [design?.designMarkdown]);

  useEffect(() => {
    setTail(direct?.lastScreen ?? "");
  }, [direct?.dispatchedAt, direct?.lastScreen]);

  useEffect(() => {
    const previousFocus = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const controls = Array.from(dialogRef.current.querySelectorAll<HTMLElement | SVGElement>(
        'button:enabled, select:enabled, textarea:enabled, input:enabled, a[href], summary, .hfg-viewport[tabindex="0"], .hfg-node[tabindex="0"]',
      ));
      const active = document.activeElement;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!controls.some((control) => control === active) || active === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const codingAgents = useMemo(() => executors.filter((e) => e.kind === "coding_agent"), [executors]);
  const bots = useMemo(() => executors.filter((e) => e.kind === "bot"), [executors]);
  const pinnedDefaultId = deliverySettings?.defaultExecutorId?.trim() || null;
  const effectiveDefaultExecutor = useMemo(() => {
    const targetId = defaultExecutorId ?? pinnedDefaultId;
    return (targetId ? executors.find((e) => e.id === targetId) : null) ?? executors[0] ?? null;
  }, [executors, defaultExecutorId, pinnedDefaultId]);
  const pinnedDefaultExecutor = useMemo(
    () => (pinnedDefaultId ? executors.find((e) => e.id === pinnedDefaultId) ?? null : null),
    [executors, pinnedDefaultId],
  );
  const selectedExecutor = useMemo(() => {
    if (executorId === "auto") {
      return effectiveDefaultExecutor;
    }
    return executors.find((e) => e.id === executorId) ?? null;
  }, [executorId, executors, effectiveDefaultExecutor]);
  const isBotSelected = selectedExecutor?.kind === "bot";
  const isSelectedPinnedDefault = executorId !== "auto" && pinnedDefaultId === executorId;
  const targetPinId = executorId !== "auto" ? executorId : effectiveDefaultExecutor?.id ?? null;
  const canPinDefault = Boolean(onSetDefaultExecutor && targetPinId && targetPinId !== pinnedDefaultId);

  const hostOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of herdrMachines) if (m && m !== "local" && m !== "auto") set.add(m);
    for (const node of fleetNodes) {
      if (!node.isLocal && node.hostAlias && node.hostAlias !== "auto" && node.hostAlias !== "local") {
        set.add(node.hostAlias);
      }
    }
    if (flowHost && flowHost !== "auto" && flowHost !== "local") set.add(flowHost);
    return [...set];
  }, [herdrMachines, fleetNodes, flowHost]);

  const optionalSummary = useMemo(() => {
    const tags: string[] = [];
    if (flowMode !== "auto") tags.push(`队形 ${flowMode}`);
    if (flowIsolation !== "auto") tags.push(`隔离 ${flowIsolation}`);
    if (flowCloseout !== "auto") tags.push(flowCloseout === "auto_push" ? "自动合+push" : "仅收尾计划");
    if (flowHost !== "auto") tags.push(`主机 ${flowHost}`);
    if (flowVerify.trim()) tags.push("自定义验收");
    if (flowPaths.trim()) tags.push("限定路径");
    return tags;
  }, [flowMode, flowIsolation, flowCloseout, flowHost, flowVerify, flowPaths]);

  const buildHerdrFlowPayload = (opts?: { includeExplicitCwd?: boolean }): HerdrFlowDispatchParams => {
    const payload: HerdrFlowDispatchParams = {};
    if (flowMode !== "auto") payload.mode = flowMode;
    if (flowIsolation !== "auto") payload.isolation = flowIsolation;
    if (flowCloseout !== "auto") payload.closeout = flowCloseout;
    if (flowHost !== "auto") payload.host = flowHost;
    if (flowVerify.trim()) payload.verify = flowVerify.trim();
    if (flowPaths.trim()) payload.paths = flowPaths.trim();
    // Only persist explicit cwd when the user intentionally typed/edited the path
    // or an explicit override already existed — never lock auto-resolved cwd on executor change!
    const hadExplicitCwd = Boolean(pipeline.herdrFlow?.cwd?.trim());
    if ((opts?.includeExplicitCwd ?? (cwdEditedRef.current || hadExplicitCwd)) && cwd.trim()) {
      payload.cwd = cwd.trim();
    }
    return payload;
  };

  const run = async (path: string, method = "POST", body?: unknown, successMsg?: string) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (successMsg) setNotice(successMsg);
      await onRefresh();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const post = (suffix: string, body?: unknown, successMsg?: string) => run(`${BASE}${id}/${suffix}`, "POST", body, successMsg);

  const applyRepoRecommendation = async (repo: AvailableRepoOption) => {
    const saved = await run(`${BASE}${id}/config`, "PATCH", repoRecommendationPatch(repo, pipeline),
      `已采用 ${repo.name}，${direct ? "下次派发将使用此目录" : "已更新目标工作目录"}。`);
    if (saved) {
      cwdEditedRef.current = false;
      setCwd(repo.repoPath);
      setRepoJustSwitched(false);
    }
    return saved;
  };

  const persistConfig = async (overrides?: {
    executorId?: string;
    herdrFlow?: HerdrFlowDispatchParams;
    project?: string;
    title?: string;
    description?: string;
    verifyCommand?: string;
    clearExplicitCwd?: boolean;
    successMsg?: string;
  }) => {
    const nextExec = overrides?.executorId ?? executorId;
    const nextFlow = overrides?.herdrFlow ?? buildHerdrFlowPayload();
    await run(
      `${BASE}${id}/config`,
      "PATCH",
      {
        executorId: nextExec === "auto" ? null : nextExec,
        herdrFlow: nextFlow,
        ...(overrides?.project !== undefined ? { project: overrides.project } : {}),
        ...(overrides?.title !== undefined ? { title: overrides.title } : {}),
        ...(overrides?.description !== undefined ? { description: overrides.description } : {}),
        ...(overrides?.verifyCommand !== undefined ? { verifyCommand: overrides.verifyCommand } : {}),
        ...(overrides?.clearExplicitCwd ? { clearExplicitCwd: true } : {}),
      },
      overrides?.successMsg,
    );
  };

  const handleSelectRepo = async (repoName: string, repoPath: string) => {
    cwdEditedRef.current = false;
    setCwd(repoPath);
    setRepoJustSwitched(true);
    const nextFlow = buildHerdrFlowPayload({ includeExplicitCwd: false });
    await persistConfig({
      project: repoName,
      herdrFlow: nextFlow,
      clearExplicitCwd: true,
      successMsg: `已切换目标仓库为 ${repoName}（${repoPath}）`,
    });
  };

  const handleResetAutoRepo = async () => {
    cwdEditedRef.current = false;
    setRepoJustSwitched(false);
    const nextFlow = buildHerdrFlowPayload({ includeExplicitCwd: false });
    await persistConfig({
      herdrFlow: nextFlow,
      clearExplicitCwd: true,
      successMsg: "已清除手动目录锁定，恢复自动定位",
    });
  };

  const handleSaveTaskEdits = async () => {
    const trimmedTitle = editTitle.trim();
    if (!trimmedTitle) {
      setError("任务标题不能为空");
      return;
    }
    await persistConfig({
      title: trimmedTitle,
      description: editDescription.trim(),
      verifyCommand: editVerify.trim(),
      successMsg: "已保存任务标题与摘要",
    });
    setEditingTask(false);
  };

  const handleReviseWithBot = async (opts?: { useCurrentRepo?: boolean; customInstruction?: string }) => {
    setRevising(true);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const targetRepo = opts?.useCurrentRepo
        ? matchedCatalogRepo ?? (cwd.trim() ? { name: task.project, repoPath: cwd.trim() } : null)
        : null;
      const res = await request<ReviseTaskResult>(`${BASE}${id}/revise`, {
        method: "POST",
        body: JSON.stringify({
          instruction: (opts?.customInstruction ?? reviseInstruction).trim(),
          targetProject: targetRepo?.name ?? null,
          targetRepoPath: targetRepo?.repoPath ?? null,
          mode: reviseMode,
        }),
      });
      cwdEditedRef.current = false;
      setRepoJustSwitched(false);
      setReviseInstruction("");
      setReviseOpen(false);
      const fallbackNote = res.fallbackReason ? `（${res.fallbackReason}）` : "";
      setNotice(`已由 ${res.botName} 订正：${res.summary}${fallbackNote}`);
      await onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Bot 订正失败，请稍后重试");
    } finally {
      setRevising(false);
      setBusy(false);
    }
  };

  const handleDispatchNow = async (newWorkspace = false) => {
    const payload = buildHerdrFlowPayload();
    if (task.stage === "todo" && !newWorkspace) {
      await post(
        "advance",
        {
          targetStage: "working",
          executorId: executorId === "auto" ? null : executorId,
          herdrFlow: payload,
        },
        isBotSelected ? `已发送给 ${selectedExecutor?.name ?? "Bot"}` : "已发送到 Herdr 目标目录执行",
      );
    } else {
      await post(
        "dispatch-herdr",
        {
          executorId: newWorkspace && isBotSelected ? direct?.executorId : executorId === "auto" ? null : executorId,
          herdrFlow: payload,
          cwd: cwd.trim() || undefined,
          ...(newWorkspace ? { newWorkspace: true, expectedWorkspace: direct && herdrWorkspaceKey(direct) } : {}),
        },
        newWorkspace ? "已提交新工作区的派发请求" : isBotSelected ? `已重新发送给 ${selectedExecutor?.name ?? "Bot"}` : "已在 Herdr 启动新会话执行",
      );
    }
  };

  const handleRescan = async () => {
    if (!onRescanExecutors || rescanning) return;
    setRescanning(true);
    setError("");
    try {
      await onRescanExecutors();
      setNotice("已重新扫描本机 Coding Agent 与在线 Bot");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "扫描失败");
    } finally {
      setRescanning(false);
    }
  };

  const handleSetDefaultExecutor = async (nextDefaultId: string | null) => {
    if (!onSetDefaultExecutor || savingDefault) return;
    setSavingDefault(true);
    setError("");
    try {
      await onSetDefaultExecutor(nextDefaultId);
      if (nextDefaultId) {
        const matched = executors.find((e) => e.id === nextDefaultId);
        setNotice(`已将「${matched?.name ?? nextDefaultId}」设为默认执行者，后续新任务将默认使用`);
      } else {
        setNotice("已清除固定默认执行者，恢复按扫描顺序自动选择");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存默认执行者失败");
    } finally {
      setSavingDefault(false);
    }
  };

  const handleRefreshLiveScreen = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await request<LiveStatusView>(`${BASE}${id}/live-status`);
      setTail(cleanAnsi(res.screen || "（暂无输出）"));
      if (res.autoFinished) {
        setNotice("检测到改动已提交合并，已自动推进到 Finish");
      } else if (res.delivery?.state === "awaiting_closeout") {
        setNotice(res.delivery.summary || "工作区有待交付的改动，可在下方查看验收命令并确认交付");
      }
      await onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取实时状态失败");
    } finally {
      setBusy(false);
    }
  };

  const handleApplyCloseout = async (opts?: { approveDeliver?: boolean }) => {
    setBusy(true);
    setApplying(true);
    setCloseoutError("");
    setError("");
    setNotice("");
    try {
      const res = await request<{
        stage: "finish" | "working";
        delivery: DirectDispatchDeliveryInfo;
        usedRunId: string | null;
      }>(`${BASE}${id}/apply-closeout`, {
        method: "POST",
        body: JSON.stringify({
          push: applyPush,
          ...(opts?.approveDeliver ? { approveDeliver: true } : {}),
        }),
      });
      setNotice(res.delivery.summary || (res.stage === "finish" ? "复验通过并已自动落盘合并" : "已复验并创建 PR"));
      await onRefresh();
    } catch (cause) {
      setCloseoutError(cause instanceof Error ? cause.message : "交付失败，请查看执行报告。");
      await onRefresh();
    } finally {
      setApplying(false);
      setBusy(false);
    }
  };

  const handleWaiveUiVerify = async (reason: string) => {
    setBusy(true);
    setWaivingUi(true);
    setCloseoutError("");
    setError("");
    setNotice("");
    try {
      await request(`${BASE}${id}/waive-ui-verify`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      setNotice("已豁免 UI 视觉终验门禁，可继续交付");
      setCloseoutError("");
      await onRefresh();
    } catch (err) {
      throw err;
    } finally {
      setWaivingUi(false);
      setBusy(false);
    }
  };

  const handleFocusWorker = async (address: string, label?: string) => {
    if (!address || focusingWorker) return;
    setFocusingWorker(address);
    setError("");
    setNotice("");
    try {
      await request("/api/opc/herdr/focus", {
        method: "POST",
        body: JSON.stringify({ address }),
      });
      setNotice(`已切换到 Herdr 终端 ${label || address}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `切换终端 ${address} 失败`);
    } finally {
      setFocusingWorker(null);
    }
  };

  const prepareRepair = (reason: string) => {
    const instruction = [
      `请修复任务「${task.title}」的交付阻塞。`,
      `上次报告：${reason.slice(0, 800)}`,
      verifyCommand ? `修复后运行 ${verifyCommand}，回报验收结果。` : "修复后请回报验收步骤与结果。",
    ].join(" ");
    setFollowup((draft) => draft.includes(instruction) ? draft : [draft.trim(), instruction].filter(Boolean).join(" "));
    followupRef.current?.focus();
  };

  const handleSendFollowup = async () => {
    if (isTerminalBlocked) return;
    const msg = followup.trim();
    if (msg && canSendFollowup && await post("send", { message: msg, ...(isHerdr ? { expectedWorkspace: herdrWorkspaceKey(direct) } : {}) }, "已发送后续指令")) setFollowup("");
  };

  const handleArchiveTask = async () => {
    if (busy) return;
    if (onArchiveTask) {
      setBusy(true);
      setError("");
      setNotice("");
      try {
        await onArchiveTask(task);
        setNotice("已将任务标记为归档");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "归档任务失败");
      } finally {
        setBusy(false);
      }
      return;
    }
    await post("archive", undefined, "已将任务标记为归档");
  };

  const handleUnarchiveTask = async () => {
    if (busy) return;
    if (onUnarchiveTask) {
      setBusy(true);
      setError("");
      setNotice("");
      try {
        await onUnarchiveTask(task);
        setNotice("已恢复任务到已完成列表");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "取消归档失败");
      } finally {
        setBusy(false);
      }
      return;
    }
    await post("unarchive", undefined, "已恢复任务到已完成列表");
  };

  const handleDeleteTask = async () => {
    if (busy) return;
    if (!window.confirm(`确定删除任务「${task.title.slice(0, 60)}」？此操作不可恢复。`)) return;
    setBusy(true);
    setError("");
    try {
      await request(`${BASE}${id}`, { method: "DELETE" });
      await onRefresh();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除任务失败");
      setBusy(false);
    }
  };

  const designStatus = design?.status === "researching" ? "调研中"
    : design?.status === "grilling" ? "待 grill-me 问答"
      : design?.status === "await_signoff" ? "待拍板"
        : design?.status === "approved" ? "已拍板" : "尚未开始";

  const sourceLabel = TASK_ORIGIN_SOURCE_LABELS[pipeline.originSource];
  const primaryDispatchLabel = isBotSelected
    ? `发送给 ${selectedExecutor?.name.replace(/（Bot）$/, "") ?? "Bot"} 执行`
    : "发送到 Herdr 执行";

  const v3RunSummaryStrip = v3Run ? (
    <div className="ewb-v3-run-strip" aria-label="hflow v3 Run 摘要">
      <div className="ewb-v3-run-head">
        <span className="ewb-badge is-node">v3 Run {v3Run.runId}</span>
        <span className="ewb-badge is-formation">
          队形 {FORMATION_MODE_LABELS[v3Run.resolvedMode as FormationMode] ?? v3Run.resolvedMode}
        </span>
        <span
          className={`ewb-badge ${
            /^(done|completed|passed|delivered|merged|succeeded)$/i.test(v3Run.status)
              ? "is-ok"
              : /^(failed|error|aborted|blocked)$/i.test(v3Run.status)
                ? "is-bad"
                : /^(needs_human|needs_fix|paused)$/i.test(v3Run.status)
                  ? "is-warn"
                  : "is-qa"
          }`}
        >
          {v3Run.status}
        </span>
        {v3Run.attempts.length > 0 && (
          <span className={`ewb-badge ${v3DoneShards === v3Run.attempts.length ? "is-ok" : "is-node"}`}>
            分片 {v3DoneShards}/{v3Run.attempts.length}
          </span>
        )}
        {v3Run.delivery && (
          <span
            className={`ewb-badge ${
              v3Run.delivery.status === "delivered"
                ? "is-ok"
                : v3Run.delivery.status === "needs_human" || v3Run.delivery.status === "needs_fix"
                  ? "is-warn"
                  : v3Run.delivery.status === "failed" || v3Run.delivery.status === "aborted"
                    ? "is-bad"
                    : "is-node"
            }`}
          >
            交付 {v3Run.delivery.status}
          </span>
        )}
        {v3Run.uiVerify && v3Run.uiVerify.state !== "off" && (
          <span
            className={`ewb-badge ${
              v3Run.uiVerify.state === "pass" || v3Run.uiVerify.state === "waived"
                ? "is-ok"
                : v3Run.uiVerify.blocked || v3Run.uiVerify.state === "blocked"
                  ? "is-bad"
                  : "is-warn"
            }`}
          >
            UI 终验 {v3Run.uiVerify.state}
          </span>
        )}
      </div>
      {v3WorkerChips.length > 0 && (
        <div className="ewb-v3-run-workers">
          {v3WorkerChips.map((chip) => {
            const cls = `ewb-worker-chip${chip.hidden ? " is-hidden" : ""}`;
            const content = (
              <>
                <span>{chip.label}</span>
                {chip.runner && <span>{chip.runner}</span>}
                {chip.hidden && <span className="ewb-worker-hidden-tag">hidden</span>}
                <span>{chip.status}</span>
              </>
            );
            if (chip.address) {
              return (
                <button
                  key={chip.key}
                  type="button"
                  className={cls}
                  disabled={busy || focusingWorker !== null}
                  title={`点击切换到终端 ${chip.address} · ${chip.title}`}
                  onClick={() => void handleFocusWorker(chip.address!, chip.label)}
                >
                  {content}
                </button>
              );
            }
            return (
              <span key={chip.key} className={cls} title={chip.title}>
                {content}
              </span>
            );
          })}
        </div>
      )}
    </div>
  ) : null;

  return (
    <div className="ewb-drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside ref={dialogRef} className="ewb-drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy}>
        <header className="ewb-drawer-head">
          <div>
            <div className="ewb-pills">
              <span className={`ewb-badge ${isArchived ? "is-archived" : `is-${task.stage}`}`}>
                {isArchived ? "Finish · 已归档" : PIPELINE_STAGE_LABELS[task.stage]}
              </span>
              <span className="ewb-badge">P{task.priority}</span>
              <span className="ewb-badge is-origin">{sourceLabel}</span>
              <span className="ewb-badge">{task.project}</span>
              {task.updatedAt && (
                <span className="ewb-badge" title={task.updatedAt}>
                  更新 {new Date(task.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
            <h2 id={titleId}>{task.title}</h2>
          </div>
          <div className="ewb-pills" style={{ flexShrink: 0 }}>
            {canArchive && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleArchiveTask()}
              >
                归档
              </button>
            )}
            {isArchived && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleUnarchiveTask()}
              >
                恢复到已完成
              </button>
            )}
            <button type="button" className="ewb-btn-danger" disabled={busy} onClick={() => void handleDeleteTask()}>
              删除
            </button>
            <button ref={closeRef} type="button" aria-label="关闭任务详情" onClick={onClose}>✕</button>
          </div>
        </header>

        <section className="ewb-drawer-section ewb-task-desc" aria-label="任务描述与订正">
          {editingTask ? (
            <div className="ewb-task-edit-form">
              <label>
                任务标题
                <input
                  value={editTitle}
                  disabled={busy}
                  onChange={(e) => setEditTitle(e.target.value)}
                />
              </label>
              <label>
                任务摘要 / 说明
                <textarea
                  rows={5}
                  value={editDescription}
                  disabled={busy}
                  onChange={(e) => setEditDescription(e.target.value)}
                />
              </label>
              <label>
                验收命令（可选）
                <input
                  value={editVerify}
                  disabled={busy}
                  placeholder="例如：npm run typecheck && npm test"
                  onChange={(e) => setEditVerify(e.target.value)}
                />
              </label>
              <div className="ewb-card-actions">
                <button type="button" className="ewb-btn-primary" disabled={busy} onClick={() => void handleSaveTaskEdits()}>
                  保存修改
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditTitle(task.title);
                    setEditDescription(task.description ?? "");
                    setEditVerify(task.verifyCommand ?? "");
                    setEditingTask(false);
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <>
              {task.description?.trim() ? (
                <p>{task.description}</p>
              ) : (
                <p className="ewb-empty">暂无任务摘要说明。</p>
              )}
              <div className="ewb-task-desc-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setReviseOpen(false);
                    setEditingTask(true);
                  }}
                >
                  编辑标题与摘要
                </button>
                <button
                  type="button"
                  className={reviseOpen ? "ewb-btn-primary" : ""}
                  disabled={busy}
                  onClick={() => setReviseOpen((v) => !v)}
                >
                  {revising ? "Bot 订正中…" : "Bot 订正摘要与目录"}
                </button>
              </div>
            </>
          )}

          {reviseOpen && !editingTask && (
            <div className="ewb-task-revise-panel">
              <input
                type="text"
                aria-label="Bot 订正指令"
                value={reviseInstruction}
                disabled={busy}
                placeholder="可选说明（如：应归到 herdr-flow，清理无关清单并补齐验收命令；留空按当前目录重写）"
                onChange={(e) => setReviseInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleReviseWithBot({ useCurrentRepo: repoJustSwitched });
                  }
                }}
              />
              <div className="ewb-task-revise-controls">
                <select
                  aria-label="订正引擎"
                  value={reviseMode}
                  disabled={busy}
                  onChange={(e) => setReviseMode(e.target.value === "local_cli" ? "local_cli" : "agent_home")}
                >
                  <option value="agent_home">Agent Home Bot（优先）</option>
                  <option value="local_cli">本地 CLI 无头分析</option>
                </select>
                <button
                  type="button"
                  className="ewb-btn-primary"
                  disabled={busy}
                  onClick={() => void handleReviseWithBot({ useCurrentRepo: repoJustSwitched })}
                >
                  {revising ? "订正中…" : "让 Bot 重新生成摘要"}
                </button>
              </div>
            </div>
          )}
        </section>

        {gtm && <div className="ewb-drawer-section" aria-label="需求来源证据">
          <strong>来源证据</strong>
          <div className="ewb-pills">
            <span className="ewb-badge">{gtm.productSlug}</span>
            {gtm.focusTier && <span className="ewb-badge">{gtm.focusTier}</span>}
            {gtm.score != null && <span className="ewb-badge">评分 {gtm.score}</span>}
            {url && <a href={url} target="_blank" rel="noreferrer">来源 ↗</a>}
          </div>
        </div>}

        <section className="ewb-drawer-section">
          <div className="ewb-section-head">
            <h3>派发到 Herdr / Bot</h3>
            {onRescanExecutors && (
              <button type="button" disabled={busy || rescanning} onClick={() => void handleRescan()}>
                {rescanning ? "扫描中…" : "重新扫描本机 Agent"}
              </button>
            )}
          </div>

          <div className="ewb-dispatch-fields">
            <div className="ewb-field">
              <div className="ewb-field-head">
                <label htmlFor={executorSelectId}>执行者（自动扫描本机 Coding Agent 与 Bot）</label>
                {pinnedDefaultId && (
                  <span className="ewb-field-default-meta">
                    <span
                      className="ewb-field-default-name"
                      title={`当前全局默认执行者：${pinnedDefaultExecutor?.name ?? pinnedDefaultId}`}
                    >
                      默认：{pinnedDefaultExecutor?.name ?? pinnedDefaultId}
                    </span>
                    {onSetDefaultExecutor && (
                      <button
                        type="button"
                        className="ewb-inline-reset-btn"
                        disabled={busy || savingDefault}
                        onClick={() => void handleSetDefaultExecutor(null)}
                      >
                        恢复自动
                      </button>
                    )}
                  </span>
                )}
              </div>
              <div className="ewb-executor-row">
                <select
                  id={executorSelectId}
                  aria-label="executorId"
                  value={executorId}
                  disabled={busy}
                  onChange={(event) => {
                    const val = event.target.value;
                    setExecutorId(val);
                    void persistConfig({ executorId: val });
                  }}
                >
                  <option value="auto">
                    自动选择{effectiveDefaultExecutor ? `（默认：${formatExecutorOptionLabel(effectiveDefaultExecutor, false)}）` : ""}
                  </option>
                  {codingAgents.length > 0 && (
                    <optgroup label={`本机 Coding Agent（已扫描 ${codingAgents.length} 个）`}>
                      {codingAgents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {formatExecutorOptionLabel(agent, pinnedDefaultId === agent.id)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {bots.length > 0 && (
                    <optgroup label={`常驻 Bot（Agent Home · ${bots.length} 个在线）`}>
                      {bots.map((bot) => (
                        <option key={bot.id} value={bot.id}>
                          {formatExecutorOptionLabel(bot, pinnedDefaultId === bot.id)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {executorId !== "auto" && !executors.some((e) => e.id === executorId) && (
                    <option value={executorId}>
                      {executorId}（已保存{pinnedDefaultId === executorId ? " · 默认" : ""}）
                    </option>
                  )}
                </select>
                {onSetDefaultExecutor && (
                  <button
                    type="button"
                    className={`ewb-set-default-btn${isSelectedPinnedDefault || (executorId === "auto" && Boolean(pinnedDefaultId)) ? " is-default" : ""}`}
                    disabled={busy || savingDefault || !canPinDefault}
                    title={
                      isSelectedPinnedDefault
                        ? "当前已是全局默认执行者"
                        : executorId === "auto" && pinnedDefaultId
                          ? `自动选择将使用已设定的全局默认：${pinnedDefaultExecutor?.name ?? pinnedDefaultId}`
                          : targetPinId
                            ? `将「${executors.find((e) => e.id === targetPinId)?.name ?? targetPinId}」设为全局默认执行者，后续免重复选择`
                            : "暂无可设定的执行者"
                    }
                    onClick={() => targetPinId && void handleSetDefaultExecutor(targetPinId)}
                  >
                    {savingDefault
                      ? "保存中…"
                      : isSelectedPinnedDefault
                        ? "✓ 已是默认"
                        : executorId === "auto" && pinnedDefaultId
                          ? "✓ 跟随默认"
                          : "设为默认"}
                  </button>
                )}
              </div>
              {selectedExecutor && (
                selectedExecutor.modelId ||
                selectedExecutor.degraded ||
                selectedExecutor.healthStatus === "degraded" ||
                selectedExecutor.healthStatus === "blocked"
              ) && (
                <div className="ewb-pills ewb-executor-slot-strip" style={{ justifyContent: "flex-start" }}>
                  {selectedExecutor.slot && (
                    <span className="ewb-badge is-origin">槽位 {selectedExecutor.slot}</span>
                  )}
                  {selectedExecutor.modelId && (
                    <span
                      className="ewb-badge is-node"
                      title={selectedExecutor.modelFamily ? `模型族：${selectedExecutor.modelFamily}` : undefined}
                    >
                      {selectedExecutor.modelId}
                    </span>
                  )}
                  {(selectedExecutor.degraded || selectedExecutor.healthStatus === "degraded") && (
                    <span className="ewb-badge is-warn" title={selectedExecutor.blockedReason ?? undefined}>
                      降级
                    </span>
                  )}
                  {selectedExecutor.healthStatus === "blocked" && (
                    <span className="ewb-badge is-bad" title={selectedExecutor.blockedReason ?? undefined}>
                      配额退避
                    </span>
                  )}
                </div>
              )}
            </div>
            {selectedExecutor?.kind === "coding_agent" && selectedExecutor.trustStrategy && (
              <p className="ewb-executor-trust-hint">
                Herdr 目录信任适配：{selectedExecutor.trustStrategy}
              </p>
            )}

            <div className="ewb-directory-field">
              <label>目标工作目录{isBotSelected ? "（可选，供 Bot 参考）" : "（Herdr 将在此目录启动）"}
                <input
                  aria-label="工作目录"
                  className="ewb-cwd-input"
                  value={cwd}
                  disabled={busy}
                  placeholder="自动识别项目路径，也可直接粘贴目录绝对路径"
                  onChange={(event) => {
                    cwdEditedRef.current = true;
                    setCwd(event.target.value);
                  }}
                  onBlur={() => {
                    if (cwdEditedRef.current) {
                      void persistConfig({ herdrFlow: buildHerdrFlowPayload({ includeExplicitCwd: true }) });
                    }
                  }}
                />
              </label>
              <RepoRecognition key={JSON.stringify([task.title, task.description, task.project, cwd])}
                task={task} repos={availableRepos} cwd={cwd} busy={busy} dispatched={Boolean(direct)} onApply={applyRepoRecommendation} />
            </div>
            {showRepoMatch && (
              <div className="ewb-repo-match-bar">
                <div className="ewb-repo-match-meta">
                  {repoMatchBadge && (
                    <span className={`ewb-badge ${repoMatchBadge.className}`}>{repoMatchBadge.label}</span>
                  )}
                  {pipeline.repoMatchReason && (
                    <span className="ewb-repo-match-reason">{pipeline.repoMatchReason}</span>
                  )}
                  {pipeline.repoMatchSource === "explicit" && (
                    <button
                      type="button"
                      className="ewb-inline-reset-btn"
                      disabled={busy}
                      onClick={() => void handleResetAutoRepo()}
                    >
                      恢复自动定位
                    </button>
                  )}
                </div>
                {availableRepos.length > 0 && (
                  <div className="ewb-repo-switch-row">
                    <select
                      aria-label="切换目标开源库"
                      className="ewb-repo-select"
                      disabled={busy}
                      value={matchedCatalogRepo?.repoPath ?? ""}
                      onChange={(event) => {
                        const chosen = availableRepos.find((r) => r.repoPath === event.target.value);
                        if (chosen) void handleSelectRepo(chosen.name, chosen.repoPath);
                      }}
                    >
                      <option value="">切换到其他自有开源库（共 {availableRepos.length} 个）…</option>
                      {availableRepos.map((repo) => (
                        <option key={repo.repoPath} value={repo.repoPath}>
                          {repo.name}{repo.isFallback ? "（兜底）" : ""}{repo.description ? ` — ${repo.description.slice(0, 32)}` : ""}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="ewb-repo-revise-btn"
                      disabled={busy}
                      title="按当前选定仓库让 Bot 重新生成聚焦的任务摘要、标题与验收命令"
                      onClick={() => void handleReviseWithBot({ useCurrentRepo: true })}
                    >
                      {revising ? "重写中…" : "按此目录重写摘要"}
                    </button>
                  </div>
                )}
                {repoCandidates.length > 0 && (
                  <div className="ewb-repo-candidates">
                    {repoCandidates.map((cand) => {
                      const active = cwd.trim() === cand.repoPath;
                      return (
                        <button
                          key={cand.repoPath}
                          type="button"
                          className={`ewb-repo-chip${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          disabled={busy}
                          title={cand.reason || cand.repoPath}
                          onClick={() => void handleSelectRepo(cand.name, cand.repoPath)}
                        >
                          {repoChipLabel(cand.name, cand.repoPath)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="ewb-policy-strip">
              <div className="ewb-policy-strip-text">
                <span className="ewb-badge is-ok">{({ global: "全局默认", repo: "仓库策略", task: "单任务覆盖" })[dispatchPolicy.source]}</span>
                <span>
                  交付门禁：<strong>{dispatchPolicy.qualityGate === "verify_and_audit" ? "硬验收+异构审计" : "硬验收全绿"}</strong> → <strong>{DELIVERY_CLOSEOUT_LABELS[dispatchPolicy.closeoutMode]}</strong>
                </span>
              </div>
              {onOpenDeliveryPolicy && (
                <button type="button" className="ewb-link-btn" onClick={onOpenDeliveryPolicy}>
                  配置策略 ↗
                </button>
              )}
            </div>

            <details className="ewb-optional-params">
              <summary>
                <span>herdr-flow 可选参数</span>
                <span className="ewb-optional-hint">
                  {optionalSummary.length > 0 ? optionalSummary.join(" · ") : "全部可选，留空由 Agent 自动决定"}
                </span>
              </summary>
              <div className="ewb-grid-2 ewb-optional-grid">
                <label>
                  队形（mode）
                  <select
                    aria-label="herdr-flow 队形"
                    value={flowMode}
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.value as FormationMode;
                      setFlowMode(next);
                      void persistConfig({ herdrFlow: { ...buildHerdrFlowPayload(), mode: next === "auto" ? undefined : next } });
                    }}
                  >
                    <option value="auto">不指定（自动）</option>
                    {FORMATION_MODES.filter((m) => m !== "auto").map((m) => (
                      <option key={m} value={m}>{FORMATION_MODE_LABELS[m]}</option>
                    ))}
                  </select>
                </label>

                <label>
                  隔离（isolation）
                  <select
                    aria-label="herdr-flow 隔离模式"
                    value={flowIsolation}
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.value as HerdrIsolationMode;
                      setFlowIsolation(next);
                      void persistConfig({ herdrFlow: { ...buildHerdrFlowPayload(), isolation: next === "auto" ? undefined : next } });
                    }}
                  >
                    {HERDR_ISOLATION_MODES.map((iso) => (
                      <option key={iso} value={iso}>{HERDR_ISOLATION_LABELS[iso]}</option>
                    ))}
                  </select>
                </label>

                <label>
                  主机（host）
                  <select
                    aria-label="herdr-flow 执行主机"
                    value={flowHost}
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.value;
                      setFlowHost(next);
                      void persistConfig({ herdrFlow: { ...buildHerdrFlowPayload(), host: next === "auto" ? undefined : next } });
                    }}
                  >
                    <option value="auto">不指定（本机 Herdr）</option>
                    <option value="local">local（仅本机）</option>
                    {hostOptions.map((h) => <option key={h} value={h}>{h}</option>)}
                  </select>
                </label>

                <label>
                  验收命令（verify）
                  <input
                    aria-label="herdr-flow 验收命令"
                    value={flowVerify}
                    disabled={busy}
                    placeholder="留空自动，如 npm test"
                    onChange={(event) => setFlowVerify(event.target.value)}
                    onBlur={() => void persistConfig()}
                  />
                </label>

                <label>
                  收尾（closeout）
                  <select
                    aria-label="herdr-flow 收尾策略"
                    value={flowCloseout}
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.value as HerdrCloseoutMode;
                      setFlowCloseout(next);
                      void persistConfig({ herdrFlow: { ...buildHerdrFlowPayload(), closeout: next === "auto" ? undefined : next } });
                    }}
                  >
                    {HERDR_CLOSEOUT_MODES.map((m) => (
                      <option key={m} value={m}>{HERDR_CLOSEOUT_LABELS[m]}</option>
                    ))}
                  </select>
                </label>

                <label>
                  允许/关注路径（paths）
                  <input
                    aria-label="herdr-flow 路径范围"
                    value={flowPaths}
                    disabled={busy}
                    placeholder="留空不限，如 src/server/"
                    onChange={(event) => setFlowPaths(event.target.value)}
                    onBlur={() => void persistConfig()}
                  />
                </label>
              </div>
            </details>
          </div>

          {task.stage === "todo" && (
            <div className="ewb-card-actions">
              <button type="button" className="ewb-btn-forest" disabled={busy} onClick={() => void handleDispatchNow()}>
                {busy ? "发送中…" : primaryDispatchLabel}
              </button>
              <button type="button" disabled={busy} onClick={() => void post("advance", { targetStage: "design" })}>
                先做 Design 方案设计
              </button>
            </div>
          )}
        </section>

        {task.stage === "design" && <section className="ewb-drawer-section">
          <h3>Design 方案设计</h3>
          <div className="ewb-pills"><span className="ewb-badge is-design">{designStatus}</span>
            {design?.designDocPath && <code>{design.designDocPath}</code>}
            {externalUrl(design?.plannotatorUrl) && <a href={externalUrl(design?.plannotatorUrl)} target="_blank" rel="noreferrer">Plannotator ↗</a>}
          </div>
          <button type="button" disabled={busy} onClick={() => void run("/api/opc/pipeline/design/sync-plannotator")}>同步 Plannotator 回复</button>
          {design?.questions.map((question) => question.answer ? <article className="ewb-question-card" key={question.id}>
            <strong>{question.prompt}</strong><p>{question.answer}</p><span className="ewb-badge">来源：{question.answeredVia === "plannotator" ? "Plannotator" : "Web"}</span>
          </article> : <article className="ewb-question-card" key={question.id}>
            <strong>{question.prompt}</strong>{question.context && <p>{question.context}</p>}
            <div className="ewb-card-actions">{question.options.map((option) => <button type="button" className="ewb-choice-btn" key={option.label}
              aria-pressed={answers[question.id] === option.label || (!answers[question.id] && option.label === question.recommendedLabel)}
              onClick={() => setAnswers((previous) => ({ ...previous, [question.id]: option.label }))}>
              {option.label}{option.label === question.recommendedLabel ? " · 推荐" : ""}{option.description ? ` — ${option.description}` : ""}
            </button>)}</div>
            <input aria-label={`回答：${question.prompt}`} value={answers[question.id] ?? ""} placeholder="也可以输入自定义回答" onChange={(event) => setAnswers((previous) => ({ ...previous, [question.id]: event.target.value }))} />
            <button type="button" disabled={busy || !(answers[question.id]?.trim())} onClick={() => void post("design/answer", { questionId: question.id, answer: answers[question.id].trim(), via: "web" })}>提交回答</button>
          </article>)}
          <label>设计方案 Markdown<textarea rows={10} value={markdown} onChange={(event) => setMarkdown(event.target.value)} placeholder="编写或调整设计方案…" /></label>
          <div className="ewb-card-actions">
            <button type="button" className="ewb-btn-forest" disabled={busy} onClick={() => void post("design/approve", { designMarkdown: markdown, autoAdvance: true })}>拍板确认并发送到 Herdr</button>
            <button type="button" disabled={busy} onClick={() => void post("design/skip")}>跳过设计</button>
          </div>
        </section>}

        {(task.stage === "working" || direct || execution) && <section className="ewb-drawer-section">
          <h3>Working 执行会话</h3>

          {direct ? (
            <>
              <div className="ewb-pills">
                {direct.status === "queued" ? (
                  <span
                    className="ewb-badge is-queued"
                    title={direct.queueLimit != null ? `该机器并发上限 ${direct.queueLimit}，正在等待空位` : "正在等待机器空位"}
                  >
                    {queueBadgeLabel(direct)}
                  </span>
                ) : (
                  <span className={`ewb-badge ${isArchived && direct.status === "done" ? "is-archived" : (DIRECT_STATUS_LABELS[direct.status]?.cls ?? "is-qa")}`}>
                    {isHerdr ? "上次执行 · " : ""}{isArchived && direct.status === "done" ? "已归档" : (DIRECT_STATUS_LABELS[direct.status]?.label ?? direct.status)}
                  </span>
                )}
                <span className="ewb-badge is-formation">{direct.executorName}</span>
                {direct.botTaskId && <span className="ewb-badge">Bot 任务 {direct.botTaskId.slice(0, 10)}</span>}
                {delivery?.branch && <span className="ewb-badge">分支 {delivery.branch}</span>}
                {delivery?.commitSha && <span className={`ewb-badge${hasMergedCommit ? " is-ok" : ""}`}>记录提交 {delivery.commitSha.slice(0, 7)}</span>}
                {delivery?.verifyPassed === true && <span className="ewb-badge is-ok">验收通过</span>}
                {delivery?.auditVerdict && <span className={`ewb-badge ${/^pass$/i.test(delivery.auditVerdict) ? "is-ok" : "is-warn"}`}>审计 {delivery.auditVerdict}</span>}
                {direct.callbackUrl && (!isHerdr || workspace?.process === "live") && <span className="ewb-badge is-node" title={direct.callbackUrl}>反钩子已接入</span>}
              </div>
              {direct.status === "queued" && (
                <div className="ewb-queue-callout" role="status">
                  <strong>{queueBadgeLabel(direct)}</strong>
                  <p className="ewb-policy-sub">
                    该机器并发槽位已满{direct.queueLimit != null ? `（上限 ${direct.queueLimit}）` : ""}，任务在队列里等待空位。
                    {direct.queuedAt ? ` 入队 ${formatStamp(direct.queuedAt)}。` : ""}
                    可点「停止/取消排队」退出队列。
                  </p>
                </div>
              )}
              {isHerdr && direct.status !== "queued" && <HerdrWorkspacePanel
                direct={direct} presence={workspace} history={pipeline.previousWorkspaces} busy={busy}
                runId={resolvedRunId} repoPath={direct.repoPath || cwd || pipeline.resolvedRepoPath}
                onFocus={() => void post("focus-workspace", { expectedWorkspace: herdrWorkspaceKey(direct) })}
                onClose={() => void post("close-tab", { expectedWorkspace: herdrWorkspaceKey(direct) }, "本任务的旧会话已关闭")}
                onStart={() => void handleDispatchNow(true)} onRefresh={() => void onRefresh()}
              />}
              {direct.repoPath && <p className="ewb-session-dir">本次执行目录 <code>{direct.repoPath}</code></p>}

              {v3RunSummaryStrip}

              {direct.status === "blocked" && (!isHerdr || workspace?.process === "live") && (
                <p className="ewb-banner is-error" role="status">
                  {delivery?.summary
                    ? `${delivery.summary}`
                    : "终端正在等待交互确认（例如首次进入新目录时的工作区信任提示）。"}
                  {workspace?.tab === "open" ? " 可点击「打开原会话」查看终端。" : ""}
                </p>
              )}

              {task.stage !== "finish" && direct.status !== "queued" && effectiveDelivery && <TaskCloseoutPanel
                delivery={effectiveDelivery} runId={resolvedRunId} verifyCommand={verifyCommand} targetBranch={direct.baseBranch?.trim() || "main"}
                opensPr={sessionPolicy.protectedRepo} push={applyPush} busy={busy} applying={applying} waiving={waivingUi}
                onPush={setApplyPush}
                onApply={() => void handleApplyCloseout()}
                onApproveDeliver={() => void handleApplyCloseout({ approveDeliver: true })}
                onWaiveUiVerify={handleWaiveUiVerify}
                error={closeoutError}
                onPrepareRepair={canSendFollowup && !isTerminalBlocked ? prepareRepair : undefined}
              />}

              {delivery?.state === "pr_open" && prUrl && (
                <div className="ewb-card-actions">
                  <a href={prUrl} target="_blank" rel="noreferrer">查看 Pull Request ↗</a>
                  <button
                    type="button"
                    className="ewb-btn-primary"
                    disabled={busy}
                    onClick={() => void post("complete-pr", { prUrl })}
                  >
                    确认 PR 已合并并落 Finish
                  </button>
                </div>
              )}

              <div className="ewb-card-actions">
                {(!isHerdr || workspace?.process === "live") && <button type="button" disabled={busy} onClick={() => void handleRefreshLiveScreen()}>
                  刷新执行输出
                </button>}
                {task.stage !== "finish" && (
                  <button type="button" disabled={busy} onClick={() => void post("mark-done", {}, "已标记任务完成")}>
                    手工标记完成
                  </button>
                )}
                {(!isHerdr || isBotSelected) && <button type="button" disabled={busy} onClick={() => void handleDispatchNow()}>
                  {isBotSelected ? "重新派给 Bot" : "重新派发"}
                </button>}
                {((!isHerdr && direct.status === "running") || direct.status === "queued") && (
                  <button
                    type="button"
                    className="ewb-btn-danger"
                    disabled={busy}
                    aria-label={direct.status === "queued" ? "停止并取消排队" : "停止执行"}
                    onClick={() => void post("stop", {}, direct.status === "queued" ? "已取消排队" : "已停止终端")}
                  >
                    {direct.status === "queued" ? "停止/取消排队" : "停止"}
                  </button>
                )}
              </div>

              {isTerminalBlocked && (
                <p className="ewb-blocked-guard" role="alert">
                  终端正等待权限/人工确认，请切到 Herdr 现场处理（禁止远程强推输入）
                </p>
              )}

              {canSendFollowup && <div className="ewb-followup-row">
                <input
                  ref={followupRef}
                  aria-label="继续向 Herdr 或 Bot 发送指令"
                  value={followup}
                  disabled={busy || isTerminalBlocked}
                  placeholder={isTerminalBlocked ? "终端等待权限/人工确认，禁止远程输入…" : resumeSession ? "输入下一步要求，续接上次 CLI 会话…" : direct.channel === "agent_home_bot" ? "给 Bot 补充一句指令…" : "直接向该 Herdr 终端追加指令…"}
                  onChange={(event) => setFollowup(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing && followup.trim() && !isTerminalBlocked) {
                      event.preventDefault();
                      void handleSendFollowup();
                    }
                  }}
                />
                <button type="button" disabled={busy || isTerminalBlocked || !followup.trim()} onClick={() => void handleSendFollowup()}>
                  {resumeSession ? "续接旧会话" : "发送指令"}
                </button>
              </div>}

              {isHerdr && workspace?.process !== "live" ? <details className="ewb-workspace-history">
                <summary>上次执行记录{direct.herdrTerminal ? ` · 原终端 ${direct.herdrTerminal}` : ""}</summary>
                <p>{formatStamp(direct.dispatchedAt)} · {direct.executorName} · {direct.herdrSpaceName}</p>
                {tail && <pre className="ewb-log-tail">{tail}</pre>}
              </details> : tail && <pre className="ewb-log-tail">{tail}</pre>}

              {(direct.callbackEvents?.length ?? 0) > 0 && (
                <div className="ewb-hook-timeline" aria-label="状态回传反钩子事件流">
                  <div className="ewb-section-head">
                    <strong>反钩子回传记录（{direct.callbackEvents!.length}）</strong>
                    <span className="ewb-policy-sub">Agent / 进程退出 / 巡检实时回传</span>
                  </div>
                  <ul>
                    {[...direct.callbackEvents!].reverse().slice(0, 8).map((evt, idx) => (
                      <li key={`${evt.at}-${evt.event}-${idx}`}>
                        <span className={`ewb-badge ${evt.event === "merged" || evt.event === "completed" || evt.event === "verify_passed" || evt.event === "audit_passed" ? "is-ok" : evt.event === "failed" || evt.event === "verify_failed" || evt.event === "audit_failed" ? "is-bad" : evt.event === "awaiting_closeout" ? "is-warn" : "is-node"}`}>
                          {CALLBACK_EVENT_LABELS[evt.event] ?? evt.event}
                        </span>
                        <span className="ewb-hook-meta">
                          {CALLBACK_SOURCE_LABELS[evt.source] ?? evt.source}
                          {evt.commitSha ? ` · ${evt.commitSha.slice(0, 7)}` : ""}
                          {evt.at ? ` · ${formatShortTime(evt.at)}` : ""}
                        </span>
                        {evt.summary && <span className="ewb-hook-summary">{evt.summary}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : execution ? (
            <>
              <div className="ewb-pills">
                <span className="ewb-badge is-formation">队形：{FORMATION_MODE_LABELS[execution.resolvedMode ?? execution.mode]}</span>
                <span className="ewb-badge">{WORKING_SUBPHASE_LABELS[execution.subphase]}</span>
                {execution.activeNodes.map((node) => <span className="ewb-badge is-node" key={node}>{node}</span>)}
                {execution.batchId && <span className="ewb-badge">Batch {execution.batchId}</span>}
              </div>
              {v3RunSummaryStrip}
              <ul className="ewb-workers-list">{execution.workers.map((worker) => <li key={`${worker.name}-${worker.role}`}>
                <strong>{worker.name}</strong> · {worker.role} · {worker.runner} · {worker.host} · {worker.branch ?? "无分支"} · {worker.status} · {worker.changedFiles ?? 0} 个变更文件
              </li>)}</ul>
              <div className="ewb-pills">
                <span className="ewb-badge is-qa">第 {execution.qa.round} / {execution.qa.maxRounds} 轮</span>
                <span className="ewb-badge">风险：{TASK_RISK_TIER_LABELS[execution.qa.riskTier]}</span>
                <span className={`ewb-badge ${execution.qa.verifyPassed ? "is-ok" : "is-warn"}`}>验证：{execution.qa.verifyPassed == null ? "未运行" : execution.qa.verifyPassed ? "通过" : "未通过"}</span>
                <span className="ewb-badge">判决：{execution.qa.lastVerdict ?? "暂无"}</span>
                {execution.qa.auditAgent && <span className="ewb-badge">审计：{execution.qa.auditAgent}</span>}
              </div>
              <div className="ewb-grid-2">
                <label>升档队形<select aria-label="升档队形" value={escalation} onChange={(event) => setEscalation(event.target.value as FormationMode)}>
                  {MODE_CHOICES.map((mode) => <option value={mode} key={mode}>{FORMATION_MODE_LABELS[mode]}</option>)}
                </select></label>
                <button type="button" disabled={busy} onClick={() => void post("escalate", { nextMode: escalation })}>强制升档队形</button>
                <button type="button" disabled={busy} onClick={async () => {
                  setBusy(true); setError("");
                  try {
                    const result = await request<TailView>(`${BASE}${id}/tail`);
                    setTail(cleanAnsi(result.output || result.logTail?.join("\n") || "（暂无输出）"));
                  } catch (cause) { setError(cause instanceof Error ? cause.message : "读取实时输出失败"); }
                  finally { setBusy(false); }
                }}>查看实时输出</button>
                <button type="button" className="ewb-btn-danger" disabled={busy} onClick={() => void post("abort")}>中断执行</button>
              </div>
              {tail && <pre className="ewb-log-tail">{tail}</pre>}
              {(execution.subphase === "awaiting_pr" || execution.closeout?.status === "pr_open") && <div className="ewb-card-actions">
                {prUrl && <a href={prUrl} target="_blank" rel="noreferrer">查看 Pull Request ↗</a>}
                <button type="button" className="ewb-btn-primary" disabled={busy} onClick={() => void post("complete-pr", { prUrl: prUrl || undefined })}>确认 PR 已合并并落 Finish</button>
              </div>}
            </>
          ) : (
            <div className="ewb-card-actions">
              <p className="ewb-empty">尚未挂载执行会话。</p>
              <button type="button" className="ewb-btn-forest" disabled={busy} onClick={() => void handleDispatchNow()}>
                {primaryDispatchLabel}
              </button>
            </div>
          )}
        </section>}

        {(execution || direct || task.stage === "working" || task.stage === "finish") && (
          <details className="ewb-drawer-section hfg-section" open={graphOpen}
            onToggle={(event) => setGraphOpen(event.currentTarget.open)}>
            <summary>执行拓扑（Pipe &amp; DAG）</summary>
            {graphOpen && <HflowGraphPanel
              taskId={task.id}
              runId={resolvedRunId}
              batchId={execution?.batchId}
              repoPath={cwd || pipeline.resolvedRepoPath}
              active={task.stage === "working"}
            />}
          </details>
        )}

        {(execution?.closeout || hasMergedCommit || task.stage === "finish") && <section className="ewb-drawer-section">
          <h3>{isArchived ? "Finish · 已归档记录" : "Finish 交付记录"}</h3>
          {execution?.closeout ? <>
            <div className="ewb-pills">
              {isArchived ? (
                <span className="ewb-badge is-archived">已归档</span>
              ) : (
                <span className="ewb-badge is-ok">{execution.closeout.policy === "auto_merge" ? "自动直合主分支" : "受保护仓提 PR"}</span>
              )}
              {isArchived && pipeline.archivedAt && (
                <span className="ewb-badge" title={pipeline.archivedAt}>
                  归档于 {new Date(pipeline.archivedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
              <span className="ewb-badge">Commit {execution.closeout.commitSha?.slice(0, 10) ?? "—"}</span>
              <span className="ewb-badge">分支 {execution.closeout.workBranch ?? execution.closeout.targetBranch ?? "—"}</span>
              {prUrl && <a href={prUrl} target="_blank" rel="noreferrer">Pull Request ↗</a>}
            </div>
            {(delivery?.commitSubject || execution.closeout.summary) && (
              <p className="ewb-policy-sub">{delivery?.commitSubject || execution.closeout.summary}</p>
            )}
            <div className="ewb-closeout-checks">
              {([["cleanedWorktrees", "worktree 已清"], ["cleanedBranches", "临时分支已清"], ["cleanedTempDirs", "临时目录已清"], ["cleanedTerminals", "终端窗口已清"]] as const).map(([key, label]) => <label key={key}>
                <input type="checkbox" checked={execution.closeout![key]} readOnly />{label}
              </label>)}
            </div>
          </> : hasMergedCommit && delivery?.commitSha ? <>
            <div className="ewb-pills">
              {isArchived ? (
                <span className="ewb-badge is-archived">已归档</span>
              ) : (
                <span className="ewb-badge is-ok">已合并</span>
              )}
              {isArchived && pipeline.archivedAt && (
                <span className="ewb-badge" title={pipeline.archivedAt}>
                  归档于 {new Date(pipeline.archivedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
              <span className="ewb-badge">Commit {delivery.commitSha.slice(0, 10)}</span>
              {delivery.branch && <span className="ewb-badge">分支 {delivery.branch}</span>}
              {prUrl && <a href={prUrl} target="_blank" rel="noreferrer">Pull Request ↗</a>}
            </div>
            {(delivery.commitSubject || delivery.summary) && (
              <p className="ewb-policy-sub">{delivery.commitSubject || delivery.summary}</p>
            )}
          </> : isArchived ? (
            <div className="ewb-pills">
              <span className="ewb-badge is-archived">已归档</span>
              {pipeline.archivedAt && (
                <span className="ewb-badge" title={pipeline.archivedAt}>
                  归档于 {new Date(pipeline.archivedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
          ) : <p className="ewb-empty">此任务已完成。</p>}
        </section>}

        {notice && <p className="ewb-banner is-ok" role="status">{notice}</p>}
        {error && <p className="ewb-banner is-error" role="alert">{error}</p>}
      </aside>
    </div>
  );
}
