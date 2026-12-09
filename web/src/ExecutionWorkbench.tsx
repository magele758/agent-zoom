import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import {
  DEFAULT_MACHINE_CONCURRENCY_LIMIT,
  DELIVERY_CLOSEOUT_LABELS,
  DELIVERY_CLOSEOUT_MODES,
  DELIVERY_QUALITY_GATES,
  DELIVERY_QUALITY_GATE_LABELS,
  FINISH_LIST_VIEW_LABELS,
  FORMATION_MODES,
  FORMATION_MODE_LABELS,
  HERDR_ISOLATION_LABELS,
  HERDR_ISOLATION_MODES,
  MAX_MACHINE_CONCURRENCY_LIMIT,
  MIN_MACHINE_CONCURRENCY_LIMIT,
  PIPELINE_STAGES,
  PIPELINE_STAGE_LABELS,
  REPO_CLOSEOUT_OVERRIDES,
  REPO_CLOSEOUT_OVERRIDE_LABELS,
  TASK_ORIGIN_SOURCES,
  TASK_ORIGIN_SOURCE_LABELS,
  WORKING_SUBPHASE_LABELS,
  extractTaskPipelineMetadata,
  isArchivedTaskStatus,
  type AvailableRepoOption,
  type DeliveryCloseoutMode,
  type DeliveryQualityGate,
  type DirectHerdrDispatchRecord,
  type FinishListView,
  type FleetNodeSummary,
  type FormationMode,
  type GtmDiscoverySyncResult,
  type HerdrFlowDispatchParams,
  type HerdrIsolationMode,
  type MachineConcurrencySlotInfo,
  type PipelineConcurrencyPatch,
  type PipelineConcurrencySnapshot,
  type PipelineDeliverySettings,
  type PipelineExecutorOption,
  type PipelineStage,
  type RepoCloseoutOverride,
  type RepoQualityGateOverride,
  type TaskOriginSource,
} from "../../src/execution-pipeline-types";
import type {
  InterventionActionKind,
  InterventionListResponse,
  InterventionSourceKind,
  UnifiedInterventionItem,
} from "../../src/hflow-v3-fusion-types";
import type {
  MobileNotifyConfigPatch,
  MobileNotifyEventKind,
  MobileNotifySendResult,
  MobileNotifyStatusResponse,
} from "../../src/mobile-notify-types";
import type {
  FeederScheduleMode,
  MachineLoadSnapshot,
  QueueLoadFeederPatch,
  QueueLoadFeederStatusView,
  QueueLoadFeederTickResult,
} from "../../src/queue-load-feeder-types";
import type { PlanningTask } from "../../src/task-planning-types";
import type { AutopilotStatusResponse } from "../../src/unified-dispatch-types";
import { request } from "./api";
import { IntakeChatBar } from "./IntakeChatBar";
import { WorkbenchDropdown } from "./WorkbenchDropdown";
import { workspaceLabel } from "./HerdrWorkspacePanel";
import { PipelineTaskDrawer, type RepoDeliveryPolicyItem, type WorkbenchCardItem } from "./PipelineTaskDrawer";
import "./execution-workbench.css";

interface GtmStatusSnapshot {
  gtmAgentUrl?: string;
  reachable?: boolean | null;
  lastSyncedAt?: string | null;
  receiptCount?: number;
}

interface FourStageBoardResponse {
  stages: Record<PipelineStage, WorkbenchCardItem[]>;
  archived?: WorkbenchCardItem[];
  counts: { total: number; todo: number; design: number; working: number; finish: number; archived?: number };
  finishLimit: number | null;
  finishCapped: boolean;
  projects: string[];
  availableRepos?: AvailableRepoOption[];
  deliverySettings?: PipelineDeliverySettings;
  repoPolicies: RepoDeliveryPolicyItem[];
  fleetNodes: FleetNodeSummary[];
  executors?: PipelineExecutorOption[];
  defaultExecutorId?: string | null;
  herdrMachines?: string[];
  concurrency?: PipelineConcurrencySnapshot;
  gtmStatus: GtmStatusSnapshot | null;
  queueFeeder?: QueueLoadFeederStatusView | null;
  autopilot: {
    enabled: boolean;
    summary: {
      config?: AutopilotStatusResponse["config"];
      agentPool?: AutopilotStatusResponse["agentPool"];
    } | null;
  };
}

const DEFAULT_DELIVERY_SETTINGS: PipelineDeliverySettings = {
  defaultCloseoutMode: "auto_merge",
  qualityGate: "verify_and_audit",
  defaultExecutorId: null,
  autoSyncFinish: true,
  autoFallbackApply: true,
  fallbackAuditOnError: true,
  autoCleanupHerdrTab: true,
  updatedAt: "",
};

function shortCloseoutSummary(settings: PipelineDeliverySettings): string {
  const gate = settings.qualityGate === "verify_and_audit" ? "双把关" : "硬验收";
  switch (settings.defaultCloseoutMode) {
    case "auto_merge": return `${gate}→自动合并`;
    case "auto_merge_push": return `${gate}→合并+push`;
    case "open_pr": return `${gate}→自动提PR`;
    case "manual": return "仅出计划";
  }
}

function effectiveRepoBadge(
  pol: RepoDeliveryPolicyItem | undefined,
  globalSettings: PipelineDeliverySettings,
): { label: string; cls: string } {
  const mode: DeliveryCloseoutMode =
    pol && pol.closeoutMode && pol.closeoutMode !== "inherit"
      ? pol.closeoutMode
      : pol?.protectedRepo
        ? "open_pr"
        : pol?.autoPush && globalSettings.defaultCloseoutMode === "auto_merge"
          ? "auto_merge_push"
          : globalSettings.defaultCloseoutMode;
  switch (mode) {
    case "auto_merge": return { label: "自动合并", cls: "is-ok" };
    case "auto_merge_push": return { label: "自动合并 + push", cls: "is-ok" };
    case "open_pr": return { label: "受保护 · PR", cls: "is-warn" };
    case "manual": return { label: "人工确认", cls: "" };
  }
}

export interface ExecutionWorkbenchProps {
  nav?: ReactNode;
  onOpenPage?: (page: string) => void;
}

const ORIGIN_FILTER_OPTIONS: Array<{ key: "" | TaskOriginSource; label: string }> = [
  { key: "", label: "全部来源" },
  { key: "intake_chat", label: TASK_ORIGIN_SOURCE_LABELS.intake_chat },
  { key: "gtm_agent", label: TASK_ORIGIN_SOURCE_LABELS.gtm_agent },
  { key: "repo_evolution", label: TASK_ORIGIN_SOURCE_LABELS.repo_evolution },
  { key: "source_discovery", label: TASK_ORIGIN_SOURCE_LABELS.source_discovery },
  { key: "manual", label: TASK_ORIGIN_SOURCE_LABELS.manual },
];

const DESIGN_STATUS_TEXT: Record<string, string> = {
  idle: "待启动调研",
  researching: "Design Agent 调研中",
  grilling: "待 grill-me 问答",
  await_signoff: "设计稿待拍板",
  approved: "已拍板",
};

type PriorityFilterKey = "all" | "p10" | "p9" | "p7_8" | "p4_6" | "p1_3";
type TimeFilterKey = "all" | "today" | "3d" | "7d" | "30d" | "stale7d";
type SortKey = "default" | "priority_desc" | "priority_asc" | "updated_desc" | "updated_asc" | "created_desc";
type PriorityTier = "p10" | "p9" | "high" | "mid" | "low";

interface ColumnFilterState {
  search: string;
  priority: PriorityFilterKey;
  time: TimeFilterKey;
  sort: SortKey;
}

const DEFAULT_COL_FILTER: ColumnFilterState = {
  search: "",
  priority: "all",
  time: "all",
  sort: "default",
};

const PRIORITY_FILTER_OPTIONS: Array<{ key: PriorityFilterKey; label: string; short: string }> = [
  { key: "all", label: "全部优先级", short: "全优" },
  { key: "p10", label: "P10 · 最高", short: "P10" },
  { key: "p9", label: "P9 · 紧急", short: "P9" },
  { key: "p7_8", label: "P7–P8 · 高优", short: "P7-8" },
  { key: "p4_6", label: "P4–P6 · 中优", short: "P4-6" },
  { key: "p1_3", label: "P1–P3 · 低优", short: "P1-3" },
];

const TIME_FILTER_OPTIONS: Array<{ key: TimeFilterKey; label: string; short: string }> = [
  { key: "all", label: "全部时间", short: "全时" },
  { key: "today", label: "今天更新", short: "今天" },
  { key: "3d", label: "近 3 天", short: "3天" },
  { key: "7d", label: "近 7 天", short: "7天" },
  { key: "30d", label: "近 30 天", short: "30天" },
  { key: "stale7d", label: "超 7 天未更", short: ">7天" },
];

const SORT_OPTIONS: Array<{ key: SortKey; label: string; short: string }> = [
  { key: "default", label: "排序：默认（优+新）", short: "默认" },
  { key: "priority_desc", label: "优先级：高 → 低", short: "优↓" },
  { key: "priority_asc", label: "优先级：低 → 高", short: "优↑" },
  { key: "updated_desc", label: "更新时间：新 → 旧", short: "更↓" },
  { key: "updated_asc", label: "更新时间：旧 → 新", short: "更↑" },
  { key: "created_desc", label: "创建时间：新 → 旧", short: "建↓" },
];

function priorityTierOf(priority: number): PriorityTier {
  if (priority >= 10) return "p10";
  if (priority === 9) return "p9";
  if (priority >= 7) return "high";
  if (priority >= 4) return "mid";
  return "low";
}

function matchesPriorityFilter(priority: number, key: PriorityFilterKey): boolean {
  switch (key) {
    case "p10": return priority >= 10;
    case "p9": return priority === 9;
    case "p7_8": return priority >= 7 && priority <= 8;
    case "p4_6": return priority >= 4 && priority <= 6;
    case "p1_3": return priority <= 3;
    default: return true;
  }
}

function matchesTimeFilter(updatedAt: string, key: TimeFilterKey, nowMs: number): boolean {
  if (key === "all") return true;
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return true;
  const diffMs = nowMs - ts;
  const dayMs = 24 * 60 * 60 * 1000;
  if (key === "today") {
    const startOfToday = new Date(nowMs);
    startOfToday.setHours(0, 0, 0, 0);
    return ts >= startOfToday.getTime();
  }
  if (key === "3d") return diffMs <= 3 * dayMs;
  if (key === "7d") return diffMs <= 7 * dayMs;
  if (key === "30d") return diffMs <= 30 * dayMs;
  if (key === "stale7d") return diffMs > 7 * dayMs;
  return true;
}

function sortCards(cards: WorkbenchCardItem[], sortKey: SortKey): WorkbenchCardItem[] {
  if (sortKey === "default") return cards;
  const copy = [...cards];
  copy.sort((a, b) => {
    if (sortKey === "priority_desc") {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return b.updatedAt.localeCompare(a.updatedAt);
    }
    if (sortKey === "priority_asc") {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return b.updatedAt.localeCompare(a.updatedAt);
    }
    if (sortKey === "updated_desc") return b.updatedAt.localeCompare(a.updatedAt);
    if (sortKey === "updated_asc") return a.updatedAt.localeCompare(b.updatedAt);
    if (sortKey === "created_desc") return b.createdAt.localeCompare(a.createdAt);
    return 0;
  });
  return copy;
}

function formatUpdatedDate(iso: string): { short: string; full: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { short: "—", full: iso || "—" };
  const pad = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return { short: `今天 ${hhmm}`, full };
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYesterday) return { short: `昨天 ${hhmm}`, full };
  if (d.getFullYear() === now.getFullYear()) {
    return { short: `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`, full };
  }
  return { short: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, full };
}

const NOTIFY_EVENT_LABELS: Record<MobileNotifyEventKind, string> = {
  task_completed: "任务完成",
  task_merged: "已合并",
  task_pr_open: "创建 PR",
  task_failed: "执行失败",
  task_awaiting_closeout: "待确认收尾",
  decision_escalated: "需审批升级",
  test: "测试",
};

function queueBadgeLabel(direct: Pick<DirectHerdrDispatchRecord, "queuePosition" | "queueHost">): string {
  const pos = typeof direct.queuePosition === "number" ? ` #${direct.queuePosition}` : "";
  const host = direct.queueHost?.trim() || "待分配";
  return `排队中${pos} · ${host}`;
}

function parseConcurrencyLimit(raw: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_MACHINE_CONCURRENCY_LIMIT || value > MAX_MACHINE_CONCURRENCY_LIMIT) {
    return { ok: false };
  }
  return { ok: true, value };
}

function machinePresence(alias: string, fleetNodes: FleetNodeSummary[]): "local" | "online" | "offline" | "unknown" {
  if (alias === "local") {
    const node = fleetNodes.find((item) => item.isLocal || item.hostAlias === "local");
    if (!node || node.online) return "local";
    return "offline";
  }
  const node = fleetNodes.find((item) => item.hostAlias === alias);
  if (!node) return "unknown";
  return node.online ? "online" : "offline";
}

function presenceLabel(presence: ReturnType<typeof machinePresence>): { text: string; cls: string } {
  switch (presence) {
    case "local": return { text: "本机在线", cls: "is-ok" };
    case "online": return { text: "在线", cls: "is-ok" };
    case "offline": return { text: "离线", cls: "is-bad" };
    default: return { text: "未探测", cls: "" };
  }
}

function collectConcurrencyMachines(input: {
  fleetNodes: FleetNodeSummary[];
  herdrMachines: string[];
  perMachineLimits: Record<string, number>;
  slots: MachineConcurrencySlotInfo[];
  added: string[];
}): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (name: string | null | undefined) => {
    const alias = (name ?? "").trim();
    if (!alias || alias === "auto" || seen.has(alias)) return;
    seen.add(alias);
    ordered.push(alias);
  };
  push("local");
  for (const node of input.fleetNodes) push(node.hostAlias);
  for (const machine of input.herdrMachines) push(machine);
  for (const machine of Object.keys(input.perMachineLimits)) push(machine);
  for (const slot of input.slots) push(slot.machine);
  for (const machine of input.added) push(machine);
  return ordered;
}

function shortFormation(mode: FormationMode | null | undefined): string {
  switch (mode) {
    case "solo": return "单兵";
    case "decompose": return "拆解";
    case "race": return "赛马";
    case "relay": return "接力";
    case "pair": return "结对";
    case "audit": return "审计";
    default: return "自动";
  }
}

const WORKBENCH_HASH_ROUTES = new Set(["pipeline", "dispatch-hub", "workbench"]);

function readTaskIdFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const raw = window.location.hash || "";
  const body = raw.startsWith("#") ? raw.slice(1) : raw;
  const qIdx = body.indexOf("?");
  if (qIdx < 0) return null;
  const route = body.slice(0, qIdx).trim();
  if (route && !WORKBENCH_HASH_ROUTES.has(route)) return null;
  const params = new URLSearchParams(body.slice(qIdx + 1));
  const taskId = params.get("task")?.trim();
  return taskId ? taskId : null;
}

const INTERVENTION_SOURCE_LABELS: Record<InterventionSourceKind, string> = {
  hflow_delivery: "Release Judge (needs_human)",
  ui_verify_blocked: "UI 视觉终验拦截",
  herdr_blocked: "Herdr 终端阻塞",
  pipeline_closeout: "待确认收尾",
  pipeline_design: "方案问答/拍板",
  agent_home_approval: "Agent Home 审批",
};

const DEFAULT_INTERVENTION_OPTIONS: Record<
  InterventionSourceKind,
  Array<{ label: string; detail?: string | null; action: InterventionActionKind }>
> = {
  hflow_delivery: [{ label: "批准交付", action: "approve_deliver" }],
  ui_verify_blocked: [{ label: "豁免 UI", action: "waive_ui_verify" }],
  herdr_blocked: [{ label: "切到 Herdr 确认", action: "focus_herdr" }],
  pipeline_closeout: [{ label: "执行收尾交付", action: "apply_closeout" }],
  pipeline_design: [{ label: "提交回答", action: "answer_design" }],
  agent_home_approval: [
    { label: "批准", action: "approve_agent_home" },
    { label: "拒绝", action: "reject_agent_home" },
  ],
};

function interventionActionBtnClass(
  item: UnifiedInterventionItem,
  action: InterventionActionKind,
  index: number,
): string {
  if (action === "reject_agent_home") return "ewb-btn-danger";
  if (item.recommendedAction && item.recommendedAction === action) return "ewb-btn-forest";
  if (!item.recommendedAction) {
    if (
      action === "approve_deliver" ||
      action === "resume_deliver" ||
      action === "apply_closeout" ||
      action === "approve_agent_home"
    ) {
      return "ewb-btn-forest";
    }
    if (
      index === 0 &&
      (action === "waive_ui_verify" || action === "answer_design" || action === "focus_herdr")
    ) {
      return "ewb-btn-primary";
    }
  }
  return "";
}

function formatExecutorOptionText(e: PipelineExecutorOption, extra?: string): string {
  const parts: string[] = [e.modelId ? `${e.name} [${e.modelId}]` : e.name];
  if (e.healthStatus === "blocked") {
    parts.push("配额退避");
  } else if (e.degraded || e.healthStatus === "degraded") {
    parts.push("降级");
  }
  if (extra) parts.push(extra);
  return parts.join(" · ");
}

function hasExecutorSlotMeta(exec: PipelineExecutorOption | null | undefined): boolean {
  if (!exec) return false;
  return Boolean(
    exec.modelId ||
      exec.degraded ||
      exec.healthStatus === "degraded" ||
      exec.healthStatus === "blocked",
  );
}

function renderExecutorSlotBadges(exec: PipelineExecutorOption | null | undefined): ReactNode {
  if (!hasExecutorSlotMeta(exec) || !exec) return null;
  const modelTitleParts: string[] = [];
  if (exec.slot) modelTitleParts.push(`槽位 ${exec.slot}`);
  if (exec.modelFamily) modelTitleParts.push(`模型族 ${exec.modelFamily}`);
  if (exec.quotaBucket) modelTitleParts.push(`配额桶 ${exec.quotaBucket}`);
  if (exec.pinned) modelTitleParts.push("已固定");
  const modelTitle = modelTitleParts.length > 0 ? modelTitleParts.join(" · ") : `模型 ${exec.modelId}`;
  return (
    <>
      {exec.modelId ? (
        <span className="ewb-badge is-node" title={modelTitle}>
          {exec.modelId}
        </span>
      ) : null}
      {exec.healthStatus === "blocked" ? (
        <span className="ewb-badge is-bad" title={exec.blockedReason ?? "当前配额退避或不可用"}>
          配额退避
        </span>
      ) : (exec.degraded || exec.healthStatus === "degraded") ? (
        <span className="ewb-badge is-warn" title={exec.blockedReason ?? "当前模型槽位降级"}>
          降级
        </span>
      ) : null}
    </>
  );
}

export function ExecutionWorkbench({ nav, onOpenPage }: ExecutionWorkbenchProps) {
  const [board, setBoard] = useState<FourStageBoardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Filters & per-column view controls
  const [originFilter, setOriginFilter] = useState<"" | TaskOriginSource>("");
  const [projectFilter, setProjectFilter] = useState("");
  const [search, setSearch] = useState("");
  const [globalPriorityFilter, setGlobalPriorityFilter] = useState<PriorityFilterKey>("all");
  const [globalTimeFilter, setGlobalTimeFilter] = useState<TimeFilterKey>("all");
  const [globalSort, setGlobalSort] = useState<SortKey>("default");
  const [colFilters, setColFilters] = useState<Record<PipelineStage, ColumnFilterState>>({
    todo: { ...DEFAULT_COL_FILTER },
    design: { ...DEFAULT_COL_FILTER },
    working: { ...DEFAULT_COL_FILTER },
    finish: { ...DEFAULT_COL_FILTER },
  });
  const [finishView, setFinishView] = useState<FinishListView>("completed");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [intakeCollapsed, setIntakeCollapsed] = useState(false);

  // Popovers & overlays
  const [interventionsOpen, setInterventionsOpen] = useState(false);
  const [interventions, setInterventions] = useState<UnifiedInterventionItem[]>([]);
  const [interventionsTotal, setInterventionsTotal] = useState(0);
  const [loadingInterventions, setLoadingInterventions] = useState(false);
  const [syncingInterventions, setSyncingInterventions] = useState(false);
  const [resolvingInterventionId, setResolvingInterventionId] = useState<string | null>(null);
  const [interventionError, setInterventionError] = useState("");
  const [interventionReasons, setInterventionReasons] = useState<Record<string, string>>({});
  const [fleetOpen, setFleetOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [feederOpen, setFeederOpen] = useState(false);
  const [feederStatus, setFeederStatus] = useState<QueueLoadFeederStatusView | null>(null);
  const [feederBusy, setFeederBusy] = useState<"patch" | "dry" | "tick" | null>(null);
  const [feederResult, setFeederResult] = useState<QueueLoadFeederTickResult | null>(null);
  const [quickFormOpen, setQuickFormOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [pendingDeepLinkTaskId, setPendingDeepLinkTaskId] = useState<string | null>(() => readTaskIdFromHash());

  // Action busy flags
  const [togglingAutopilot, setTogglingAutopilot] = useState(false);
  const [ticking, setTicking] = useState(false);
  const [syncingGtm, setSyncingGtm] = useState(false);
  const [probingFleet, setProbingFleet] = useState(false);
  const [syncingHflow, setSyncingHflow] = useState(false);
  const [advancingId, setAdvancingId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [savingPolicyRepo, setSavingPolicyRepo] = useState<string | null>(null);
  const [savingDeliverySettings, setSavingDeliverySettings] = useState(false);
  const [reconcilingDirect, setReconcilingDirect] = useState(false);
  const [policySearch, setPolicySearch] = useState("");
  const [verifyDrafts, setVerifyDrafts] = useState<Record<string, string>>({});
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [concurrencySnap, setConcurrencySnap] = useState<PipelineConcurrencySnapshot | null>(null);
  const [savingConcurrency, setSavingConcurrency] = useState(false);
  const [defaultLimitInput, setDefaultLimitInput] = useState(String(DEFAULT_MACHINE_CONCURRENCY_LIMIT));
  const [machineLimitInputs, setMachineLimitInputs] = useState<Record<string, string>>({});
  const [addedMachines, setAddedMachines] = useState<string[]>([]);
  const [newMachineAlias, setNewMachineAlias] = useState("");
  const [newMachineLimit, setNewMachineLimit] = useState("");
  const concurrencyDirtyRef = useRef(false);
  const [notifyStatus, setNotifyStatus] = useState<MobileNotifyStatusResponse | null>(null);
  const [notifyLoadError, setNotifyLoadError] = useState("");
  const [savingNotify, setSavingNotify] = useState(false);
  const [testingNotify, setTestingNotify] = useState(false);
  const [notifyFeedback, setNotifyFeedback] = useState<{ text: string; tone: "ok" | "warn" | "error" } | null>(null);
  const [notifyWebhookInput, setNotifyWebhookInput] = useState("");
  const [webhookVisible, setWebhookVisible] = useState(false);
  const [notifyTestNote, setNotifyTestNote] = useState("");
  const [notifyDraft, setNotifyDraft] = useState({
    enabled: false,
    mobileBaseUrl: "",
    notifyOnCompleted: false,
    notifyOnFailed: false,
    notifyOnPrOpen: false,
    notifyOnAwaitingCloseout: false,
    notifyOnDecisionEscalated: false,
  });
  const notifyDirtyRef = useRef(false);

  // Quick-form state (minimal + optional herdr-flow params)
  const [qfProject, setQfProject] = useState("");
  const [qfTitle, setQfTitle] = useState("");
  const [qfDesc, setQfDesc] = useState("");
  const [qfExecutor, setQfExecutor] = useState("auto");
  const [qfCwd, setQfCwd] = useState("");
  const [qfFormation, setQfFormation] = useState<FormationMode>("auto");
  const [qfIsolation, setQfIsolation] = useState<HerdrIsolationMode>("auto");
  const [qfHost, setQfHost] = useState("auto");
  const [qfVerify, setQfVerify] = useState("");
  const [qfBusy, setQfBusy] = useState(false);

  // New repo policy form
  const [newPolicyRepo, setNewPolicyRepo] = useState("");

  const seqRef = useRef(0);
  const interventionSeqRef = useRef(0);
  const filterKey = `${projectFilter}\0${originFilter}\0${search.trim()}`;
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;
  const [boardLoadedKey, setBoardLoadedKey] = useState<string | null>(null);
  const [boardLoadEpoch, setBoardLoadEpoch] = useState(0);
  const deepLinkRefreshedRef = useRef<{ taskId: string; epoch: number } | null>(null);
  const finishCompletedTabRef = useRef<HTMLButtonElement>(null);
  const finishArchivedTabRef = useRef<HTMLButtonElement>(null);

  const loadBoard = useCallback(async (opts?: { silent?: boolean }) => {
    const seq = ++seqRef.current;
    const reqKey = `${projectFilter}\0${originFilter}\0${search.trim()}`;
    if (!opts?.silent) setLoading((prev) => prev && !board);
    const params = new URLSearchParams();
    if (projectFilter) params.set("project", projectFilter);
    if (originFilter) params.set("originSource", originFilter);
    if (search.trim()) params.set("search", search.trim());
    const qs = params.toString() ? `?${params.toString()}` : "";
    try {
      const data = await request<FourStageBoardResponse>(`/api/opc/pipeline/board${qs}`);
      if (seq !== seqRef.current) return;
      setBoard(data);
      setBoardLoadedKey(reqKey);
      setBoardLoadEpoch((prev) => prev + 1);
      setError("");
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(err instanceof Error ? err.message : "加载统一执行工作台失败");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [projectFilter, originFilter, search]);

  const latestLoadBoardRef = useRef(loadBoard);
  latestLoadBoardRef.current = loadBoard;

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  // Listen to sidebar Autopilot toggle updates
  useEffect(() => {
    const onUpdated = () => {
      void loadBoard({ silent: true });
    };
    window.addEventListener("opc:autopilot-updated", onUpdated);
    return () => window.removeEventListener("opc:autopilot-updated", onUpdated);
  }, [loadBoard]);

  // A drawer also follows changes made directly in Herdr, including finished tasks.
  const hasActiveWork = Boolean(
    board && ((board.counts.design ?? 0) > 0 || (board.counts.working ?? 0) > 0),
  );
  useEffect(() => {
    if (!hasActiveWork && !selectedTaskId) return;
    const refresh = () => { if (!document.hidden) void loadBoard({ silent: true }); };
    if (selectedTaskId) refresh();
    const timer = setInterval(refresh, 8000);
    window.addEventListener("focus", refresh);
    return () => { clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [hasActiveWork, selectedTaskId, loadBoard]);

  const loadConcurrency = useCallback(async () => {
    try {
      const snap = await request<PipelineConcurrencySnapshot>("/api/opc/pipeline/concurrency");
      setConcurrencySnap(snap);
    } catch {
      // 看板字段仍可能带上并发快照；面板保存时会再提示具体错误。
    }
  }, []);

  const loadNotifyStatus = useCallback(async () => {
    try {
      const status = await request<MobileNotifyStatusResponse>("/api/opc/notifications/config");
      setNotifyStatus(status);
      setNotifyLoadError("");
    } catch (err) {
      setNotifyLoadError(err instanceof Error ? err.message : "读取手机通知配置失败");
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const taskId = readTaskIdFromHash();
      if (taskId) {
        deepLinkRefreshedRef.current = null;
        setPendingDeepLinkTaskId(taskId);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const loadInterventions = useCallback(async (opts?: { surfaceError?: boolean }) => {
    const seq = ++interventionSeqRef.current;
    setLoadingInterventions(true);
    try {
      const res = await request<InterventionListResponse>("/api/opc/interventions?status=open");
      if (seq !== interventionSeqRef.current) return;
      const items = res.items ?? [];
      setInterventions(items);
      setInterventionsTotal(typeof res.total === "number" ? res.total : items.length);
      setInterventionError("");
    } catch (err) {
      if (seq !== interventionSeqRef.current) return;
      if (opts?.surfaceError) {
        setInterventionError(err instanceof Error ? err.message : "加载待人工干预列表失败");
      } else {
        setInterventions([]);
        setInterventionsTotal(0);
      }
    } finally {
      if (seq === interventionSeqRef.current) setLoadingInterventions(false);
    }
  }, []);

  useEffect(() => {
    void loadInterventions();
    const timer = setInterval(() => {
      if (!document.hidden) void loadInterventions();
    }, 15_000);
    return () => clearInterval(timer);
  }, [loadInterventions]);

  useEffect(() => {
    void loadConcurrency();
    void loadNotifyStatus();
  }, [loadConcurrency, loadNotifyStatus]);

  useEffect(() => {
    if (board?.concurrency) setConcurrencySnap(board.concurrency);
  }, [board?.concurrency]);

  const loadFeeder = useCallback(async () => {
    try {
      setFeederStatus(await request<QueueLoadFeederStatusView>("/api/opc/pipeline/queue-feeder"));
    } catch {
      // 看板字段 queueFeeder 仍可兜底展示；面板操作时再提示具体错误。
    }
  }, []);

  useEffect(() => {
    if (board?.queueFeeder) setFeederStatus(board.queueFeeder);
  }, [board?.queueFeeder]);

  useEffect(() => {
    if (concurrencyDirtyRef.current) return;
    const settings = concurrencySnap?.settings;
    if (!settings) return;
    setDefaultLimitInput(String(settings.defaultMaxConcurrent || DEFAULT_MACHINE_CONCURRENCY_LIMIT));
    const next: Record<string, string> = {};
    for (const [host, limit] of Object.entries(settings.perMachineLimits ?? {})) {
      if (host && typeof limit === "number") next[host] = String(limit);
    }
    setMachineLimitInputs(next);
  }, [concurrencySnap?.settings]);

  useEffect(() => {
    if (notifyDirtyRef.current) return;
    const config = notifyStatus?.config;
    if (!config) return;
    setNotifyDraft({
      enabled: config.enabled,
      mobileBaseUrl: config.mobileBaseUrl ?? "",
      notifyOnCompleted: config.notifyOnCompleted,
      notifyOnFailed: config.notifyOnFailed,
      notifyOnPrOpen: config.notifyOnPrOpen,
      notifyOnAwaitingCloseout: config.notifyOnAwaitingCloseout,
      notifyOnDecisionEscalated: config.notifyOnDecisionEscalated,
    });
  }, [notifyStatus?.config]);

  const completedFinishCards = useMemo(
    () => (board?.stages.finish ?? []).filter((card) => !isArchivedTaskStatus(card.status)),
    [board?.stages.finish],
  );
  const archivedFinishCards = useMemo(
    () => (board?.archived ?? []).filter((card) => isArchivedTaskStatus(card.status)),
    [board?.archived],
  );
  const completedFinishCount = board?.counts.finish ?? completedFinishCards.length;
  const archivedFinishCount = board?.counts.archived ?? archivedFinishCards.length;

  const activeStageCards = useMemo<Record<PipelineStage, WorkbenchCardItem[]>>(
    () => ({
      todo: board?.stages.todo ?? [],
      design: board?.stages.design ?? [],
      working: board?.stages.working ?? [],
      finish: finishView === "archived" ? archivedFinishCards : completedFinishCards,
    }),
    [board?.stages.todo, board?.stages.design, board?.stages.working, finishView, archivedFinishCards, completedFinishCards],
  );

  const allCards = useMemo(() => {
    if (!board) return [];
    return [
      ...board.stages.todo,
      ...board.stages.design,
      ...board.stages.working,
      ...completedFinishCards,
      ...archivedFinishCards,
    ];
  }, [board, completedFinishCards, archivedFinishCards]);

  const selectedTask = useMemo(
    () => (selectedTaskId ? allCards.find((c) => c.id === selectedTaskId) ?? null : null),
    [allCards, selectedTaskId],
  );

  const openTaskById = useCallback((taskId: string) => {
    if (allCards.some((card) => card.id === taskId)) {
      setSelectedTaskId(taskId);
      setPendingDeepLinkTaskId(null);
      deepLinkRefreshedRef.current = null;
      return;
    }
    deepLinkRefreshedRef.current = null;
    setPendingDeepLinkTaskId(taskId);
  }, [allCards]);

  const closeTaskDrawer = useCallback(() => {
    setSelectedTaskId(null);
    const raw = location.hash || "";
    const qIdx = raw.indexOf("?");
    if (qIdx >= 0) {
      const params = new URLSearchParams(raw.slice(qIdx + 1));
      if (params.has("task")) {
        params.delete("task");
        const base = raw.slice(0, qIdx);
        const nextHash = params.size > 0 ? `${base}?${params.toString()}` : base;
        try {
          window.history.replaceState(null, "", nextHash || "#dispatch-hub");
        } catch {
          // ignore history restrictions
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!board || !pendingDeepLinkTaskId || boardLoadedKey !== filterKey) return;
    if (allCards.some((card) => card.id === pendingDeepLinkTaskId)) {
      setSelectedTaskId(pendingDeepLinkTaskId);
      setPendingDeepLinkTaskId(null);
      deepLinkRefreshedRef.current = null;
      return;
    }
    if (projectFilter || originFilter || search.trim()) {
      setProjectFilter("");
      setOriginFilter("");
      setSearch("");
      return;
    }
    if (deepLinkRefreshedRef.current?.taskId !== pendingDeepLinkTaskId) {
      deepLinkRefreshedRef.current = { taskId: pendingDeepLinkTaskId, epoch: boardLoadEpoch };
      void latestLoadBoardRef.current({ silent: true });
      return;
    }
    if (boardLoadEpoch > deepLinkRefreshedRef.current.epoch) {
      setPendingDeepLinkTaskId(null);
      deepLinkRefreshedRef.current = null;
    }
  }, [board, boardLoadedKey, boardLoadEpoch, filterKey, allCards, pendingDeepLinkTaskId, projectFilter, originFilter, search]);

  const autopilotEnabled = Boolean(board?.autopilot?.enabled);
  const agentPool = board?.autopilot?.summary?.agentPool ?? null;
  const fleetNodes = board?.fleetNodes ?? [];
  const executors = board?.executors ?? [];
  const defaultExecutorId = board?.defaultExecutorId ?? null;
  const herdrMachines = board?.herdrMachines ?? [];
  const onlineNodes = fleetNodes.filter((n) => n.online);
  const projects = board?.projects ?? [];
  const activeFilterCount = [
    Boolean(projectFilter), Boolean(originFilter), globalPriorityFilter !== "all",
    globalTimeFilter !== "all", globalSort !== "default",
  ].filter(Boolean).length;
  const feederConfig = feederStatus?.config ?? null;
  const feederLocal: MachineLoadSnapshot | null = feederStatus?.machines.find((m) => m.machine === "local") ?? null;
  const feederSlots = feederStatus?.machines.reduce((sum, m) => sum + m.availableInsertSlots, 0) ?? 0;
  const feederLastTick = feederStatus?.lastTick ?? null;
  const concurrencyMachines = useMemo(
    () => collectConcurrencyMachines({
      fleetNodes,
      herdrMachines,
      perMachineLimits: concurrencySnap?.settings.perMachineLimits ?? {},
      slots: concurrencySnap?.machines ?? [],
      added: addedMachines,
    }),
    [fleetNodes, herdrMachines, concurrencySnap?.settings.perMachineLimits, concurrencySnap?.machines, addedMachines],
  );
  const concurrencyActive = concurrencySnap?.totalActive ?? 0;
  const concurrencyQueued = concurrencySnap?.totalQueued ?? 0;
  const concurrencyCap = concurrencySnap
    ? (concurrencySnap.machines.length > 0
      ? concurrencySnap.machines.reduce((sum, slot) => sum + slot.limit, 0)
      : concurrencySnap.settings.defaultMaxConcurrent)
    : DEFAULT_MACHINE_CONCURRENCY_LIMIT;
  const notifyLive = Boolean(notifyStatus?.config.enabled && notifyStatus.config.feishuWebhookConfigured);
  const notifyLogs = useMemo(
    () => [...(notifyStatus?.recentLogs ?? [])]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .slice(0, 5),
    [notifyStatus?.recentLogs],
  );

  async function onRescanExecutors() {
    await request("/api/opc/pipeline/executors?refresh=1");
    await loadBoard({ silent: true });
  }

  async function onToggleAutopilot() {
    if (togglingAutopilot) return;
    setTogglingAutopilot(true);
    setError("");
    setNotice("");
    try {
      const next = !autopilotEnabled;
      await request("/api/opc/autopilot/toggle", {
        method: "POST",
        body: JSON.stringify({ enabled: next }),
      });
      window.dispatchEvent(new CustomEvent("opc:autopilot-updated", { detail: { enabled: next } }));
      setNotice(next ? "自动演化总开关已开启" : "自动演化已暂停（对话与手动派发不受影响）");
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换总开关失败");
    } finally {
      setTogglingAutopilot(false);
    }
  }

  async function onRunAutopilotTick() {
    if (ticking) return;
    setTicking(true);
    setError("");
    setNotice("");
    try {
      const res = await request<{ cycle?: { dispatchedTasks?: number; analyzedLinks?: number; skippedReason?: string | null } }>(
        "/api/opc/autopilot/tick",
        { method: "POST", body: JSON.stringify({ dryRun: false }) },
      );
      const c = res.cycle;
      setNotice(
        c?.skippedReason
          ? `本轮巡检跳过：${c.skippedReason}`
          : `本轮演化巡检完成：深析 ${c?.analyzedLinks ?? 0} 边 · 派发 ${c?.dispatchedTasks ?? 0} 任务`,
      );
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "运行演化巡检失败");
    } finally {
      setTicking(false);
    }
  }

  async function onSyncGtm() {
    if (syncingGtm) return;
    setSyncingGtm(true);
    setError("");
    setNotice("");
    try {
      const res = await request<GtmDiscoverySyncResult>("/api/opc/discovery/gtm/sync", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (!res.reachable) {
        const endpoint = res.gtmAgentUrl || board?.gtmStatus?.gtmAgentUrl || "http://100.108.223.41:52334";
        setNotice(`GTM 需求雷达 (${endpoint}) 当前未启动，已静默跳过`);
      } else {
        setNotice(
          `GTM 雷达已同步：新增 ${res.createdTaskIds.length} 项待办（去重 ${res.dedupedCount} · 过滤外呼草稿 ${res.skippedDraftsCount} · Focus Gate 暂缓 ${res.deferredByFocusGateIds.length}）`,
        );
      }
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "同步 GTM 雷达失败");
    } finally {
      setSyncingGtm(false);
    }
  }

  async function onProbeFleet() {
    if (probingFleet) return;
    setProbingFleet(true);
    setError("");
    try {
      await request("/api/opc/fleet/nodes?refresh=1");
      await loadBoard({ silent: true });
      setNotice("已刷新全机池负载与 CLI 状态");
    } catch (err) {
      setError(err instanceof Error ? err.message : "刷新机器节点失败");
    } finally {
      setProbingFleet(false);
    }
  }

  async function onSyncInterventionInbox() {
    if (syncingInterventions) return;
    setSyncingInterventions(true);
    setInterventionError("");
    try {
      const res = await request<{
        ok?: boolean;
        appliedCount?: number;
        syncedCount?: number;
        summary?: string;
      }>("/api/opc/interventions/sync-inbox", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const count =
        typeof res.appliedCount === "number"
          ? res.appliedCount
          : typeof res.syncedCount === "number"
            ? res.syncedCount
            : null;
      setNotice(
        res.summary?.trim() ||
          (count !== null
            ? `已同步 Plannotator 回复（处理 ${count} 条）`
            : "已同步 Plannotator 回复"),
      );
      await Promise.all([
        loadInterventions({ surfaceError: true }),
        loadBoard({ silent: true }),
      ]);
    } catch (err) {
      setInterventionError(err instanceof Error ? err.message : "同步 Plannotator 回复失败");
    } finally {
      setSyncingInterventions(false);
    }
  }

  async function onResolveIntervention(
    item: UnifiedInterventionItem,
    opt: { label: string; action: InterventionActionKind },
  ) {
    if (resolvingInterventionId) return;
    const draft = (interventionReasons[item.id] ?? "").trim();
    const payload: {
      action: InterventionActionKind;
      reason?: string;
      fixInstruction?: string;
      answer?: string;
      questionId?: string;
    } = { action: opt.action };

    if (opt.action === "waive_ui_verify") {
      if (!draft) {
        setInterventionError("豁免 UI 终验请先填写原因");
        return;
      }
      payload.reason = draft;
    } else if (opt.action === "answer_design") {
      const answerText = (draft || (item.options.length > 0 ? opt.label : "")).trim();
      if (!answerText) {
        setInterventionError("请先输入方案回答内容");
        return;
      }
      payload.answer = answerText;
      if (item.designQuestionId) payload.questionId = item.designQuestionId;
    } else if (opt.action === "return_to_fix") {
      if (draft) payload.fixInstruction = draft;
    }

    setResolvingInterventionId(item.id);
    setInterventionError("");
    try {
      const res = await request<{ ok?: boolean; summary?: string; message?: string }>(
        `/api/opc/interventions/${encodeURIComponent(item.id)}/resolve`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
      );
      setInterventionReasons((prev) => {
        if (!(item.id in prev)) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setNotice(
        res?.summary?.trim() ||
          res?.message?.trim() ||
          `已处理待人工干预「${item.title.slice(0, 40)}」：${opt.label}`,
      );
      await Promise.all([
        loadInterventions({ surfaceError: true }),
        loadBoard({ silent: true }),
      ]);
    } catch (err) {
      setInterventionError(err instanceof Error ? err.message : `处理待人工干预失败：${opt.label}`);
    } finally {
      setResolvingInterventionId(null);
    }
  }

  async function onSyncHflowNodes() {
    if (syncingHflow) return;
    setSyncingHflow(true);
    setError("");
    setNotice("");
    try {
      const res = await request<{ ok?: boolean; results?: Record<string, { ok?: boolean }> }>(
        "/api/opc/fleet/sync-hflow",
        { method: "POST", body: JSON.stringify({}) },
      );
      const count = Object.values(res.results ?? {}).filter((v) => v?.ok).length;
      setNotice(`已同步单文件 hflow v3 到 ${count} 台在线纳管机器`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "同步 hflow v3 失败");
    } finally {
      setSyncingHflow(false);
    }
  }

  async function onAdvanceTask(taskId: string, targetStage: "design" | "working") {
    if (advancingId) return;
    setAdvancingId(taskId);
    setError("");
    setNotice("");
    try {
      await request(`/api/opc/pipeline/tasks/${encodeURIComponent(taskId)}/advance`, {
        method: "POST",
        body: JSON.stringify({ targetStage }),
      });
      setNotice(targetStage === "design" ? "已推入 Design 方案设计并启动调研" : "已跳过设计直接推入 Working 执行");
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "推进任务失败");
    } finally {
      setAdvancingId(null);
    }
  }

  async function onQuickAdmit(event: FormEvent) {
    event.preventDefault();
    if (qfBusy || !qfTitle.trim()) return;
    setQfBusy(true);
    setError("");
    setNotice("");
    try {
      const herdrFlow: HerdrFlowDispatchParams = {};
      if (qfFormation !== "auto") herdrFlow.mode = qfFormation;
      if (qfIsolation !== "auto") herdrFlow.isolation = qfIsolation;
      if (qfHost !== "auto") herdrFlow.host = qfHost;
      if (qfVerify.trim()) herdrFlow.verify = qfVerify.trim();
      if (qfCwd.trim()) herdrFlow.cwd = qfCwd.trim();
      const res = await request<{ stage?: PipelineStage; autoAdvanced?: boolean }>("/api/opc/pipeline/admit", {
        method: "POST",
        body: JSON.stringify({
          project: qfProject.trim() || "default",
          title: qfTitle.trim(),
          description: qfDesc.trim(),
          verifyCommand: qfVerify.trim() || undefined,
          originSource: "manual",
          executorId: qfExecutor === "auto" ? null : qfExecutor,
          herdrFlow: Object.keys(herdrFlow).length > 0 ? herdrFlow : null,
          formation: qfFormation,
          targetHost: qfHost,
          autoAdvance: false,
        }),
      });
      setQfTitle("");
      setQfDesc("");
      setQfVerify("");
      setQfCwd("");
      setQuickFormOpen(false);
      setNotice(`已写入 ${PIPELINE_STAGE_LABELS[res.stage ?? "todo"]}`);
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "快捷建卡失败");
    } finally {
      setQfBusy(false);
    }
  }

  async function onUpdateDeliverySettings(
    patch: Partial<Omit<PipelineDeliverySettings, "updatedAt">>,
    opts?: { rethrow?: boolean },
  ) {
    if (savingDeliverySettings) return;
    setSavingDeliverySettings(true);
    setError("");
    try {
      await request("/api/opc/pipeline/delivery-settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      const keys = Object.keys(patch);
      if (keys.length === 1 && keys[0] === "defaultExecutorId") {
        if (patch.defaultExecutorId) {
          const matched = executors.find((e) => e.id === patch.defaultExecutorId);
          setNotice(`已将「${matched?.name ?? patch.defaultExecutorId}」设为全局默认执行者（后续派发自动生效）`);
        } else {
          setNotice("已恢复默认执行者为按扫描优先级自动选择");
        }
      } else {
        setNotice("已保存全局交付与合并策略（新派发与巡检立即生效）");
      }
      await loadBoard({ silent: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存交付策略失败";
      setError(msg);
      if (opts?.rethrow) throw err;
    } finally {
      setSavingDeliverySettings(false);
    }
  }

  async function onToggleRepoPolicy(
    repo: string,
    patch: {
      protectedRepo?: boolean;
      autoPush?: boolean;
      closeoutMode?: RepoCloseoutOverride;
      qualityGate?: RepoQualityGateOverride;
      defaultVerifyCommand?: string | null;
    },
  ) {
    if (!repo.trim() || savingPolicyRepo) return;
    setSavingPolicyRepo(repo);
    setError("");
    try {
      await request("/api/opc/pipeline/repo-policies", {
        method: "PUT",
        body: JSON.stringify({ repo: repo.trim(), ...patch }),
      });
      setNewPolicyRepo("");
      setNotice(`已更新仓库「${repo.trim()}」的合并策略`);
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新仓库策略失败");
    } finally {
      setSavingPolicyRepo(null);
    }
  }

  async function onCancelQueued(taskId: string) {
    if (stoppingId) return;
    setStoppingId(taskId);
    setError("");
    setNotice("");
    try {
      await request(`/api/opc/pipeline/tasks/${encodeURIComponent(taskId)}/stop`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setNotice("已取消排队");
      await loadBoard({ silent: true });
      void loadConcurrency();
    } catch (err) {
      setError(err instanceof Error ? err.message : "取消排队失败");
    } finally {
      setStoppingId(null);
    }
  }

  async function onPatchFeeder(patch: QueueLoadFeederPatch, doneNotice: string) {
    if (feederBusy) return;
    setFeederBusy("patch");
    setError("");
    setNotice("");
    try {
      await request("/api/opc/pipeline/queue-feeder", { method: "PATCH", body: JSON.stringify(patch) });
      setNotice(doneNotice);
      await loadFeeder();
      void loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新定时补队列配置失败");
    } finally {
      setFeederBusy(null);
    }
  }

  async function onFeederTick(dryRun: boolean) {
    if (feederBusy) return;
    setFeederBusy(dryRun ? "dry" : "tick");
    setError("");
    setNotice("");
    try {
      const result = await request<QueueLoadFeederTickResult>("/api/opc/pipeline/queue-feeder/tick", {
        method: "POST",
        body: JSON.stringify({ dryRun }),
      });
      setFeederResult(result);
      setNotice(
        dryRun
          ? `扫描预览：可补入 ${result.proposed.length} 项（候选 ${result.eligibleCount} / 待办 ${result.scannedCount}）`
          : `已补入队列 ${result.enqueued.length} 项（候选 ${result.eligibleCount} / 待办 ${result.scannedCount}）`,
      );
      if (!dryRun) {
        await loadFeeder();
        await loadBoard({ silent: true });
        void loadConcurrency();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : dryRun ? "扫描预览失败" : "立即补队列失败");
    } finally {
      setFeederBusy(null);
    }
  }

  async function onSaveConcurrency() {
    if (savingConcurrency) return;
    const parsedDefault = parseConcurrencyLimit(defaultLimitInput);
    if (!parsedDefault.ok || parsedDefault.value == null) {
      setError(`默认并发上限需为 ${MIN_MACHINE_CONCURRENCY_LIMIT}–${MAX_MACHINE_CONCURRENCY_LIMIT} 的整数`);
      return;
    }
    const perMachineLimits: Record<string, number | null> = {};
    const keys = new Set<string>([
      ...Object.keys(concurrencySnap?.settings.perMachineLimits ?? {}),
      ...Object.keys(machineLimitInputs),
      ...addedMachines,
    ]);
    for (const key of keys) {
      const raw = machineLimitInputs[key];
      if (raw === undefined) {
        const serverLimit = concurrencySnap?.settings.perMachineLimits[key];
        if (typeof serverLimit === "number") perMachineLimits[key] = serverLimit;
        continue;
      }
      const parsed = parseConcurrencyLimit(raw);
      if (!parsed.ok) {
        setError(`机器「${key}」的并发上限需为 ${MIN_MACHINE_CONCURRENCY_LIMIT}–${MAX_MACHINE_CONCURRENCY_LIMIT} 的整数，或留空继承默认`);
        return;
      }
      perMachineLimits[key] = parsed.value;
    }
    setSavingConcurrency(true);
    setError("");
    try {
      const patch: PipelineConcurrencyPatch = { defaultMaxConcurrent: parsedDefault.value };
      if (keys.size > 0) patch.perMachineLimits = perMachineLimits;
      const snap = await request<PipelineConcurrencySnapshot>("/api/opc/pipeline/concurrency", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      concurrencyDirtyRef.current = false;
      setAddedMachines([]);
      setConcurrencySnap(snap);
      setNotice("已保存按机器并发上限");
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存并发配置失败");
    } finally {
      setSavingConcurrency(false);
    }
  }

  function onAddConcurrencyMachine() {
    const alias = newMachineAlias.trim();
    if (!alias || alias === "auto") {
      setError("请填写机器别名，例如 ubuntu1、H20 或 win4090");
      return;
    }
    const parsed = parseConcurrencyLimit(newMachineLimit);
    if (!parsed.ok || parsed.value == null) {
      setError(`新机器并发上限需为 ${MIN_MACHINE_CONCURRENCY_LIMIT}–${MAX_MACHINE_CONCURRENCY_LIMIT} 的整数`);
      return;
    }
    concurrencyDirtyRef.current = true;
    setAddedMachines((prev) => (prev.includes(alias) ? prev : [...prev, alias]));
    setMachineLimitInputs((prev) => ({ ...prev, [alias]: String(parsed.value) }));
    setNewMachineAlias("");
    setNewMachineLimit("");
    setError("");
    setNotice(`已加入「${alias}」的并发上限，点击保存并发配置后生效`);
  }

  function patchNotifyDraft(patch: Partial<typeof notifyDraft>) {
    notifyDirtyRef.current = true;
    setNotifyDraft((prev) => ({ ...prev, ...patch }));
  }

  async function onSaveNotify() {
    if (savingNotify) return;
    const webhook = notifyWebhookInput.trim();
    if (webhook && !/^https:\/\/.+/i.test(webhook)) {
      const msg = "Webhook 需要是 https:// 开头的完整地址；留空则不覆盖已保存的值";
      setError(msg);
      setNotifyFeedback({ text: msg, tone: "error" });
      return;
    }
    const patch: MobileNotifyConfigPatch = {
      enabled: notifyDraft.enabled,
      mobileBaseUrl: notifyDraft.mobileBaseUrl.trim(),
      notifyOnCompleted: notifyDraft.notifyOnCompleted,
      notifyOnFailed: notifyDraft.notifyOnFailed,
      notifyOnPrOpen: notifyDraft.notifyOnPrOpen,
      notifyOnAwaitingCloseout: notifyDraft.notifyOnAwaitingCloseout,
      notifyOnDecisionEscalated: notifyDraft.notifyOnDecisionEscalated,
    };
    if (webhook) patch.feishuWebhookUrl = webhook;
    setSavingNotify(true);
    setError("");
    setNotifyFeedback(null);
    try {
      const status = await request<MobileNotifyStatusResponse>("/api/opc/notifications/config", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      notifyDirtyRef.current = false;
      setNotifyWebhookInput("");
      setWebhookVisible(false);
      setNotifyStatus(status);
      setNotifyLoadError("");
      setNotice("已保存手机通知配置");
      setNotifyFeedback({ text: "配置已保存", tone: "ok" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存手机通知配置失败";
      setError(msg);
      setNotifyFeedback({ text: msg, tone: "error" });
    } finally {
      setSavingNotify(false);
    }
  }

  async function onTestNotify() {
    if (testingNotify) return;
    setTestingNotify(true);
    setError("");
    setNotifyFeedback(null);
    try {
      const note = notifyTestNote.trim();
      const res = await request<{ result: MobileNotifySendResult; status: MobileNotifyStatusResponse }>(
        "/api/opc/notifications/test",
        { method: "POST", body: JSON.stringify(note ? { note } : {}) },
      );
      setNotifyStatus(res.status);
      if (res.result.sent) {
        setNotice("测试卡片已发到飞书");
        setNotifyFeedback({ text: "测试卡片已发送", tone: "ok" });
      } else if (res.result.skipped) {
        const msg = `测试未发送：${res.result.reason || "已跳过"}`;
        setNotice(msg);
        setNotifyFeedback({ text: msg, tone: "warn" });
      } else {
        const msg = `测试发送失败：${res.result.reason || "未知原因"}`;
        setError(msg);
        setNotifyFeedback({ text: msg, tone: "error" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "发送测试卡片失败";
      setError(msg);
      setNotifyFeedback({ text: msg, tone: "error" });
    } finally {
      setTestingNotify(false);
    }
  }

  async function onReconcileDirect() {
    if (reconcilingDirect) return;
    setReconcilingDirect(true);
    setError("");
    try {
      const res = await request<{
        checked: number;
        autoFinished: string[];
        awaitingCloseout: string[];
        prOpened: string[];
      }>("/api/opc/pipeline/reconcile-direct", { method: "POST", body: JSON.stringify({}) });
      setNotice(
        `交付巡检完成：核查 ${res.checked} 项 · 自动落 Finish ${res.autoFinished.length} · 待落盘 ${res.awaitingCloseout.length} · PR ${res.prOpened.length}`,
      );
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "巡检 Herdr 交付状态失败");
    } finally {
      setReconcilingDirect(false);
    }
  }

  const deliverySettings = board?.deliverySettings ?? DEFAULT_DELIVERY_SETTINGS;
  const repoPolicyMap = useMemo(
    () => new Map((board?.repoPolicies ?? []).map((pol) => [pol.repo, pol])),
    [board?.repoPolicies],
  );
  const allPolicyRepos = useMemo(() => {
    const names = new Set<string>([...(board?.projects ?? []), ...(board?.repoPolicies ?? []).map((p) => p.repo)]);
    const needle = policySearch.trim().toLowerCase();
    return [...names]
      .filter((name) => !needle || name.toLowerCase().includes(needle))
      .sort((a, b) => {
        const pa = repoPolicyMap.get(a);
        const pb = repoPolicyMap.get(b);
        const aCustomized = Boolean(pa && (pa.closeoutMode !== "inherit" || pa.protectedRepo || pa.autoPush || pa.defaultVerifyCommand));
        const bCustomized = Boolean(pb && (pb.closeoutMode !== "inherit" || pb.protectedRepo || pb.autoPush || pb.defaultVerifyCommand));
        if (aCustomized !== bCustomized) return aCustomized ? -1 : 1;
        return a.localeCompare(b);
      });
  }, [board?.projects, board?.repoPolicies, policySearch, repoPolicyMap]);

  // Prune selectedIds when tasks disappear after delete/archive/view-switch/filter/refresh
  const allLoadedTaskIds = useMemo(() => {
    const ids = new Set<string>();
    if (!board) return ids;
    for (const stage of PIPELINE_STAGES) {
      for (const card of activeStageCards[stage]) ids.add(card.id);
    }
    return ids;
  }, [board, activeStageCards]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (allLoadedTaskIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [allLoadedTaskIds]);

  const filteredStages = useMemo(() => {
    const nowMs = Date.now();
    const out: Record<PipelineStage, WorkbenchCardItem[]> = {
      todo: [],
      design: [],
      working: [],
      finish: [],
    };
    for (const stage of PIPELINE_STAGES) {
      const raw = activeStageCards[stage];
      const cf = colFilters[stage];
      const needle = cf.search.trim().toLowerCase();
      const filtered = raw.filter((card) => {
        if (globalPriorityFilter !== "all" && !matchesPriorityFilter(card.priority, globalPriorityFilter)) return false;
        if (cf.priority !== "all" && !matchesPriorityFilter(card.priority, cf.priority)) return false;
        if (globalTimeFilter !== "all" && !matchesTimeFilter(card.updatedAt, globalTimeFilter, nowMs)) return false;
        if (cf.time !== "all" && !matchesTimeFilter(card.updatedAt, cf.time, nowMs)) return false;
        if (needle) {
          const hay = `${card.title}\n${card.project}\n${card.description ?? ""}\n${card.id}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
      const effectiveSort = cf.sort !== "default" ? cf.sort : globalSort;
      out[stage] = sortCards(filtered, effectiveSort);
    }
    return out;
  }, [activeStageCards, colFilters, globalPriorityFilter, globalTimeFilter, globalSort]);

  const allVisibleIds = useMemo(() => {
    const ids: string[] = [];
    for (const stage of PIPELINE_STAGES) {
      for (const c of filteredStages[stage]) ids.push(c.id);
    }
    return ids;
  }, [filteredStages]);

  function updateColFilter(stage: PipelineStage, patch: Partial<ColumnFilterState>) {
    setColFilters((prev) => ({ ...prev, [stage]: { ...prev[stage], ...patch } }));
  }

  function toggleSelectTask(taskId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  function toggleSelectColumn(stage: PipelineStage) {
    const ids = filteredStages[stage].map((c) => c.id);
    if (ids.length === 0) return;
    setSelectedIds((prev) => {
      const allSelected = ids.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of ids) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  async function onArchiveTask(card: WorkbenchCardItem, opts?: { rethrow?: boolean }) {
    if (archivingId || deletingId || batchBusy) return;
    const startedFilterKey = filterKeyRef.current;
    setArchivingId(card.id);
    setError("");
    setNotice("");
    try {
      const res = await request<{ task: PlanningTask; archived: boolean; stage: "finish" }>(
        `/api/opc/pipeline/tasks/${encodeURIComponent(card.id)}/archive`,
        { method: "POST" },
      );
      if (filterKeyRef.current === startedFilterKey) {
        seqRef.current += 1;
        const parsedMeta = extractTaskPipelineMetadata(res.task.metadata, res.task.sourceRef);
        const archivedCard: WorkbenchCardItem = {
          ...card,
          ...res.task,
          status: "archived",
          stage: "finish",
          pipeline: {
            ...parsedMeta,
            resolvedRepoPath: card.pipeline.resolvedRepoPath ?? null,
          },
        };
        setBoard((prev) => {
          if (!prev) return prev;
          const wasInFinish = prev.stages.finish.some((item) => item.id === card.id);
          const alreadyArchived = (prev.archived ?? []).some((item) => item.id === card.id);
          const nextFinish = prev.stages.finish.filter((item) => item.id !== card.id);
          const nextArchived = [archivedCard, ...(prev.archived ?? []).filter((item) => item.id !== card.id)];
          return {
            ...prev,
            stages: { ...prev.stages, finish: nextFinish },
            archived: nextArchived,
            counts: {
              ...prev.counts,
              finish: Math.max(0, prev.counts.finish - (wasInFinish ? 1 : 0)),
              archived: (prev.counts.archived ?? (prev.archived?.length ?? 0)) + (alreadyArchived ? 0 : 1),
            },
          };
        });
      }
      setSelectedIds((prev) => {
        if (!prev.has(card.id)) return prev;
        const next = new Set(prev);
        next.delete(card.id);
        return next;
      });
      setNotice(`已归档任务：${card.title.slice(0, 40)}`);
      await latestLoadBoardRef.current({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "归档任务失败");
      if (opts?.rethrow) throw err;
    } finally {
      setArchivingId(null);
    }
  }

  async function onUnarchiveTask(card: WorkbenchCardItem, opts?: { rethrow?: boolean }) {
    if (archivingId || deletingId || batchBusy) return;
    const startedFilterKey = filterKeyRef.current;
    setArchivingId(card.id);
    setError("");
    setNotice("");
    try {
      const res = await request<{ task: PlanningTask; archived: boolean; stage: "finish" }>(
        `/api/opc/pipeline/tasks/${encodeURIComponent(card.id)}/unarchive`,
        { method: "POST" },
      );
      if (filterKeyRef.current === startedFilterKey) {
        seqRef.current += 1;
        const parsedMeta = extractTaskPipelineMetadata(res.task.metadata, res.task.sourceRef);
        const restoredCard: WorkbenchCardItem = {
          ...card,
          ...res.task,
          stage: "finish",
          pipeline: {
            ...parsedMeta,
            resolvedRepoPath: card.pipeline.resolvedRepoPath ?? null,
          },
        };
        setBoard((prev) => {
          if (!prev) return prev;
          const wasArchived = (prev.archived ?? []).some((item) => item.id === card.id);
          const alreadyInFinish = prev.stages.finish.some((item) => item.id === card.id);
          const nextArchived = (prev.archived ?? []).filter((item) => item.id !== card.id);
          const nextFinish = [restoredCard, ...prev.stages.finish.filter((item) => item.id !== card.id)];
          return {
            ...prev,
            stages: { ...prev.stages, finish: nextFinish },
            archived: nextArchived,
            counts: {
              ...prev.counts,
              finish: prev.counts.finish + (alreadyInFinish ? 0 : 1),
              archived: Math.max(0, (prev.counts.archived ?? (prev.archived?.length ?? 0)) - (wasArchived ? 1 : 0)),
            },
          };
        });
      }
      setSelectedIds((prev) => {
        if (!prev.has(card.id)) return prev;
        const next = new Set(prev);
        next.delete(card.id);
        return next;
      });
      setNotice(`已恢复到已完成：${card.title.slice(0, 40)}`);
      await latestLoadBoardRef.current({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "取消归档失败");
      if (opts?.rethrow) throw err;
    } finally {
      setArchivingId(null);
    }
  }

  async function onDeleteSingleTask(card: WorkbenchCardItem) {
    if (deletingId || batchBusy) return;
    if (!window.confirm(`确定删除任务「${card.title.slice(0, 60)}」？此操作不可恢复。`)) return;
    setDeletingId(card.id);
    setError("");
    setNotice("");
    try {
      await request(`/api/opc/pipeline/tasks/${encodeURIComponent(card.id)}`, { method: "DELETE" });
      setSelectedIds((prev) => {
        if (!prev.has(card.id)) return prev;
        const next = new Set(prev);
        next.delete(card.id);
        return next;
      });
      if (selectedTaskId === card.id) setSelectedTaskId(null);
      setNotice(`已删除任务：${card.title.slice(0, 40)}`);
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除任务失败");
    } finally {
      setDeletingId(null);
    }
  }

  async function onBatchDelete() {
    if (batchBusy || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    if (!window.confirm(`确定批量删除已选中的 ${ids.length} 个任务？此操作不可恢复。`)) return;
    setBatchBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await request<{ deletedIds: string[]; failedIds: Array<{ id: string; message: string }> }>(
        "/api/opc/pipeline/tasks/batch-delete",
        { method: "POST", body: JSON.stringify({ taskIds: ids }) },
      );
      setSelectedIds(new Set());
      if (selectedTaskId && res.deletedIds.includes(selectedTaskId)) setSelectedTaskId(null);
      setNotice(
        `批量删除完成：已删 ${res.deletedIds.length} 项${res.failedIds.length > 0 ? `，失败 ${res.failedIds.length} 项` : ""}`,
      );
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "批量删除失败");
    } finally {
      setBatchBusy(false);
    }
  }

  async function onBatchMoveStage(targetStage: PipelineStage) {
    if (batchBusy || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    setBatchBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await request<{ updatedIds: string[]; failedIds: Array<{ id: string; message: string }> }>(
        "/api/opc/pipeline/tasks/batch-stage",
        { method: "POST", body: JSON.stringify({ taskIds: ids, targetStage }) },
      );
      setSelectedIds(new Set());
      setNotice(
        `已批量移入 ${PIPELINE_STAGE_LABELS[targetStage]}：${res.updatedIds.length} 项${res.failedIds.length > 0 ? `，失败 ${res.failedIds.length} 项` : ""}`,
      );
      await loadBoard({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "批量流转状态失败");
    } finally {
      setBatchBusy(false);
    }
  }

  function renderCard(card: WorkbenchCardItem) {
    const p = card.pipeline;
    const design = p.design;
    const exec = p.execution;
    const direct = p.directDispatch;
    const isBlocked = exec?.subphase === "blocked" || direct?.status === "blocked" || card.status === "failed";
    const isArchived = isArchivedTaskStatus(card.status);
    const isSelected = selectedIds.has(card.id);
    const prioTier = priorityTierOf(card.priority);
    const updatedFmt = formatUpdatedDate(card.updatedAt);
    const timeLabel = isArchived && p.archivedAt
      ? { prefix: "归档", titlePrefix: "归档时间", fmt: formatUpdatedDate(p.archivedAt) }
      : { prefix: "更新", titlePrefix: "最后更新", fmt: updatedFmt };
    const unansweredCount = (design?.questions ?? []).filter((q) => !q.answer).length;
    const qaMax = Math.max(1, exec?.qa?.maxRounds ?? 10);
    const qaRound = exec?.qa?.round ?? 0;
    const qaPct = Math.min(100, Math.round((qaRound / qaMax) * 100));
    const configuredMode = exec?.resolvedMode ?? p.herdrFlow?.mode ?? (p.formation !== "auto" ? p.formation : null);
    const executorBadge =
      direct?.executorName ??
      (p.executorId ? executors.find((e) => e.id === p.executorId)?.name ?? p.executorId : null);

    return (
      <article
        key={card.id}
        className={`ewb-card is-prio-${prioTier}${isBlocked ? " is-blocked" : ""}${isSelected ? " is-selected" : ""}${isArchived ? " is-archived" : ""}`}
        data-task-id={card.id}
        data-priority-tier={prioTier}
        data-blocked={isBlocked ? "true" : undefined}
        data-archived={isArchived ? "true" : undefined}
        data-selected={isSelected ? "true" : undefined}
        onClick={() => setSelectedTaskId(card.id)}
        style={{ cursor: "pointer" }}
      >
        <div className="ewb-card-top">
          <input
            type="checkbox"
            className="ewb-card-check"
            aria-label={`选中任务 ${card.title}`}
            checked={isSelected}
            onClick={(e) => e.stopPropagation()}
            onChange={() => toggleSelectTask(card.id)}
          />
          <span className="ewb-card-title" title={card.title}>{card.title}</span>
          <button
            type="button"
            className="ewb-card-del"
            aria-label={`删除任务 ${card.title}`}
            title="删除此任务"
            disabled={deletingId === card.id || archivingId === card.id || batchBusy}
            onClick={(e) => {
              e.stopPropagation();
              void onDeleteSingleTask(card);
            }}
          >
            {deletingId === card.id ? "…" : "×"}
          </button>
        </div>

        <div className="ewb-card-meta">
          <span className={`ewb-prio-pill is-${prioTier}`}>P{card.priority}</span>
          <span className="ewb-card-project" title={card.project}>{card.project}</span>
          <span className="ewb-card-date" title={`${timeLabel.titlePrefix}：${timeLabel.fmt.full}`}>
            {timeLabel.prefix} {timeLabel.fmt.short}
          </span>
        </div>

        <div className="ewb-card-badges">
          <span className="ewb-badge is-origin">{TASK_ORIGIN_SOURCE_LABELS[p.originSource]}</span>
          {p.protectedRepo ? <span className="ewb-badge is-warn">受保护仓 · PR</span> : null}
          {executorBadge && <span className="ewb-badge is-node">{executorBadge}</span>}
          {configuredMode && configuredMode !== "auto" && (
            <span className="ewb-badge is-formation">{shortFormation(configuredMode)}</span>
          )}
          {card.stage === "todo" && p.focusGateStatus === "deferred" && (
            <span className="ewb-badge is-focus-deferred" title={p.focusGateReason ?? undefined}>
              Focus Gate 暂缓
            </span>
          )}
          {card.stage === "todo" && p.focusGateStatus === "allowed" && (
            <span className="ewb-badge is-ok">主攻矛头</span>
          )}

          {card.stage === "design" && (
            <>
              <span className="ewb-badge is-design">
                {DESIGN_STATUS_TEXT[design?.status ?? "researching"] ?? "方案设计中"}
              </span>
              {unansweredCount > 0 && (
                <span className="ewb-badge is-warn">待答 {unansweredCount} 题</span>
              )}
              {design?.plannotatorUrl && (
                <span className="ewb-badge is-node">Plannotator 已同步</span>
              )}
            </>
          )}

          {card.stage === "working" && direct && (
            <>
              {direct.status === "queued" ? (
                <span
                  className="ewb-badge is-queued"
                  title={direct.queueLimit != null ? `该机器并发上限 ${direct.queueLimit}，正在等待空位` : "正在等待机器空位"}
                >
                  {queueBadgeLabel(direct)}
                </span>
              ) : (
              <span
                className={`ewb-badge ${
                  direct.delivery?.state === "verify_failed" || direct.status === "failed"
                    ? "is-bad"
                    : direct.delivery?.state === "awaiting_closeout" || direct.status === "blocked"
                      ? "is-warn"
                      : direct.delivery?.state === "pr_open"
                        ? "is-node"
                        : direct.status === "done"
                          ? "is-ok"
                          : "is-qa"
                }`}
              >
                {direct.delivery?.state === "verify_failed"
                  ? "复验未通过"
                  : direct.delivery?.state === "awaiting_closeout"
                    ? "待落盘合并"
                    : direct.delivery?.state === "pr_open"
                      ? "PR 待合"
                      : direct.status === "blocked"
                        ? "需确认"
                        : direct.status === "failed"
                          ? "异常"
                          : direct.status === "done"
                            ? "已完成"
                            : direct.status === "stopped" ? "执行已停止" : direct.channel === "agent_home_bot" ? "Bot 执行中" : "已派发"}
              </span>
              )}
              {direct.delivery?.pendingRunId && <span className="ewb-badge is-warn">{direct.delivery.pendingRunId}</span>}
              {direct.channel === "herdr_coding_agent" && direct.status !== "queued" && <span className="ewb-badge" title={p.workspacePresence?.checkedAt}>
                {workspaceLabel(p.workspacePresence)}
              </span>}
              {p.workspacePresence?.tab === "open" && direct.herdrTerminal && <span className="ewb-badge">终端 {direct.herdrTerminal}</span>}
            </>
          )}

          {card.stage === "working" && !direct && (
            <>
              <span className={`ewb-badge ${isBlocked ? "is-bad" : exec?.subphase === "awaiting_pr" ? "is-warn" : "is-qa"}`}>
                {WORKING_SUBPHASE_LABELS[exec?.subphase ?? (card.status === "pr_open" ? "awaiting_pr" : card.status === "failed" ? "blocked" : "executing")]}
              </span>
              {(exec?.activeNodes ?? []).slice(0, 3).map((node) => (
                <span key={node} className="ewb-badge is-node">{node}</span>
              ))}
              {exec && (
                <span className="ewb-badge is-qa">
                  把关 {qaRound}/{qaMax} 轮
                </span>
              )}
              {(exec?.qa?.escalations?.length ?? 0) > 0 && (
                <span className="ewb-badge is-warn">已升档 ×{exec?.qa.escalations.length}</span>
              )}
            </>
          )}

          {card.stage === "finish" && isArchived && (
            <>
              <span className="ewb-badge is-archived">已归档</span>
              {(exec?.closeout?.commitSha ?? direct?.delivery?.commitSha) && (
                <span className="ewb-badge">{(exec?.closeout?.commitSha ?? direct?.delivery?.commitSha)!.slice(0, 7)}</span>
              )}
            </>
          )}

          {card.stage === "finish" && !isArchived && (
            <>
              <span className="ewb-badge is-ok">
                {direct?.delivery?.state === "merged"
                  ? "已自动合并"
                  : direct
                    ? "已完成"
                    : exec?.closeout?.policy === "open_pr" || card.prUrl
                      ? "PR 已交付"
                      : "已直合主分支"}
              </span>
              {exec?.closeout &&
                exec.closeout.cleanedWorktrees &&
                exec.closeout.cleanedBranches &&
                exec.closeout.cleanedTempDirs &&
                exec.closeout.cleanedTerminals && (
                  <span className="ewb-badge is-ok">已清场</span>
                )}
              {(exec?.closeout?.commitSha ?? direct?.delivery?.commitSha) && (
                <span className="ewb-badge">{(exec?.closeout?.commitSha ?? direct?.delivery?.commitSha)!.slice(0, 7)}</span>
              )}
            </>
          )}
        </div>

        {card.stage === "working" && exec && qaRound > 0 && (
          <div className="ewb-meter" title={`QA/Audit 自动把关第 ${qaRound} / ${qaMax} 轮`}>
            <span style={{ "--progress": `${qaPct}%` } as CSSProperties} />
          </div>
        )}

        {card.stage === "working" && direct?.status === "queued" && (
          <div className="ewb-card-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="ewb-btn-danger"
              aria-label={`停止并取消排队 ${card.title}`}
              disabled={stoppingId === card.id}
              onClick={() => void onCancelQueued(card.id)}
            >
              {stoppingId === card.id ? "取消中…" : "停止/取消排队"}
            </button>
          </div>
        )}

        {card.stage === "todo" && (
          <div className="ewb-card-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="ewb-btn-forest"
              disabled={advancingId === card.id}
              onClick={() => void onAdvanceTask(card.id, "working")}
            >
              {advancingId === card.id ? "发送中…" : "发到 Herdr"}
            </button>
            <button
              type="button"
              disabled={advancingId === card.id}
              onClick={() => void onAdvanceTask(card.id, "design")}
            >
              先做 Design
            </button>
          </div>
        )}

        {card.stage === "design" && (
          <div className="ewb-card-actions" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="ewb-btn-primary" onClick={() => setSelectedTaskId(card.id)}>
              {unansweredCount > 0 ? `回答 grill-me (${unansweredCount})` : "审阅设计稿并拍板"}
            </button>
          </div>
        )}

        {card.stage === "finish" && !isArchived && (
          <div className="ewb-card-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="ewb-btn-archive"
              aria-label={`归档任务 ${card.title}`}
              disabled={archivingId === card.id || deletingId === card.id || batchBusy}
              onClick={() => void onArchiveTask(card)}
            >
              {archivingId === card.id ? "归档中…" : "归档"}
            </button>
          </div>
        )}

        {card.stage === "finish" && isArchived && (
          <div className="ewb-card-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="ewb-btn-unarchive"
              aria-label={`恢复任务 ${card.title} 到已完成`}
              disabled={archivingId === card.id || deletingId === card.id || batchBusy}
              onClick={() => void onUnarchiveTask(card)}
            >
              {archivingId === card.id ? "恢复中…" : "恢复到已完成"}
            </button>
          </div>
        )}
      </article>
    );
  }

  return (
    <section className="zo-product ewb-page" data-testid="execution-workbench">
      {/* Pinned Top Dock: Topbar + Intake Dialog + Filters + Contextual Bulk Bar */}
      <div className="ewb-pinned-top">
      {/* Compact Top Control Strip */}
      <header className="ewb-topbar">
        <div className="ewb-topbar-main">
          {nav}
          <div>
            <p className="ewb-kicker">OPC · Execution Workbench v2</p>
            <h1>统一执行工作台</h1>
          </div>
        </div>
        <div className="ewb-pills">
          <button
            type="button"
            className={`ewb-switch${autopilotEnabled ? " is-on" : ""}`}
            role="switch"
            aria-checked={autopilotEnabled}
            aria-label={autopilotEnabled ? "关闭自动演化" : "开启自动演化"}
            disabled={togglingAutopilot}
            onClick={() => void onToggleAutopilot()}
            title={autopilotEnabled ? "自动演化已开启（点击暂停）" : "自动演化已暂停（点击开启）"}
          >
            <span className="ewb-switch-knob" />
          </button>
          <button type="button" className="ewb-pill-btn ewb-btn-forest" disabled={ticking} onClick={() => void onRunAutopilotTick()}>
            {ticking ? "巡检中…" : "⚡ 跑一轮"}
          </button>
          <button
            type="button"
            className={`ewb-pill-btn ewb-intervention-btn${interventionsTotal > 0 ? " is-has-open" : ""}`}
            aria-pressed={interventionsOpen}
            onClick={() => {
              setInterventionsOpen((v) => {
                const next = !v;
                if (next) void loadInterventions({ surfaceError: true });
                return next;
              });
              setFleetOpen(false);
              setPolicyOpen(false);
              setNotifyOpen(false);
              setFeederOpen(false);
            }}
          >
            待人工干预
            <span className="ewb-intervention-count">{interventionsTotal}</span>
          </button>
          <button
            type="button"
            className="ewb-pill-btn"
            aria-pressed={fleetOpen}
            onClick={() => {
              setFleetOpen((v) => {
                const next = !v;
                if (next) void loadConcurrency();
                return next;
              });
              setInterventionsOpen(false);
              setPolicyOpen(false);
              setNotifyOpen(false);
              setFeederOpen(false);
            }}
          >
            机器池 {onlineNodes.length}/{fleetNodes.length || 1} 在线
          </button>
          <span
            className={`ewb-badge ewb-conc-summary${concurrencyQueued > 0 ? " is-warn" : " is-qa"}`}
            title="按机器并发：当前运行中的直接派发 / 各机器上限之和"
          >
            运行中 {concurrencyActive} / 上限 {concurrencyCap}
            {concurrencyQueued > 0 ? ` · 排队中 ${concurrencyQueued}` : ""}
          </span>
          <span className="ewb-badge is-ok">
            {executors.length > 0
              ? `本机 Agent ${executors.filter((e) => e.kind === "coding_agent").length} · Bot ${executors.filter((e) => e.kind === "bot").length}`
              : agentPool ? `Agent ${agentPool.eligibleAgents}/${agentPool.totalAgents} 可用` : "就绪"}
          </span>
          <button type="button" className="ewb-pill-btn" disabled={syncingGtm} onClick={() => void onSyncGtm()}>
            {syncingGtm ? "同步中…" : "GTM 雷达同步"}
          </button>
          <button
            type="button"
            className="ewb-pill-btn"
            aria-pressed={policyOpen}
            onClick={() => { setPolicyOpen((v) => !v); setInterventionsOpen(false); setFleetOpen(false); setNotifyOpen(false); setFeederOpen(false); }}
          >
            交付与合并策略 · {shortCloseoutSummary(deliverySettings)}
          </button>
          <button
            type="button"
            className="ewb-pill-btn"
            aria-pressed={notifyOpen}
            aria-label={notifyLive ? "手机通知，已启用且已配置 Webhook" : "手机通知，未配置或已关闭"}
            onClick={() => {
              setNotifyOpen((v) => {
                const next = !v;
                if (next) void loadNotifyStatus();
                return next;
              });
              setInterventionsOpen(false);
              setFleetOpen(false);
              setPolicyOpen(false);
              setFeederOpen(false);
            }}
          >
            <span className={`ewb-status-dot${notifyLive ? " is-on" : ""}`} aria-hidden="true" />
            手机通知
          </button>
          <button
            type="button"
            className="ewb-pill-btn"
            aria-pressed={feederOpen}
            aria-label={feederConfig?.enabled ? "定时负载补队列，已开启" : "定时负载补队列，已关闭"}
            onClick={() => {
              setFeederOpen((v) => {
                const next = !v;
                if (next) void loadFeeder();
                return next;
              });
              setInterventionsOpen(false);
              setFleetOpen(false);
              setPolicyOpen(false);
              setNotifyOpen(false);
            }}
          >
            <span className={`ewb-status-dot${feederConfig?.enabled ? " is-on" : ""}`} aria-hidden="true" />
            定时补队列{feederConfig?.enabled ? (feederConfig.scheduleMode === "all_day" ? " · 全天" : " · 夜间") : ""}
          </button>
        </div>
      </header>

      {error ? <p className="ewb-banner is-error" role="alert">{error}</p> : null}
      {notice ? <p className="ewb-banner is-ok" role="status">{notice}</p> : null}

      {/* Unified Intervention Center Popover */}
      {interventionsOpen && (
        <section className="ewb-popover ewb-popover-tall ewb-interventions-panel" aria-label="待人工干预中心">
          <div className="ewb-intake-head">
            <div>
              <h3>待人工干预（{interventionsTotal}）</h3>
              <p className="ewb-policy-sub">
                统一收口 Release Judge 升级、UI 视觉拦截、Herdr 阻塞确认与方案问答。
              </p>
            </div>
            <div className="ewb-pills">
              <button
                type="button"
                disabled={syncingInterventions}
                onClick={() => void onSyncInterventionInbox()}
              >
                {syncingInterventions ? "同步中…" : "同步 Plannotator 回复"}
              </button>
              <button
                type="button"
                disabled={loadingInterventions}
                onClick={() => void loadInterventions({ surfaceError: true })}
              >
                {loadingInterventions ? "刷新中…" : "刷新"}
              </button>
              <button type="button" onClick={() => setInterventionsOpen(false)}>收起</button>
            </div>
          </div>
          {interventionError ? <p className="ewb-banner is-error" role="alert">{interventionError}</p> : null}
          {interventions.length === 0 ? (
            <p className="ewb-empty">当前没有待人工干预事项，所有流水线运行通畅。</p>
          ) : (
            <div className="ewb-intervention-list">
              {interventions.map((item) => {
                const effectiveOptions =
                  item.options.length > 0 ? item.options : DEFAULT_INTERVENTION_OPTIONS[item.sourceKind];
                const hasWaive =
                  item.sourceKind === "ui_verify_blocked" ||
                  effectiveOptions.some((o) => o.action === "waive_ui_verify");
                const hasAnswer =
                  item.sourceKind === "pipeline_design" ||
                  effectiveOptions.some((o) => o.action === "answer_design");
                const hasReturnFix = effectiveOptions.some((o) => o.action === "return_to_fix");
                const needsInlineInput = hasWaive || hasAnswer || hasReturnFix;
                const isResolving = resolvingInterventionId === item.id;
                return (
                  <article key={item.id} className={`ewb-intervention-card is-${item.severity}`}>
                    <div className="ewb-intervention-head">
                      <span className={`ewb-badge ${item.severity === "p0" ? "is-bad" : "is-warn"}`}>
                        {item.severity.toUpperCase()}
                      </span>
                      <span className="ewb-badge is-qa">
                        {INTERVENTION_SOURCE_LABELS[item.sourceKind] ?? item.sourceKind}
                      </span>
                      {item.project ? <span className="ewb-badge is-origin">{item.project}</span> : null}
                      {item.runId ? <span className="ewb-badge is-node">run {item.runId}</span> : null}
                      {item.terminalAddress ? <span className="ewb-badge">终端 {item.terminalAddress}</span> : null}
                    </div>
                    <h4 className="ewb-intervention-title">
                      {item.title}
                      {item.taskTitle && item.taskTitle !== item.title ? ` · ${item.taskTitle}` : ""}
                    </h4>
                    {item.summary ? <p className="ewb-intervention-summary">{item.summary}</p> : null}
                    {item.reasons.length > 0 && (
                      <div className="ewb-intervention-reasons">
                        {item.reasons.map((reason, rIdx) => (
                          <span key={`${item.id}-reason-${rIdx}`} className="ewb-badge is-warn">
                            {reason}
                          </span>
                        ))}
                      </div>
                    )}
                    {needsInlineInput && (
                      <input
                        type="text"
                        className="ewb-intervention-inline-input"
                        aria-label={
                          hasWaive
                            ? `豁免 UI 终验原因：${item.title}`
                            : hasAnswer
                              ? `方案回答：${item.title}`
                              : `返修指示：${item.title}`
                        }
                        placeholder={
                          hasWaive
                            ? "填写豁免 UI 终验原因（必填）…"
                            : hasAnswer
                              ? item.options.length > 0
                                ? "输入方案回答或拍板意见（留空按按钮选项提交）…"
                                : "输入方案回答或拍板意见（必填）…"
                              : "可选：填写返修指示…"
                        }
                        value={interventionReasons[item.id] ?? ""}
                        disabled={isResolving}
                        onChange={(e) =>
                          setInterventionReasons((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                      />
                    )}
                    <div className="ewb-intervention-actions">
                      {item.taskId ? (
                        <button
                          type="button"
                          onClick={() => {
                            openTaskById(item.taskId!);
                            setInterventionsOpen(false);
                          }}
                        >
                          打开任务抽屉
                        </button>
                      ) : item.deepLinkHash ? (
                        <button
                          type="button"
                          onClick={() => {
                            location.hash = item.deepLinkHash;
                            setInterventionsOpen(false);
                          }}
                        >
                          前往处理 ↗
                        </button>
                      ) : null}
                      {effectiveOptions.map((opt, idx) => (
                        <button
                          key={`${item.id}-${opt.action}-${idx}`}
                          type="button"
                          className={interventionActionBtnClass(item, opt.action, idx)}
                          title={opt.detail ?? undefined}
                          disabled={resolvingInterventionId !== null}
                          onClick={() => void onResolveIntervention(item, opt)}
                        >
                          {isResolving ? "处理中…" : opt.label}
                        </button>
                      ))}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Expandable Fleet Nodes Popover */}
      {fleetOpen && (
        <section className="ewb-popover ewb-popover-tall" aria-label="多机算力池与 hflow v3 节点">
          <div className="ewb-intake-head">
            <h3>多机执行节点（零守护进程 SSH + tmux / 本机 Herdr）</h3>
            <div className="ewb-pills">
              <button type="button" disabled={probingFleet} onClick={() => void onProbeFleet()}>
                {probingFleet ? "探测中…" : "刷新探测"}
              </button>
              <button type="button" className="ewb-btn-primary" disabled={syncingHflow} onClick={() => void onSyncHflowNodes()}>
                {syncingHflow ? "同步中…" : "同步 hflow v3 到全节点"}
              </button>
              {onOpenPage && (
                <button type="button" onClick={() => onOpenPage("operations-department")}>
                  机器与服务控制台 ↗
                </button>
              )}
            </div>
          </div>
          <div className="ewb-grid-3">
            {fleetNodes.length === 0 ? (
              <p className="ewb-empty">暂无节点数据，点击「刷新探测」扫描本机与 ~/.ssh/config。</p>
            ) : (
              fleetNodes.map((node) => (
                <div key={node.id} className="ewb-card">
                  <div className="ewb-card-top">
                    <strong>{node.hostAlias}</strong>
                    <span className={`ewb-badge ${node.online ? "is-ok" : "is-bad"}`}>
                      {node.online ? (node.isLocal ? "本机 Herdr" : "SSH 在线") : "离线"}
                    </span>
                  </div>
                  <div className="ewb-card-meta">
                    <span>{node.os || "linux"}</span>
                    {node.ncpu ? <span>· {node.ncpu} 核</span> : null}
                    {node.load1 !== null ? <span>· 负载 {node.load1}</span> : null}
                    {node.gpus.length > 0 ? <span>· {node.gpus.length}×GPU</span> : null}
                  </div>
                  {node.availableClis.length > 0 && (
                    <div className="ewb-card-badges">
                      {node.availableClis.map((cli) => (
                        <span key={cli} className="ewb-badge is-node">{cli}</span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <section className="ewb-conc-panel" aria-label="按机器并发上限配置">
            <div className="ewb-intake-head">
              <div>
                <h3>按机器并发上限配置</h3>
                <p className="ewb-policy-sub">每台机器同时运行的任务不超过各自上限，超出部分进入排队，避免把机器打满。</p>
              </div>
              <button type="button" className="ewb-btn-primary" disabled={savingConcurrency} onClick={() => void onSaveConcurrency()}>
                {savingConcurrency ? "保存中…" : "保存并发配置"}
              </button>
            </div>
            <div className="ewb-conc-default">
              <label>
                默认并发上限
                <input
                  type="number"
                  inputMode="numeric"
                  min={MIN_MACHINE_CONCURRENCY_LIMIT}
                  max={MAX_MACHINE_CONCURRENCY_LIMIT}
                  step={1}
                  aria-label="默认并发上限"
                  aria-describedby="ewb-conc-default-hint"
                  value={defaultLimitInput}
                  disabled={savingConcurrency}
                  onChange={(e) => {
                    concurrencyDirtyRef.current = true;
                    setDefaultLimitInput(e.target.value);
                  }}
                />
              </label>
              <p id="ewb-conc-default-hint" className="ewb-policy-sub">未单独设置的机器沿用此值（{MIN_MACHINE_CONCURRENCY_LIMIT}–{MAX_MACHINE_CONCURRENCY_LIMIT}，默认 {DEFAULT_MACHINE_CONCURRENCY_LIMIT}）</p>
            </div>
            <div className="ewb-grid-3">
              {concurrencyMachines.map((alias) => {
                const presence = presenceLabel(machinePresence(alias, fleetNodes));
                const slot = concurrencySnap?.machines.find((item) => item.machine === alias);
                const draft = machineLimitInputs[alias] ?? "";
                const effective = slot?.limit ?? (concurrencySnap?.settings.perMachineLimits[alias] ?? concurrencySnap?.settings.defaultMaxConcurrent ?? DEFAULT_MACHINE_CONCURRENCY_LIMIT);
                return (
                  <div key={alias} className="ewb-machine-limit-card">
                    <div className="ewb-card-top">
                      <strong>{alias}</strong>
                      <span className={`ewb-badge ${presence.cls}`}>{presence.text}</span>
                    </div>
                    <p className="ewb-policy-sub">
                      运行中 {slot?.activeCount ?? 0} / 排队中 {slot?.queuedCount ?? 0} / 可用槽位 {slot ? slot.availableSlots : "—"}
                    </p>
                    <label>
                      专属并发上限
                      <span className="ewb-limit-row">
                        <input
                          type="number"
                          inputMode="numeric"
                          min={MIN_MACHINE_CONCURRENCY_LIMIT}
                          max={MAX_MACHINE_CONCURRENCY_LIMIT}
                          step={1}
                          aria-label={`${alias} 并发上限`}
                          placeholder="继承默认"
                          value={draft}
                          disabled={savingConcurrency}
                          onChange={(e) => {
                            concurrencyDirtyRef.current = true;
                            setMachineLimitInputs((prev) => ({ ...prev, [alias]: e.target.value }));
                          }}
                        />
                        <button
                          type="button"
                          className="ewb-inline-reset-btn"
                          disabled={savingConcurrency || !draft.trim()}
                          onClick={() => {
                            concurrencyDirtyRef.current = true;
                            setMachineLimitInputs((prev) => ({ ...prev, [alias]: "" }));
                          }}
                        >
                          重置默认
                        </button>
                      </span>
                    </label>
                    <p className="ewb-policy-sub">
                      {draft.trim() ? "保存后覆盖默认" : "留空表示继承默认"}
                      {" · "}当前生效 {effective}
                      {slot?.isCustomLimit ? " · 已自定义" : ""}
                    </p>
                  </div>
                );
              })}
            </div>
            <div className="ewb-conc-add">
              <label>
                新增机器别名
                <input
                  aria-label="新增机器别名"
                  value={newMachineAlias}
                  placeholder="ubuntu1 / H20 / win4090"
                  disabled={savingConcurrency}
                  onChange={(e) => setNewMachineAlias(e.target.value)}
                />
              </label>
              <label>
                并发上限
                <input
                  type="number"
                  inputMode="numeric"
                  min={MIN_MACHINE_CONCURRENCY_LIMIT}
                  max={MAX_MACHINE_CONCURRENCY_LIMIT}
                  step={1}
                  aria-label="新机器并发上限"
                  placeholder={`${MIN_MACHINE_CONCURRENCY_LIMIT}–${MAX_MACHINE_CONCURRENCY_LIMIT}`}
                  value={newMachineLimit}
                  disabled={savingConcurrency}
                  onChange={(e) => setNewMachineLimit(e.target.value)}
                />
              </label>
              <button type="button" disabled={savingConcurrency} onClick={onAddConcurrencyMachine}>
                添加机器
              </button>
            </div>
          </section>
        </section>
      )}

      {feederOpen && (
        <section className="ewb-popover ewb-feeder-panel" aria-label="定时负载补队列">
          <div className="ewb-intake-head">
            <div>
              <h3>定时负载补队列</h3>
              <p className="ewb-policy-sub">
                按间隔扫描 Todo，在时段内且机器 CPU / 内存余量与队列槽位允许时，自动把合格任务送入执行队列。
              </p>
            </div>
            <button
              type="button"
              className={`ewb-switch${feederConfig?.enabled ? " is-on" : ""}`}
              role="switch"
              aria-checked={Boolean(feederConfig?.enabled)}
              aria-label={feederConfig?.enabled ? "关闭定时补队列" : "开启定时补队列"}
              disabled={feederBusy !== null || !feederConfig}
              onClick={() => void onPatchFeeder(
                { enabled: !feederConfig?.enabled },
                feederConfig?.enabled ? "已关闭定时补队列" : "已开启定时补队列",
              )}
            >
              <span className="ewb-switch-knob" />
            </button>
          </div>
          {!feederConfig ? (
            <p className="ewb-empty">正在读取定时补队列状态…</p>
          ) : (
            <>
              <div className="ewb-feeder-modes" role="group" aria-label="时段模式">
                {([
                  ["night_window", `夜间 ${feederConfig.windowStart}–${feederConfig.windowEnd}`],
                  ["all_day", "全天"],
                ] as [FeederScheduleMode, string][]).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className={feederConfig.scheduleMode === mode ? "ewb-btn-primary" : ""}
                    aria-pressed={feederConfig.scheduleMode === mode}
                    disabled={feederBusy !== null || feederConfig.scheduleMode === mode}
                    onClick={() => void onPatchFeeder({ scheduleMode: mode }, `时段模式已切换为「${label}」`)}
                  >
                    {label}
                  </button>
                ))}
                <span className={`ewb-badge ${feederStatus?.inScheduleWindow ? "is-ok" : "is-warn"}`}>
                  {feederStatus?.inScheduleWindow ? "当前在补队列时段内" : "当前不在时段内"}
                </span>
              </div>
              <div className="ewb-feeder-metrics">
                <div>
                  <span>本机 CPU 负载比</span>
                  <strong>
                    {feederLocal?.cpuLoadRatio != null ? `${(feederLocal.cpuLoadRatio * 100).toFixed(0)}%` : "—"}
                    <em> / 上限 {(feederConfig.maxCpuLoadRatio * 100).toFixed(0)}%</em>
                  </strong>
                </div>
                <div>
                  <span>可用内存余量</span>
                  <strong>
                    {feederLocal?.memHeadroomMb != null ? `${(feederLocal.memHeadroomMb / 1024).toFixed(1)} GB` : "—"}
                    <em> / 下限 {(feederConfig.minMemoryHeadroomMb / 1024).toFixed(1)} GB</em>
                  </strong>
                </div>
                <div>
                  <span>可插入槽位</span>
                  <strong>{feederSlots}<em> / 每轮最多 {feederConfig.maxEnqueuePerTick}</em></strong>
                </div>
                <div>
                  <span>扫描间隔</span>
                  <strong>{feederConfig.intervalSec}s</strong>
                </div>
              </div>
              {feederStatus && feederStatus.machines.some((m) => m.blockReasons.length > 0) ? (
                <p className="ewb-policy-sub">
                  {feederStatus.machines
                    .filter((m) => m.blockReasons.length > 0)
                    .map((m) => `${m.machine}：${m.blockReasons.join("、")}`)
                    .join("；")}
                </p>
              ) : null}
              <div className="ewb-pills">
                <button type="button" disabled={feederBusy !== null} onClick={() => void onFeederTick(true)}>
                  {feederBusy === "dry" ? "扫描中…" : "扫描预览(Dry-run)"}
                </button>
                <button
                  type="button"
                  className="ewb-btn-primary"
                  disabled={feederBusy !== null || !feederConfig.enabled}
                  title={feederConfig.enabled ? "按当前负载立即补一轮队列" : "请先开启定时补队列"}
                  onClick={() => void onFeederTick(false)}
                >
                  {feederBusy === "tick" ? "补队列中…" : "立即补队列"}
                </button>
              </div>
              {(() => {
                const shown = feederResult ?? feederLastTick;
                if (!shown) return <p className="ewb-policy-sub">尚无扫描记录。</p>;
                const items = shown.dryRun ? shown.proposed.map((p) => ({ id: p.taskId, title: p.title, machine: p.targetMachine }))
                  : shown.enqueued.map((e) => ({ id: e.taskId, title: e.title, machine: e.machine }));
                return (
                  <div className="ewb-feeder-last" aria-live="polite">
                    <p className="ewb-policy-sub">
                      {shown.dryRun ? "预览" : shown.trigger === "scheduled" ? "最近定时扫描" : "最近手动补队列"}
                      {" · "}{new Date(shown.finishedAt).toLocaleString()}
                      {" · "}待办 {shown.scannedCount} / 候选 {shown.eligibleCount} / {shown.dryRun ? "可补入" : "已补入"} {items.length}
                      {" · "}跳过 {shown.skipped.length}
                    </p>
                    {items.length > 0 ? (
                      <ul>
                        {items.map((item) => <li key={item.id}>{item.title} → {item.machine}</li>)}
                      </ul>
                    ) : null}
                    {shown.skipped.length > 0 ? (
                      <p className="ewb-policy-sub">
                        跳过原因：{Object.entries(shown.skipped.reduce<Record<string, number>>((acc, item) => {
                          acc[item.reason] = (acc[item.reason] ?? 0) + 1;
                          return acc;
                        }, {})).map(([reason, count]) => `${reason}×${count}`).join("、")}
                      </p>
                    ) : null}
                  </div>
                );
              })()}
            </>
          )}
        </section>
      )}

      {/* Expandable Delivery, Quality-Gate & Auto-Merge Policy Center */}
      {policyOpen && (
        <section className="ewb-popover ewb-policy-center" aria-label="交付与自动合并策略配置">
          <div className="ewb-intake-head">
            <div>
              <h3>交付与自动合并策略中心</h3>
              <p className="ewb-policy-sub">
                派发到 Herdr 时自动注入授权与质量门禁，并在后台每 25 秒巡检回流，保障正确的前提下自动合并并落入 Finish。
              </p>
            </div>
            <div className="ewb-pills">
              <button type="button" disabled={reconcilingDirect} onClick={() => void onReconcileDirect()}>
                {reconcilingDirect ? "巡检中…" : "立即巡检已合入任务"}
              </button>
              <button type="button" onClick={() => setPolicyOpen(false)}>收起</button>
            </div>
          </div>

          <div className="ewb-policy-global">
            <div className="ewb-grid-3">
              <label>
                全局默认执行者（未单独指定时生效）
                <select
                  aria-label="全局默认执行者"
                  value={deliverySettings.defaultExecutorId ?? ""}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ defaultExecutorId: e.target.value || null })}
                >
                  <option value="">
                    自动选择（按扫描优先级{executors[0] ? `：${formatExecutorOptionText(executors[0])}` : ""}）
                  </option>
                  {executors.filter((e) => e.kind === "coding_agent").length > 0 && (
                    <optgroup label="本机 Coding Agent">
                      {executors.filter((e) => e.kind === "coding_agent").map((e) => (
                        <option key={e.id} value={e.id}>{formatExecutorOptionText(e)}</option>
                      ))}
                    </optgroup>
                  )}
                  {executors.filter((e) => e.kind === "bot").length > 0 && (
                    <optgroup label="常驻 Bot（Agent Home）">
                      {executors.filter((e) => e.kind === "bot").map((e) => (
                        <option key={e.id} value={e.id}>{formatExecutorOptionText(e)}</option>
                      ))}
                    </optgroup>
                  )}
                  {deliverySettings.defaultExecutorId &&
                    !executors.some((e) => e.id === deliverySettings.defaultExecutorId) && (
                      <option value={deliverySettings.defaultExecutorId}>
                        {deliverySettings.defaultExecutorId}（当前离线/未检测到）
                      </option>
                    )}
                </select>
              </label>

              <label>
                全局默认合并策略（未单独配置的仓库生效）
                <select
                  aria-label="全局默认合并策略"
                  value={deliverySettings.defaultCloseoutMode}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ defaultCloseoutMode: e.target.value as DeliveryCloseoutMode })}
                >
                  {DELIVERY_CLOSEOUT_MODES.map((m) => (
                    <option key={m} value={m}>{DELIVERY_CLOSEOUT_LABELS[m]}</option>
                  ))}
                </select>
              </label>

              <label>
                正确性质量门禁（合并前提）
                <select
                  aria-label="正确性质量门禁"
                  value={deliverySettings.qualityGate}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ qualityGate: e.target.value as DeliveryQualityGate })}
                >
                  {DELIVERY_QUALITY_GATES.map((g) => (
                    <option key={g} value={g}>{DELIVERY_QUALITY_GATE_LABELS[g]}</option>
                  ))}
                </select>
              </label>
            </div>

            {(() => {
              const slotAgents = executors.filter(
                (e) => e.kind === "coding_agent" && hasExecutorSlotMeta(e),
              );
              if (slotAgents.length === 0) return null;
              return (
                <div className="ewb-executor-slot-strip" aria-label="本机 Coding Agent 模型槽位">
                  {slotAgents.map((e) => (
                    <span key={e.id} className="ewb-executor-slot-item">
                      <span>{e.name}</span>
                      {renderExecutorSlotBadges(e)}
                    </span>
                  ))}
                </div>
              );
            })()}

            <div className="ewb-policy-toggles">
              <label>
                <input
                  type="checkbox"
                  checked={deliverySettings.fallbackAuditOnError}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ fallbackAuditOnError: e.target.checked })}
                />
                <span>审计模型遇 502 / 限流自动切换健康异构模型补审</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={deliverySettings.autoSyncFinish}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ autoSyncFinish: e.target.checked })}
                />
                <span>检测到已提交合并后自动同步 Commit 并落入 Finish</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={deliverySettings.autoFallbackApply}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ autoFallbackApply: e.target.checked })}
                />
                <span>Agent 停在 hflow plan_ready 时，OPC OS 复跑验收全绿自动兜底 --apply</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={deliverySettings.autoCleanupHerdrTab}
                  disabled={savingDeliverySettings}
                  onChange={(e) => void onUpdateDeliverySettings({ autoCleanupHerdrTab: e.target.checked })}
                />
                <span>任务完成后自动关闭之前开启的 Herdr Tab（防止窗口堆积）</span>
              </label>
            </div>
          </div>

          <div className="ewb-policy-repos-head">
            <strong>按仓库单独覆写（共 {allPolicyRepos.length} 个仓库）</strong>
            <div className="ewb-pills">
              <input
                aria-label="筛选仓库"
                value={policySearch}
                placeholder="筛选仓库名…"
                onChange={(e) => setPolicySearch(e.target.value)}
                style={{ width: 170 }}
              />
              <input
                list="ewb-policy-repos"
                value={newPolicyRepo}
                placeholder="新增仓库如 owner/repo"
                onChange={(e) => setNewPolicyRepo(e.target.value)}
                style={{ width: 190 }}
              />
              <datalist id="ewb-policy-repos">
                {projects.map((p) => <option key={p} value={p} />)}
              </datalist>
              <button
                type="button"
                className="ewb-btn-primary"
                disabled={!newPolicyRepo.trim() || Boolean(savingPolicyRepo)}
                onClick={() => void onToggleRepoPolicy(newPolicyRepo, { closeoutMode: "open_pr", protectedRepo: true })}
              >
                添加为保护仓
              </button>
            </div>
          </div>

          <div className="ewb-repo-policy-list">
            {allPolicyRepos.length === 0 ? (
              <p className="ewb-empty">暂无已识别项目，所有仓库默认遵循上方全局策略。</p>
            ) : (
              allPolicyRepos.slice(0, 30).map((repoName) => {
                const pol = repoPolicyMap.get(repoName);
                const badge = effectiveRepoBadge(pol, deliverySettings);
                const currentOverride: RepoCloseoutOverride = pol?.closeoutMode ?? "inherit";
                const verifyVal = verifyDrafts[repoName] ?? pol?.defaultVerifyCommand ?? "";
                const busyThis = savingPolicyRepo === repoName;
                return (
                  <div key={repoName} className="ewb-repo-policy-row">
                    <div className="ewb-repo-policy-name">
                      <strong>{repoName}</strong>
                      <span className={`ewb-badge ${badge.cls}`}>{badge.label}</span>
                    </div>
                    <select
                      aria-label={`${repoName} 合并策略`}
                      value={currentOverride}
                      disabled={busyThis}
                      onChange={(e) =>
                        void onToggleRepoPolicy(repoName, { closeoutMode: e.target.value as RepoCloseoutOverride })
                      }
                    >
                      {REPO_CLOSEOUT_OVERRIDES.map((ov) => (
                        <option key={ov} value={ov}>{REPO_CLOSEOUT_OVERRIDE_LABELS[ov]}</option>
                      ))}
                    </select>
                    <input
                      aria-label={`${repoName} 默认验收命令`}
                      value={verifyVal}
                      disabled={busyThis}
                      placeholder="默认验收命令，如 npm test"
                      onChange={(e) => setVerifyDrafts((prev) => ({ ...prev, [repoName]: e.target.value }))}
                      onBlur={() => {
                        const trimmed = verifyVal.trim();
                        if (trimmed !== (pol?.defaultVerifyCommand ?? "")) {
                          void onToggleRepoPolicy(repoName, { defaultVerifyCommand: trimmed || null });
                        }
                      }}
                    />
                  </div>
                );
              })
            )}
          </div>
        </section>
      )}

      {notifyOpen && (
        <section className="ewb-popover ewb-popover-tall ewb-notify-panel" aria-label="手机通知配置">
          <div className="ewb-intake-head">
            <div>
              <h3>手机通知 · 飞书互动卡片</h3>
              <p className="ewb-policy-sub">任务合并、失败或需要你确认时，推一张卡片到飞书，点开直达手机看板。</p>
            </div>
            <button type="button" onClick={() => setNotifyOpen(false)}>收起</button>
          </div>
          {!notifyStatus && !notifyLoadError ? <p className="ewb-policy-sub" role="status">正在读取通知配置…</p> : null}
          {notifyLoadError ? <p className="ewb-banner is-error" role="alert">{notifyLoadError}</p> : null}
          <div className="ewb-policy-toggles">
            <label>
              <input
                type="checkbox"
                checked={notifyDraft.enabled}
                disabled={savingNotify}
                onChange={(e) => patchNotifyDraft({ enabled: e.target.checked })}
              />
              <span>启用任务完成飞书推送</span>
            </label>
          </div>
          <p className="ewb-policy-sub">
            当前 Webhook：
            <code>{notifyStatus?.config.feishuWebhookMasked || (notifyStatus?.config.feishuWebhookConfigured ? "已配置" : "未配置")}</code>
          </p>
          <label className="ewb-notify-field">
            新 Webhook URL（留空保存不覆盖原值）
            <span className="ewb-secret-row">
              <input
                type={webhookVisible ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                aria-label="飞书 Webhook URL"
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
                value={notifyWebhookInput}
                disabled={savingNotify}
                onChange={(e) => setNotifyWebhookInput(e.target.value)}
              />
              <button
                type="button"
                aria-pressed={webhookVisible}
                aria-label={webhookVisible ? "隐藏 Webhook" : "显示 Webhook"}
                onClick={() => setWebhookVisible((v) => !v)}
              >
                {webhookVisible ? "隐藏" : "显示"}
              </button>
            </span>
          </label>
          <label className="ewb-notify-field">
            手机访问地址
            <input
              type="url"
              inputMode="url"
              aria-label="手机访问地址"
              placeholder="https://macbook-pro-2.taile7bb25.ts.net:52443"
              value={notifyDraft.mobileBaseUrl}
              disabled={savingNotify}
              onChange={(e) => patchNotifyDraft({ mobileBaseUrl: e.target.value })}
            />
          </label>
          <p className="ewb-policy-sub">用于飞书卡片一键跳转手机看板。</p>
          <fieldset className="ewb-notify-events">
            <legend>触发事件</legend>
            <label>
              <input type="checkbox" checked={notifyDraft.notifyOnCompleted} disabled={savingNotify} onChange={(e) => patchNotifyDraft({ notifyOnCompleted: e.target.checked })} />
              <span>合并/完成</span>
            </label>
            <label>
              <input type="checkbox" checked={notifyDraft.notifyOnFailed} disabled={savingNotify} onChange={(e) => patchNotifyDraft({ notifyOnFailed: e.target.checked })} />
              <span>执行失败</span>
            </label>
            <label>
              <input type="checkbox" checked={notifyDraft.notifyOnPrOpen} disabled={savingNotify} onChange={(e) => patchNotifyDraft({ notifyOnPrOpen: e.target.checked })} />
              <span>创建 PR</span>
            </label>
            <label>
              <input type="checkbox" checked={notifyDraft.notifyOnAwaitingCloseout} disabled={savingNotify} onChange={(e) => patchNotifyDraft({ notifyOnAwaitingCloseout: e.target.checked })} />
              <span>待确认收尾</span>
            </label>
            <label>
              <input type="checkbox" checked={notifyDraft.notifyOnDecisionEscalated} disabled={savingNotify} onChange={(e) => patchNotifyDraft({ notifyOnDecisionEscalated: e.target.checked })} />
              <span>需审批升级</span>
            </label>
          </fieldset>
          <div className="ewb-conc-add">
            <label>
              测试备注（可选）
              <input
                aria-label="测试卡片备注"
                value={notifyTestNote}
                placeholder="例如：工作台连通性测试"
                disabled={testingNotify}
                onChange={(e) => setNotifyTestNote(e.target.value)}
              />
            </label>
            <button type="button" className="ewb-btn-primary" disabled={savingNotify || !notifyStatus} onClick={() => void onSaveNotify()}>
              {savingNotify ? "保存中…" : "保存通知配置"}
            </button>
            <button type="button" disabled={testingNotify || savingNotify} onClick={() => void onTestNotify()}>
              {testingNotify ? "发送中…" : "发送测试卡片"}
            </button>
          </div>
          {notifyFeedback ? (
            <p className={`ewb-banner ${notifyFeedback.tone === "error" ? "is-error" : notifyFeedback.tone === "warn" ? "is-warn" : "is-ok"}`} role={notifyFeedback.tone === "error" ? "alert" : "status"}>
              {notifyFeedback.text}
            </p>
          ) : null}
          <details className="ewb-notify-logs">
            <summary>最近推送回执（{notifyLogs.length}）</summary>
            {notifyLogs.length === 0 ? (
              <p className="ewb-empty">暂无推送记录</p>
            ) : (
              <ul>
                {notifyLogs.map((log) => {
                  const when = formatUpdatedDate(log.createdAt);
                  return (
                    <li key={log.id}>
                      <time dateTime={log.createdAt} title={when.full}>{when.short}</time>
                      <span className="ewb-badge">{NOTIFY_EVENT_LABELS[log.event] ?? log.event}</span>
                      <span className={`ewb-badge ${log.status === "sent" ? "is-ok" : log.status === "failed" ? "is-bad" : "is-warn"}`}>
                        {log.status === "sent" ? "已发送" : log.status === "failed" ? "失败" : "已跳过"}
                      </span>
                      <span className="ewb-notify-log-title">{log.error || log.title || log.summary || "—"}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </details>
        </section>
      )}

      <div id="ewb-intake-entry" className="ewb-intake-wrap" hidden={intakeCollapsed}>
        <IntakeChatBar
          projects={projects}
          fleetNodes={fleetNodes}
          executors={executors}
          defaultExecutorId={defaultExecutorId}
          herdrMachines={herdrMachines}
          onTaskAdmitted={() => loadBoard({ silent: true })}
          onSelectTask={(taskId) => setSelectedTaskId(taskId)}
          onOpenQuickForm={quickFormOpen ? undefined : () => setQuickFormOpen(true)}
        />
      </div>

      {/* Collapsible Quick Structured Form */}
      {quickFormOpen && !intakeCollapsed && (
        <section className="ewb-popover" aria-label="快捷结构化填单">
          <div className="ewb-intake-head">
            <h3>快捷填单入队</h3>
            <div className="ewb-pills">
              {onOpenPage && (
                <button type="button" onClick={() => onOpenPage("dispatch-legacy")}>
                  打开多仓 DAG / 吸收边高级表单 ↗
                </button>
              )}
              <button type="button" onClick={() => setQuickFormOpen(false)}>收起</button>
            </div>
          </div>
          <form className="ewb-quick-form" onSubmit={onQuickAdmit}>
            <label>
              目标仓库 / 项目
              <input list="ewb-qf-projects" value={qfProject} placeholder="owner/repo 或项目名" onChange={(e) => setQfProject(e.target.value)} />
              <datalist id="ewb-qf-projects">
                {projects.map((p) => <option key={p} value={p} />)}
              </datalist>
            </label>
            <label>
              任务标题
              <input autoFocus required value={qfTitle} placeholder="简明任务目标" onChange={(e) => setQfTitle(e.target.value)} />
            </label>
            <div className="ewb-field">
              <div className="ewb-field-head">
                <label htmlFor="ewb-qf-executor">执行者（可选，默认自动）</label>
                {deliverySettings.defaultExecutorId && (
                  <span className="ewb-field-default-meta">
                    <button
                      type="button"
                      className="ewb-inline-reset-btn"
                      disabled={savingDeliverySettings}
                      onClick={() => void onUpdateDeliverySettings({ defaultExecutorId: null })}
                    >
                      恢复自动
                    </button>
                  </span>
                )}
              </div>
              <div className="ewb-executor-row">
                <select id="ewb-qf-executor" value={qfExecutor} onChange={(e) => setQfExecutor(e.target.value)}>
                  <option value="auto">
                    自动选择
                    {(() => {
                      const defExec =
                        executors.find((e) => e.id === (defaultExecutorId ?? deliverySettings.defaultExecutorId)) ??
                        executors[0];
                      return defExec ? `（默认：${formatExecutorOptionText(defExec)}）` : "本机默认 Agent";
                    })()}
                  </option>
                  {executors.filter((e) => e.kind === "coding_agent").length > 0 && (
                    <optgroup label="本机 Coding Agent">
                      {executors.filter((e) => e.kind === "coding_agent").map((e) => (
                        <option key={e.id} value={e.id}>
                          {formatExecutorOptionText(e, deliverySettings.defaultExecutorId === e.id ? "默认" : undefined)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {executors.filter((e) => e.kind === "bot").length > 0 && (
                    <optgroup label="常驻 Bot（Agent Home）">
                      {executors.filter((e) => e.kind === "bot").map((e) => (
                        <option key={e.id} value={e.id}>
                          {formatExecutorOptionText(e, deliverySettings.defaultExecutorId === e.id ? "默认" : undefined)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
                {(() => {
                  const pinnedId = deliverySettings.defaultExecutorId?.trim() || null;
                  const isPinned = qfExecutor !== "auto" && pinnedId === qfExecutor;
                  const pinTarget =
                    qfExecutor !== "auto"
                      ? qfExecutor
                      : (executors.find((e) => e.id === (defaultExecutorId ?? pinnedId)) ?? executors[0])?.id ?? null;
                  const canPin = Boolean(pinTarget && pinTarget !== pinnedId);
                  return (
                    <button
                      type="button"
                      className={`ewb-set-default-btn${isPinned || (qfExecutor === "auto" && Boolean(pinnedId)) ? " is-default" : ""}`}
                      disabled={savingDeliverySettings || !canPin}
                      onClick={() => pinTarget && void onUpdateDeliverySettings({ defaultExecutorId: pinTarget })}
                    >
                      {savingDeliverySettings
                        ? "保存中…"
                        : isPinned
                          ? "✓ 已是默认"
                          : qfExecutor === "auto" && pinnedId
                            ? "✓ 跟随默认"
                            : "设为默认"}
                    </button>
                  );
                })()}
              </div>
              {(() => {
                const selectedExec =
                  qfExecutor !== "auto"
                    ? executors.find((e) => e.id === qfExecutor) ?? null
                    : executors.find((e) => e.id === (defaultExecutorId ?? deliverySettings.defaultExecutorId)) ??
                      executors[0] ??
                      null;
                if (!hasExecutorSlotMeta(selectedExec)) return null;
                return (
                  <div className="ewb-executor-slot-strip" aria-label="当前执行者模型槽位">
                    {renderExecutorSlotBadges(selectedExec)}
                  </div>
                );
              })()}
            </div>
            <label style={{ flex: "1 1 100%" }}>
              需求描述
              <textarea rows={2} value={qfDesc} placeholder="直接说明目标、约束或现象" onChange={(e) => setQfDesc(e.target.value)} />
            </label>
            <details className="ewb-optional-params" style={{ flex: "1 1 100%" }}>
              <summary>
                <span>herdr-flow 可选参数</span>
                <span className="ewb-optional-hint">全部可选，留空自动</span>
              </summary>
              <div className="ewb-grid-2 ewb-optional-grid">
                <label>
                  队形（mode）
                  <select value={qfFormation} onChange={(e) => setQfFormation(e.target.value as FormationMode)}>
                    <option value="auto">不指定（自动）</option>
                    {FORMATION_MODES.filter((m) => m !== "auto").map((m) => (
                      <option key={m} value={m}>{FORMATION_MODE_LABELS[m]}</option>
                    ))}
                  </select>
                </label>
                <label>
                  隔离（isolation）
                  <select value={qfIsolation} onChange={(e) => setQfIsolation(e.target.value as HerdrIsolationMode)}>
                    {HERDR_ISOLATION_MODES.map((iso) => (
                      <option key={iso} value={iso}>{HERDR_ISOLATION_LABELS[iso]}</option>
                    ))}
                  </select>
                </label>
                <label>
                  主机（host）
                  <select value={qfHost} onChange={(e) => setQfHost(e.target.value)}>
                    <option value="auto">不指定（本机 Herdr）</option>
                    <option value="local">local</option>
                    {[...new Set([...herdrMachines, ...fleetNodes.filter((n) => !n.isLocal).map((n) => n.hostAlias)])]
                      .filter((h) => h && h !== "local" && h !== "auto")
                      .map((h) => <option key={h} value={h}>{h}</option>)}
                  </select>
                </label>
                <label>
                  验收命令（verify）
                  <input value={qfVerify} placeholder="例如 npm test" onChange={(e) => setQfVerify(e.target.value)} />
                </label>
                <label style={{ gridColumn: "1 / -1" }}>
                  工作目录覆盖（cwd）
                  <input value={qfCwd} placeholder="留空自动识别项目目录" onChange={(e) => setQfCwd(e.target.value)} />
                </label>
              </div>
            </details>
            <button type="submit" className="ewb-btn-primary" disabled={qfBusy || !qfTitle.trim()}>
              {qfBusy ? "入队中…" : "加入 Todo 看板"}
            </button>
          </form>
        </section>
      )}

      {/* Filter Bar */}
      <div className="ewb-filters" role="group" aria-label="看板工具">
        <WorkbenchDropdown label={<>筛选{activeFilterCount > 0 && <span className="ewb-filter-count">{activeFilterCount}</span>}</>}>
          <label className="ewb-filter-project">
            项目
            <select aria-label="按项目筛选" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
              <option value="">全部项目 ({projects.length})</option>
              {projects.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
          <label>
            来源
            <select aria-label="按来源筛选" value={originFilter} onChange={(e) => setOriginFilter(e.target.value as "" | TaskOriginSource)}>
              {ORIGIN_FILTER_OPTIONS.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
            </select>
          </label>
          <label>
            优先级
            <select aria-label="按优先级筛选" value={globalPriorityFilter} onChange={(e) => setGlobalPriorityFilter(e.target.value as PriorityFilterKey)}>
              {PRIORITY_FILTER_OPTIONS.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
            </select>
          </label>
          <label>
            更新时间
            <select aria-label="按更新时间筛选" value={globalTimeFilter} onChange={(e) => setGlobalTimeFilter(e.target.value as TimeFilterKey)}>
              {TIME_FILTER_OPTIONS.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
            </select>
          </label>
          <label>
            排序
            <select aria-label="全局排序" value={globalSort} onChange={(e) => setGlobalSort(e.target.value as SortKey)}>
              {SORT_OPTIONS.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
            </select>
          </label>
          <div className="ewb-dropdown-footer">
            <button type="button" disabled={activeFilterCount === 0} onClick={() => {
              setProjectFilter("");
              setOriginFilter("");
              setGlobalPriorityFilter("all");
              setGlobalTimeFilter("all");
              setGlobalSort("default");
            }}>
              重置筛选
            </button>
          </div>
        </WorkbenchDropdown>
        <input aria-label="搜索任务" type="search" value={search} placeholder="搜索标题或项目…" onChange={(e) => setSearch(e.target.value)} />
        <div className="ewb-filter-actions">
          <button type="button" onClick={() => void loadBoard()}>刷新</button>
          <button
            type="button"
            aria-expanded={!intakeCollapsed}
            aria-controls="ewb-intake-entry"
            onClick={() => setIntakeCollapsed((v) => !v)}
            title={intakeCollapsed ? "展开顶部对话派发框" : "临时折叠对话派发框以留出更多列表空间"}
          >
            {intakeCollapsed ? "展开对话 ▾" : "收起对话 ▴"}
          </button>
        </div>
      </div>

      {/* Contextual Bulk Action Bar (appears when >=1 card selected) */}
      {selectedIds.size > 0 && (
        <div className="ewb-bulk-bar" role="region" aria-label="批量任务操作">
          <div className="ewb-bulk-left">
            <strong className="ewb-bulk-count">已选 {selectedIds.size} 项</strong>
            <button
              type="button"
              disabled={batchBusy || allVisibleIds.length === 0}
              onClick={() => setSelectedIds(new Set(allVisibleIds))}
            >
              全选可见 ({allVisibleIds.length})
            </button>
            <button type="button" disabled={batchBusy} onClick={() => setSelectedIds(new Set())}>
              取消选择
            </button>
          </div>
          <div className="ewb-bulk-actions">
            <span className="ewb-bulk-label">批量移至：</span>
            {PIPELINE_STAGES.map((target) => (
              <button
                key={target}
                type="button"
                disabled={batchBusy}
                onClick={() => void onBatchMoveStage(target)}
              >
                → {target === "todo" ? "Todo" : target === "design" ? "Design" : target === "working" ? "Working" : "Finish"}
              </button>
            ))}
            <button
              type="button"
              className="ewb-btn-danger"
              disabled={batchBusy}
              onClick={() => void onBatchDelete()}
            >
              {batchBusy ? "处理中…" : `批量删除 (${selectedIds.size})`}
            </button>
          </div>
        </div>
      )}
      </div>

      {/* 4-Stage Perspective Kanban Board (independently scrollable columns) */}
      {loading && !board ? (
        <p className="ewb-empty" role="status">正在加载统一执行工作台…</p>
      ) : (
        <div className="ewb-board" data-testid="four-stage-board">
          {PIPELINE_STAGES.map((stage) => {
            const rawCards = activeStageCards[stage];
            const cards = filteredStages[stage];
            const cf = colFilters[stage];
            const hasColFilter = Boolean(cf.search.trim() || cf.priority !== "all" || cf.time !== "all" || cf.sort !== "default");
            const selectedInCol = cards.filter((c) => selectedIds.has(c.id)).length;
            const allInColSelected = cards.length > 0 && selectedInCol === cards.length;
            const isFinishArchivedView = stage === "finish" && finishView === "archived";
            const stageTitle = isFinishArchivedView ? "Finish · 已归档" : PIPELINE_STAGE_LABELS[stage];
            return (
              <section
                key={stage}
                className="ewb-col"
                data-stage={stage}
                data-finish-view={stage === "finish" ? finishView : undefined}
                aria-label={stageTitle}
              >
                <div className="ewb-col-head-wrap">
                  <header className="ewb-col-head">
                    <div className="ewb-col-title-group">
                      <input
                        type="checkbox"
                        className="ewb-col-check"
                        aria-label={`全选 ${stageTitle} 列`}
                        checked={allInColSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = selectedInCol > 0 && !allInColSelected;
                        }}
                        disabled={cards.length === 0}
                        onChange={() => toggleSelectColumn(stage)}
                      />
                      <h2>{stageTitle}</h2>
                    </div>
                    <div className="ewb-col-head-right">
                      <span className="ewb-col-count" title={cards.length !== rawCards.length ? `已筛选 ${cards.length} / 共 ${rawCards.length}` : undefined}>
                        {cards.length !== rawCards.length ? `${cards.length}/${rawCards.length}` : cards.length}
                      </span>
                      <select
                        className="ewb-col-mini-select"
                        aria-label={`${stageTitle} 组内排序`}
                        value={cf.sort}
                        onChange={(e) => updateColFilter(stage, { sort: e.target.value as SortKey })}
                      >
                        {SORT_OPTIONS.map((opt) => (
                          <option key={opt.key} value={opt.key}>{opt.short}</option>
                        ))}
                      </select>
                    </div>
                  </header>
                  {stage === "finish" && (
                    <div
                      className="ewb-finish-tabs"
                      role="tablist"
                      aria-label="完成列表视图切换"
                      onKeyDown={(e) => {
                        if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Home" || e.key === "End") {
                          e.preventDefault();
                          const nextView: FinishListView =
                            e.key === "Home"
                              ? "completed"
                              : e.key === "End"
                                ? "archived"
                                : finishView === "completed"
                                  ? "archived"
                                  : "completed";
                          setFinishView(nextView);
                          (nextView === "completed" ? finishCompletedTabRef : finishArchivedTabRef).current?.focus();
                        }
                      }}
                    >
                      <button
                        ref={finishCompletedTabRef}
                        id="ewb-finish-tab-completed"
                        type="button"
                        role="tab"
                        className="ewb-finish-tab"
                        data-finish-tab="completed"
                        aria-selected={finishView === "completed"}
                        aria-controls="ewb-finish-panel"
                        tabIndex={finishView === "completed" ? 0 : -1}
                        onClick={() => setFinishView("completed")}
                      >
                        <span>{FINISH_LIST_VIEW_LABELS.completed}</span>
                        <span className="ewb-finish-tab-count">{completedFinishCount}</span>
                      </button>
                      <button
                        ref={finishArchivedTabRef}
                        id="ewb-finish-tab-archived"
                        type="button"
                        role="tab"
                        className="ewb-finish-tab"
                        data-finish-tab="archived"
                        aria-selected={finishView === "archived"}
                        aria-controls="ewb-finish-panel"
                        tabIndex={finishView === "archived" ? 0 : -1}
                        onClick={() => setFinishView("archived")}
                      >
                        <span>{FINISH_LIST_VIEW_LABELS.archived}</span>
                        <span className="ewb-finish-tab-count">{archivedFinishCount}</span>
                      </button>
                    </div>
                  )}
                  <div className="ewb-col-tools">
                    <input
                      className="ewb-col-search"
                      aria-label={`${stageTitle} 组内搜索`}
                      value={cf.search}
                      placeholder="组内搜索…"
                      onChange={(e) => updateColFilter(stage, { search: e.target.value })}
                    />
                    <select
                      className="ewb-col-mini-select"
                      aria-label={`${stageTitle} 组内优先级`}
                      value={cf.priority}
                      onChange={(e) => updateColFilter(stage, { priority: e.target.value as PriorityFilterKey })}
                    >
                      {PRIORITY_FILTER_OPTIONS.map((opt) => (
                        <option key={opt.key} value={opt.key}>{opt.short}</option>
                      ))}
                    </select>
                    <select
                      className="ewb-col-mini-select"
                      aria-label={`${stageTitle} 组内时间`}
                      value={cf.time}
                      onChange={(e) => updateColFilter(stage, { time: e.target.value as TimeFilterKey })}
                    >
                      {TIME_FILTER_OPTIONS.map((opt) => (
                        <option key={opt.key} value={opt.key}>{opt.short}</option>
                      ))}
                    </select>
                    {hasColFilter && (
                      <button
                        type="button"
                        className="ewb-col-clear"
                        aria-label={`清空 ${stageTitle} 组内筛选`}
                        title="清空本列筛选"
                        onClick={() => updateColFilter(stage, { ...DEFAULT_COL_FILTER })}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>
                <div
                  className="ewb-col-body"
                  id={stage === "finish" ? "ewb-finish-panel" : undefined}
                  role={stage === "finish" ? "tabpanel" : undefined}
                  aria-labelledby={
                    stage === "finish"
                      ? finishView === "archived"
                        ? "ewb-finish-tab-archived"
                        : "ewb-finish-tab-completed"
                      : undefined
                  }
                >
                  {cards.length === 0 ? (
                    <p className="ewb-empty">
                      {rawCards.length > 0
                        ? isFinishArchivedView
                          ? "当前筛选条件下无匹配的已归档任务。"
                          : "当前筛选条件下本列无匹配任务。"
                        : stage === "todo"
                          ? "在上方对话直接说需求，或同步 GTM / 开源演化自动发现。"
                          : stage === "design"
                            ? "复杂任务会自动进入此列跑 Design Agent 与 grill-me。"
                            : stage === "working"
                              ? "无运行中任务；放行后由 hflow v3 队形执行并自动把关。"
                              : isFinishArchivedView
                                ? "暂无已归档任务；可在「已完成」列表中将任务归档。"
                                : archivedFinishCount > 0
                                  ? "当前已完成列表为空，已归档任务可在上方「已归档」视图查看。"
                                  : "尚未有完成清场的任务。"}
                    </p>
                  ) : (
                    cards.map(renderCard)
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Task Perspective Detail Drawer */}
      <PipelineTaskDrawer
        task={selectedTask}
        fleetNodes={fleetNodes}
        executors={executors}
        defaultExecutorId={defaultExecutorId}
        herdrMachines={herdrMachines}
        deliverySettings={deliverySettings}
        repoPolicies={board?.repoPolicies ?? []}
        availableRepos={board?.availableRepos ?? []}
        onOpenDeliveryPolicy={() => {
          setSelectedTaskId(null);
          setInterventionsOpen(false);
          setFleetOpen(false);
          setNotifyOpen(false);
          setFeederOpen(false);
          setPolicyOpen(true);
        }}
        onSetDefaultExecutor={(nextExecutorId) =>
          onUpdateDeliverySettings({ defaultExecutorId: nextExecutorId }, { rethrow: true })
        }
        onRescanExecutors={onRescanExecutors}
        onArchiveTask={(task) => onArchiveTask(task, { rethrow: true })}
        onUnarchiveTask={(task) => onUnarchiveTask(task, { rethrow: true })}
        onClose={closeTaskDrawer}
        onRefresh={() => latestLoadBoardRef.current({ silent: true })}
      />
    </section>
  );
}
