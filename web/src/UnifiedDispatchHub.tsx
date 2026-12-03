import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import type { AgentExecutionHost } from "../../src/dark-factory-types";
import {
  ARCHITECTURE_CONSOLIDATION_KIND_LABELS,
  ARCHITECTURE_PRIMITIVE_STATUS_LABELS,
  REPO_ABSORPTION_STATUS_LABELS,
  REPO_AUTOMATION_MODE_LABELS,
  type ArchitectureConsolidationItem,
  type ArchitecturePrimitive,
  type RepoAbsorptionLink,
  type RepoEvolutionAutomationMode,
  type RepoEvolutionNode,
  type RepoEvolutionStats,
} from "../../src/repo-evolution-types";
import {
  LOAD_BALANCE_STRATEGY_LABELS,
  type AgentLoadPoolItem,
  type AgentPoolSnapshot,
  type AutopilotConfig,
  type AutopilotCycleSummary,
  type AutopilotStatusResponse,
  type LoadBalanceStrategy,
  type MultiRepoDownstreamInput,
  type MultiRepoWorkstreamSummary,
  type MultiRepoWorkstreamTaskBrief,
  type UnifiedDispatchMode,
  type UnifiedDispatchPreviewResult,
  type UnifiedDispatchSubmitInput,
  type UnifiedDispatchSubmitResult,
  type UpdateAutopilotConfigInput,
} from "../../src/unified-dispatch-types";
import { request } from "./api";
import "./unified-dispatch.css";

export interface UnifiedDispatchHubProps {
  nav?: ReactNode;
  onOpenPage?: (page: string) => void;
  initialLinkId?: string;
  initialPrimitiveId?: string;
  initialItemId?: string;
}

const STRATEGIES: LoadBalanceStrategy[] = ["balanced", "least_loaded", "quota_first", "pinned"];
const AUTOMATION_MODES: RepoEvolutionAutomationMode[] = ["mailbox_review", "auto_opportunity", "full_auto"];
const DISPATCH_MODES: UnifiedDispatchMode[] = ["single", "multi_repo", "evolution_link", "consolidation"];

const STRATEGY_SHORT: Record<LoadBalanceStrategy, string> = {
  balanced: "智能均衡",
  least_loaded: "最少负载",
  quota_first: "高余量优先",
  pinned: "指定 Agent",
};

const MODE_LABEL: Record<UnifiedDispatchMode, string> = {
  single: "单仓开发任务",
  multi_repo: "多库协同研发",
  evolution_link: "吸收边一键开干",
  consolidation: "架构原语底座收敛",
};

const AUTO_SHORT: Record<RepoEvolutionAutomationMode, string> = {
  mailbox_review: "信箱审批留痕",
  auto_opportunity: "审批通过自动派发",
  full_auto: "全自动演化",
};

const TRIGGER_LABEL: Record<AutopilotCycleSummary["triggeredBy"], string> = {
  scheduled: "定时",
  manual: "手动",
  toggle: "开关",
  event: "事件",
};

const TASK_STATUS_LABEL: Record<string, string> = {
  todo: "待办",
  assigned: "已分配",
  in_progress: "进行中",
  pr_open: "PR 已开",
  review: "评审",
  done: "完成",
  failed: "失败",
  archived: "归档",
  published: "已发布",
};

const ROLE_LABEL = { single: "单仓", upstream: "上游", downstream: "下游" } as const;

const HOST_OPTIONS: Array<{ id: AgentExecutionHost; label: string }> = [
  { id: "subprocess", label: "暗工厂子进程" },
  { id: "herdr", label: "Herdr 分屏可视" },
];

interface DownstreamDraft {
  key: string;
  project: string;
  description: string;
  verifyCommand: string;
}

interface NumberDraft {
  autoSyncIntervalHours: string;
  autoAnalyzeTopK: string;
  maxConcurrentAutopilotRuns: string;
}

type Receipt =
  | { kind: "preview"; data: UnifiedDispatchPreviewResult }
  | { kind: "submit"; data: UnifiedDispatchSubmitResult };

let downstreamSeq = 0;

function makeDownstream(): DownstreamDraft {
  downstreamSeq += 1;
  return { key: `down-${downstreamSeq}`, project: "", description: "", verifyCommand: "" };
}

function fromConfig(config: AutopilotConfig): NumberDraft {
  return {
    autoSyncIntervalHours: String(config.autoSyncIntervalHours),
    autoAnalyzeTopK: String(config.autoAnalyzeTopK),
    maxConcurrentAutopilotRuns: String(config.maxConcurrentAutopilotRuns),
  };
}

function readStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

function readMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "请求失败";
}

function pickList<T>(data: unknown, keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (!data || typeof data !== "object") return [];
  const record = data as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

async function loadSoftList<T>(path: string, keys: string[]): Promise<{ items: T[]; failed: boolean }> {
  try {
    const data = await request<unknown>(path);
    return { items: pickList<T>(data, keys), failed: false };
  } catch {
    return { items: [], failed: true };
  }
}

function asNames(items: unknown[]): string[] {
  const names: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) names.push(item.trim());
    else if (item && typeof item === "object") {
      const record = item as { fullName?: unknown; name?: unknown; project?: unknown };
      const value = record.fullName ?? record.name ?? record.project;
      if (typeof value === "string" && value.trim()) names.push(value.trim());
    }
  }
  return names;
}

function asWorkstreams(data: unknown): MultiRepoWorkstreamSummary[] {
  if (Array.isArray(data)) return data as MultiRepoWorkstreamSummary[];
  return pickList<MultiRepoWorkstreamSummary>(data, ["workstreams", "items"]);
}

function splitProject(raw: string): { project: string; repoPath?: string } {
  const value = raw.trim();
  if (!value) return { project: "" };
  const looksPath = value.startsWith("/") || value.startsWith("~") || value.startsWith("./") || value.startsWith("../");
  if (!looksPath) return { project: value };
  const base = value.split(/[\\/]/).filter(Boolean).pop() ?? value;
  return { project: base, repoPath: value };
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function formatScore(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatPenalty(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value < 0) return formatScore(value);
  return `−${formatScore(value)}`;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function matchPct(strength: number): string {
  if (!Number.isFinite(strength)) return "—";
  const pct = strength <= 1 ? strength * 100 : strength;
  return `${Math.round(pct)}%`;
}

function statusLabel(status: string): string {
  return TASK_STATUS_LABEL[status] ?? status;
}

function pendingEdges(stats: RepoEvolutionStats): number {
  return stats.suggestedLinkCount + stats.watchingLinkCount + stats.inReviewLinkCount + stats.approvedLinkCount;
}

function cycleLine(cycle: AutopilotCycleSummary): string {
  const head = cycle.dryRun ? "演练完成" : "本轮已跑完";
  const bits = [
    cycle.synced ? "已同步" : "未同步",
    `分析 ${cycle.analyzedLinks}`,
    `派发 ${cycle.dispatchedTasks}`,
    `解锁 ${cycle.unlockedDownstreamTasks}`,
    `吸收 ${cycle.absorbedLinks}`,
  ];
  return `${head}：${bits.join(" · ")}${cycle.skippedReason ? ` · ${cycle.skippedReason}` : ""}`;
}

function agentBadge(agent: AgentLoadPoolItem, recommendedId: string | null): { label: string; tone: string } {
  if (agent.status === "disabled") return { label: "禁用", tone: "off" };
  if (agent.cooledDown) return { label: "冷却熔断", tone: "cool" };
  const abnormal = agent.status === "error" || agent.consecutiveFailures > 0;
  if (agent.eligible && recommendedId && agent.agentId === recommendedId) return { label: "推荐", tone: "rec" };
  if (agent.eligible) return { label: "可用", tone: "ok" };
  if (abnormal || agent.excludeReason) return { label: "异常", tone: "bad" };
  return { label: "异常", tone: "bad" };
}

function uniqueNames(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function UnifiedDispatchHub({
  nav,
  onOpenPage,
  initialLinkId,
  initialPrimitiveId,
  initialItemId,
}: UnifiedDispatchHubProps) {
  const listId = useId();
  const appliedDeepLink = useRef<string | null>(null);
  const dirtyNumbers = useRef(false);
  const statusGen = useRef(0);
  const mounted = useRef(true);

  const [status, setStatus] = useState<AutopilotStatusResponse | null>(null);
  const [numbers, setNumbers] = useState<NumberDraft>({
    autoSyncIntervalHours: "6",
    autoAnalyzeTopK: "3",
    maxConcurrentAutopilotRuns: "2",
  });
  const [pool, setPool] = useState<AgentPoolSnapshot | null>(null);
  const [workstreams, setWorkstreams] = useState<MultiRepoWorkstreamSummary[]>([]);
  const [projects, setProjects] = useState<string[]>([]);
  const [nodes, setNodes] = useState<RepoEvolutionNode[]>([]);
  const [links, setLinks] = useState<RepoAbsorptionLink[]>([]);
  const [primitives, setPrimitives] = useState<ArchitecturePrimitive[]>([]);
  const [catalogNote, setCatalogNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [ticking, setTicking] = useState<"live" | "dry" | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [refreshingPool, setRefreshingPool] = useState(false);

  const [mode, setMode] = useState<UnifiedDispatchMode>("single");
  const [strategyOverride, setStrategyOverride] = useState<LoadBalanceStrategy | null>(null);
  const [project, setProject] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [singleVerify, setSingleVerify] = useState("");
  const [referenceRaw, setReferenceRaw] = useState("");
  const [priority, setPriority] = useState(5);
  const [multiGoal, setMultiGoal] = useState("");
  const [upstreamProject, setUpstreamProject] = useState("");
  const [upstreamDescription, setUpstreamDescription] = useState("");
  const [upstreamVerify, setUpstreamVerify] = useState("");
  const [downstreams, setDownstreams] = useState<DownstreamDraft[]>(() => [makeDownstream()]);
  const [linkId, setLinkId] = useState(initialLinkId ?? "");
  const [linkVerify, setLinkVerify] = useState("");
  const [primitiveId, setPrimitiveId] = useState(initialPrimitiveId ?? "");
  const [itemId, setItemId] = useState(initialItemId ?? "");
  const [pinnedAgentId, setPinnedAgentId] = useState("");
  const [autoCreatePrOverride, setAutoCreatePrOverride] = useState<boolean | null>(null);
  const [dispatchImmediately, setDispatchImmediately] = useState(true);
  const [executionHost, setExecutionHost] = useState<AgentExecutionHost>("subprocess");
  const [formError, setFormError] = useState<string | null>(null);
  const [dispatchBusy, setDispatchBusy] = useState<"preview" | "submit" | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);

  const strategy = strategyOverride ?? status?.config.loadBalanceStrategy ?? "balanced";
  const autoCreatePr = autoCreatePrOverride ?? status?.config.autoCreatePr ?? false;
  const enabled = status?.config.enabled ?? false;
  const selectedLink = links.find((link) => link.id === linkId) ?? null;
  const selectedPrimitive = primitives.find((item) => item.id === primitiveId) ?? null;
  const planItems = selectedPrimitive?.consolidationPlan ?? [];
  const selectedItem = planItems.find((item) => item.id === itemId) ?? null;
  const suggestions = uniqueNames([
    ...projects,
    ...nodes.map((node) => node.fullName),
  ]);
  const recommendedId = pool?.recommendedAgentId ?? status?.agentPool.recommendedAgentId ?? null;
  const recommendedName = pool?.recommendedAgentName ?? status?.agentPool.recommendedAgentName ?? null;
  const eligibleAgents = pool?.eligibleAgents ?? status?.agentPool.eligibleAgents;
  const activeRuns = pool?.activeRuns ?? status?.agentPool.activeRuns ?? 0;
  const cycles = [...(status?.recentCycles ?? [])]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 10);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const key = initialPrimitiveId
      ? `p:${initialPrimitiveId}:${initialItemId ?? ""}`
      : initialLinkId
        ? `l:${initialLinkId}`
        : "";
    if (!key || appliedDeepLink.current === key) return;
    appliedDeepLink.current = key;
    if (initialPrimitiveId) {
      setMode("consolidation");
      setPrimitiveId(initialPrimitiveId);
      if (initialItemId) setItemId(initialItemId);
      return;
    }
    if (initialLinkId) {
      setMode("evolution_link");
      setLinkId(initialLinkId);
    }
  }, [initialItemId, initialLinkId, initialPrimitiveId]);

  useEffect(() => {
    if (!saveNote) return;
    const timer = window.setTimeout(() => setSaveNote(null), 2400);
    return () => window.clearTimeout(timer);
  }, [saveNote]);

  const evoAvailable = status?.repoEvolutionAvailable ?? null;

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [kanbanResult, assetResult] = await Promise.all([
        loadSoftList<unknown>("/api/opc/planning/kanban", ["projects", "items"]),
        loadSoftList<{ repoFullName?: string; name?: string }>("/api/opc/kernel/assets", ["assets", "items"]),
      ]);
      if (!alive) return;
      const assetNames = assetResult.items
        .flatMap((a) => [a.repoFullName, a.name])
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      setProjects([...new Set([...asNames(kanbanResult.items), ...assetNames])]);
      if (evoAvailable === null) return;
      if (!evoAvailable) {
        setNodes([]);
        setLinks([]);
        setPrimitives([]);
        setCatalogNote("开源进化图谱当前未挂载 PG 18，吸收边与架构原语下拉为空；单仓与多仓协同任务仍可正常派发。");
        return;
      }
      const [nodeResult, linkResult, primitiveResult] = await Promise.all([
        loadSoftList<RepoEvolutionNode>("/api/opc/repo-evolution/nodes?role=owned&limit=100&pageSize=100", ["items", "nodes"]),
        loadSoftList<RepoAbsorptionLink>("/api/opc/repo-evolution/links?limit=80", ["items", "links"]),
        loadSoftList<ArchitecturePrimitive>("/api/opc/repo-evolution/architecture/primitives", ["items", "primitives"]),
      ]);
      if (!alive) return;
      setNodes(nodeResult.items);
      setLinks([...linkResult.items].sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0)));
      setPrimitives([...primitiveResult.items].sort((a, b) => a.title.localeCompare(b.title, "zh-CN")));
      const graphDown = nodeResult.failed || linkResult.failed || primitiveResult.failed;
      if (graphDown) {
        setCatalogNote("开源进化图谱暂不可用，吸收边与架构原语下拉为空。仓库仍可手工填写后派发。");
      } else {
        setCatalogNote(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [evoAvailable]);

  useEffect(() => {
    let alive = true;
    const pull = async (manualPool: boolean) => {
      const genAtStart = statusGen.current;
      if (manualPool) setRefreshingPool(true);
      try {
        const next = await request<AutopilotStatusResponse>("/api/opc/autopilot");
        if (!alive || genAtStart !== statusGen.current) return;
        setStatus(next);
        if (!dirtyNumbers.current) setNumbers(fromConfig(next.config));
        setLoadError(null);
      } catch (error) {
        if (!alive || genAtStart !== statusGen.current) return;
        const statusCode = readStatus(error);
        setLoadError(statusCode ? `总控状态读取失败（${statusCode}）：${readMessage(error)}` : readMessage(error));
      } finally {
        if (alive) setLoading(false);
      }

      try {
        const streams = asWorkstreams(await request<unknown>("/api/opc/dispatch/workstreams"));
        if (!alive || genAtStart !== statusGen.current) return;
        setWorkstreams(streams);
        setStreamError(null);
      } catch (error) {
        if (!alive || genAtStart !== statusGen.current) return;
        setStreamError(readMessage(error));
      }

      try {
        const snap = await request<AgentPoolSnapshot>(`/api/opc/dispatch/pool?strategy=${encodeURIComponent(strategy)}`);
        if (!alive || genAtStart !== statusGen.current) return;
        setPool(snap);
        setPoolError(null);
      } catch (error) {
        if (!alive || genAtStart !== statusGen.current) return;
        setPoolError(readMessage(error));
      } finally {
        if (alive && manualPool) setRefreshingPool(false);
      }
    };

    void pull(false);
    const onExternalUpdate = (event: Event) => {
      const detail = (event as CustomEvent<AutopilotStatusResponse | undefined>).detail;
      if (detail?.config) {
        statusGen.current += 1;
        setStatus(detail);
        if (!dirtyNumbers.current) setNumbers(fromConfig(detail.config));
        if (detail.agentPool) setPool(detail.agentPool);
      } else {
        void pull(false);
      }
    };
    window.addEventListener("opc:autopilot-updated", onExternalUpdate);
    const timer = window.setInterval(() => { void pull(false); }, 15000);
    return () => {
      alive = false;
      window.removeEventListener("opc:autopilot-updated", onExternalUpdate);
      window.clearInterval(timer);
    };
  }, [strategy]);

  useEffect(() => {
    if (!primitiveId || planItems.length === 0) return;
    if (itemId && planItems.some((item) => item.id === itemId)) return;
    const preferred = initialItemId && planItems.some((item) => item.id === initialItemId) ? initialItemId : planItems[0]?.id;
    if (preferred) setItemId(preferred);
  }, [initialItemId, itemId, planItems, primitiveId]);

  function adoptConfig(config: AutopilotConfig) {
    setStatus((prev) => (prev ? { ...prev, config } : prev));
    if (!dirtyNumbers.current) setNumbers(fromConfig(config));
  }

  async function savePatch(patch: UpdateAutopilotConfigInput) {
    const gen = ++statusGen.current;
    setSavingConfig(true);
    setActionError(null);
    try {
      const config = await request<AutopilotConfig>("/api/opc/autopilot", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (!mounted.current || gen !== statusGen.current) return;
      adoptConfig(config);
      dirtyNumbers.current = false;
      setSaveNote("已保存");
      window.dispatchEvent(new CustomEvent("opc:autopilot-updated"));
    } catch (error) {
      if (mounted.current) setActionError(readMessage(error));
    } finally {
      if (mounted.current) setSavingConfig(false);
    }
  }

  async function commitNumbers() {
    if (!status) return;
    const hours = clampInt(numbers.autoSyncIntervalHours, 1, 168, status.config.autoSyncIntervalHours);
    const topK = clampInt(numbers.autoAnalyzeTopK, 1, 20, status.config.autoAnalyzeTopK);
    const cap = clampInt(numbers.maxConcurrentAutopilotRuns, 1, 20, status.config.maxConcurrentAutopilotRuns);
    const nextNumbers = {
      autoSyncIntervalHours: String(hours),
      autoAnalyzeTopK: String(topK),
      maxConcurrentAutopilotRuns: String(cap),
    };
    setNumbers(nextNumbers);
    const patch: UpdateAutopilotConfigInput = {};
    if (hours !== status.config.autoSyncIntervalHours) patch.autoSyncIntervalHours = hours;
    if (topK !== status.config.autoAnalyzeTopK) patch.autoAnalyzeTopK = topK;
    if (cap !== status.config.maxConcurrentAutopilotRuns) patch.maxConcurrentAutopilotRuns = cap;
    if (Object.keys(patch).length === 0) {
      dirtyNumbers.current = false;
      setSaveNote("已保存");
      return;
    }
    await savePatch(patch);
  }

  async function onToggle() {
    if (!status || toggling) return;
    const gen = ++statusGen.current;
    setToggling(true);
    setActionError(null);
    try {
      const next = await request<AutopilotStatusResponse>("/api/opc/autopilot/toggle", {
        method: "POST",
        body: JSON.stringify({ enabled: !status.config.enabled }),
      });
      if (!mounted.current || gen !== statusGen.current) return;
      setStatus(next);
      if (!dirtyNumbers.current) setNumbers(fromConfig(next.config));
      setNotice(next.config.enabled ? "自动演化已开启" : "自动演化已暂停，仅保留手动派发");
      window.dispatchEvent(new CustomEvent("opc:autopilot-updated", { detail: next }));
    } catch (error) {
      if (mounted.current) setActionError(readMessage(error));
    } finally {
      if (mounted.current) setToggling(false);
    }
  }

  async function runTick(dryRun: boolean) {
    const gen = ++statusGen.current;
    setTicking(dryRun ? "dry" : "live");
    setActionError(null);
    try {
      const cycle = await request<AutopilotCycleSummary>("/api/opc/autopilot/tick", {
        method: "POST",
        body: JSON.stringify(dryRun ? { dryRun: true } : {}),
      });
      if (!mounted.current || gen !== statusGen.current) return;
      setNotice(cycleLine(cycle));
      const next = await request<AutopilotStatusResponse>("/api/opc/autopilot");
      if (!mounted.current || gen !== statusGen.current) return;
      setStatus(next);
      if (!dirtyNumbers.current) setNumbers(fromConfig(next.config));
    } catch (error) {
      if (mounted.current) setActionError(readMessage(error));
    } finally {
      if (mounted.current) setTicking(null);
    }
  }

  function buildInput(): { input: UnifiedDispatchSubmitInput } | { error: string } {
    const base: UnifiedDispatchSubmitInput = {
      mode,
      strategy,
      autoCreatePr,
      executionHost,
      dispatchImmediately,
    };
    if (strategy === "pinned") {
      if (!pinnedAgentId) return { error: "请指定要钉住的 Coding Agent" };
      base.pinnedAgentId = pinnedAgentId;
    }

    if (mode === "single") {
      const target = splitProject(project);
      const taskTitle = title.trim();
      const taskDescription = description.trim();
      if (!target.project) return { error: "请填写目标仓库或项目" };
      if (!taskTitle) return { error: "请填写任务标题" };
      if (!taskDescription) return { error: "请填写详细需求" };
      const referenceRepos = referenceRaw
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => {
          const parsed = splitProject(item);
          return {
            name: parsed.project,
            repoPath: parsed.repoPath ?? parsed.project,
            role: "reference" as const,
          };
        });
      return {
        input: {
          ...base,
          project: target.project,
          repoPath: target.repoPath,
          title: taskTitle,
          description: taskDescription,
          verifyCommand: singleVerify.trim() || undefined,
          priority: clampInt(String(priority), 1, 10, 5),
          referenceRepos: referenceRepos.length > 0 ? referenceRepos : undefined,
        },
      };
    }

    if (mode === "multi_repo") {
      const goal = multiGoal.trim();
      const upstream = splitProject(upstreamProject);
      const contract = upstreamDescription.trim();
      if (!goal) return { error: "请填写总协同目标" };
      if (!upstream.project) return { error: "请填写上游底座仓" };
      if (!contract) return { error: "请填写上游改造契约" };
      const partial = downstreams.filter((row) => row.project.trim() || row.description.trim() || row.verifyCommand.trim());
      if (partial.length === 0) return { error: "请至少添加一个下游仓" };
      if (partial.some((row) => !row.project.trim() || !row.description.trim())) {
        return { error: "每个下游仓都要填写项目与适配说明" };
      }
      const downstreamRepos: MultiRepoDownstreamInput[] = partial.map((row) => {
        const parsed = splitProject(row.project);
        return {
          project: parsed.project,
          repoPath: parsed.repoPath,
          description: row.description.trim(),
          verifyCommand: row.verifyCommand.trim() || undefined,
        };
      });
      return {
        input: {
          ...base,
          title: goal.split("\n")[0]?.slice(0, 120) || goal,
          description: goal,
          upstreamProject: upstream.project,
          upstreamRepoPath: upstream.repoPath,
          upstreamDescription: contract,
          upstreamVerifyCommand: upstreamVerify.trim() || undefined,
          downstreamRepos,
        },
      };
    }

    if (mode === "evolution_link") {
      if (!linkId) return { error: "请选择一条吸收边" };
      return {
        input: {
          ...base,
          linkId,
          title: selectedLink ? `${selectedLink.sourceRepoFullName} → ${selectedLink.targetRepoFullName}` : undefined,
          description: selectedLink?.rationale || undefined,
          verifyCommand: linkVerify.trim() || undefined,
        },
      };
    }

    if (!primitiveId) return { error: "请选择架构原语" };
    if (!itemId) return { error: "请选择要收敛的底座项" };
    return {
      input: {
        ...base,
        primitiveId,
        itemId,
        title: selectedItem?.title ?? selectedPrimitive?.title,
        description: selectedItem?.proposedAction || selectedPrimitive?.problemStatement,
      },
    };
  }

  async function runDispatch(kind: "preview" | "submit") {
    const built = buildInput();
    if ("error" in built) {
      setFormError(built.error);
      return;
    }
    setFormError(null);
    setActionError(null);
    setDispatchBusy(kind);
    try {
      if (kind === "preview") {
        const data = await request<UnifiedDispatchPreviewResult>("/api/opc/dispatch/preview", {
          method: "POST",
          body: JSON.stringify(built.input),
        });
        if (!mounted.current) return;
        setReceipt({ kind: "preview", data });
      } else {
        const data = await request<UnifiedDispatchSubmitResult>("/api/opc/dispatch/submit", {
          method: "POST",
          body: JSON.stringify(built.input),
        });
        if (!mounted.current) return;
        setReceipt({ kind: "submit", data });
        setNotice(data.summary || "派发已提交");
        statusGen.current += 1;
      }
    } catch (error) {
      if (mounted.current) setActionError(readMessage(error));
    } finally {
      if (mounted.current) setDispatchBusy(null);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void runDispatch("submit");
  }

  function openPage(event: MouseEvent<HTMLAnchorElement>, page: string) {
    if (!onOpenPage) return;
    event.preventDefault();
    onOpenPage(page);
  }

  function updateDownstream(key: string, patch: Partial<DownstreamDraft>) {
    setDownstreams((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  const stats = status?.evolutionStats;
  const statsReady = Boolean(stats && status?.repoEvolutionAvailable !== false);
  const concurrencyCap = status?.config.maxConcurrentAutopilotRuns ?? 0;

  return (
    <section className="zo-product udh-page" data-testid="unified-dispatch-hub">
      <header className="udh-header">
        {nav ? <div className="udh-nav">{nav}</div> : null}
        <div className="udh-heading">
          <p className="udh-kicker">OPC · Dispatch</p>
          <h1>自动演化与统一派发总控台</h1>
          <p className="udh-lede">一个入口开启演化、派发单仓与多库任务，并看着 Coding Agent 的负载被摊平。</p>
        </div>
      </header>

      {loadError ? <p className="udh-banner is-error" role="alert">{loadError}</p> : null}
      {actionError ? <p className="udh-banner is-error" role="alert">{actionError}</p> : null}
      {notice ? <p className="udh-banner is-ok" role="status">{notice}</p> : null}

      <section className={`udh-master${enabled ? " is-on" : ""}`} data-testid="autopilot-master-card">
        <div className="udh-master-top">
          <div className="udh-switch-row">
            <button
              type="button"
              className={`udh-switch${enabled ? " is-on" : ""}`}
              data-testid="autopilot-master-toggle"
              role="switch"
              aria-checked={enabled}
              aria-label={enabled ? "关闭自动演化" : "开启自动演化"}
              disabled={!status || toggling || loading}
              onClick={() => { void onToggle(); }}
            >
              <span className="udh-switch-knob" />
            </button>
            <div className="udh-status-copy">
              <div className="udh-status-title">
                <span className={`udh-live-dot${enabled ? " is-on" : ""}`} aria-hidden="true" />
                <strong>{enabled ? "自动演化已开启" : "自动演化已暂停（仅手动派发）"}</strong>
              </div>
              <p className="udh-status-meta">
                {enabled ? (
                  <>
                    <span className="udh-mode-tag">{AUTO_SHORT[status?.config.automationMode ?? "mailbox_review"]}</span>
                    <span className="udh-digits">活跃并发 {status?.activeAutopilotRuns ?? 0} / {concurrencyCap}</span>
                  </>
                ) : (
                  <span>流水线停在这一档，下面的单入口派发仍可手动发出。</span>
                )}
                {status?.config.lastTickAt ? <span>上次节拍 {formatTime(status.config.lastTickAt)}</span> : null}
              </p>
            </div>
          </div>
          <div className="udh-actions">
            <button type="button" className="udh-forest" disabled={!status || ticking !== null} onClick={() => { void runTick(false); }}>
              {ticking === "live" ? "正在跑…" : "立即跑一轮"}
            </button>
            <button type="button" disabled={!status || ticking !== null} onClick={() => { void runTick(true); }}>
              {ticking === "dry" ? "演练中…" : "演练 Dry-Run"}
            </button>
            <button
              type="button"
              aria-expanded={strategyOpen}
              onClick={() => setStrategyOpen((open) => !open)}
            >
              {strategyOpen ? "收起策略细项" : "展开策略细项"}
            </button>
          </div>
        </div>

        <div className="udh-kpis">
          <Kpi label="自有仓数" value={statsReady && stats ? String(stats.ownedCount) : "—"} />
          <Kpi label="Star 仓数" value={statsReady && stats ? String(stats.starredCount) : "—"} />
          <Kpi label="待吸收边" value={statsReady && stats ? String(pendingEdges(stats)) : "—"} />
          <Kpi
            label="吸收中→已落地"
            value={statsReady && stats ? `${stats.absorbingLinkCount} → ${stats.absorbedLinkCount}` : "—"}
          />
          <Kpi label="可用 Coding Agent 数" value={eligibleAgents == null ? "—" : String(eligibleAgents)} />
        </div>
        {status && status.repoEvolutionAvailable === false ? (
          <p className="udh-quiet">进化图谱未连接，仓数与吸收边显示为破折号。手动派发不受影响。</p>
        ) : null}

        {strategyOpen && status ? (
          <div className="udh-strategy">
            <div className="udh-strategy-block">
              <span className="udh-label">自动化模式</span>
              <div className="udh-seg" role="radiogroup" aria-label="自动化模式">
                {AUTOMATION_MODES.map((item) => (
                  <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={status.config.automationMode === item}
                    title={REPO_AUTOMATION_MODE_LABELS[item]}
                    disabled={savingConfig}
                    onClick={() => {
                      if (status.config.automationMode !== item) void savePatch({ automationMode: item });
                    }}
                  >
                    {AUTO_SHORT[item]}
                  </button>
                ))}
              </div>
            </div>
            <div className="udh-strategy-block">
              <span className="udh-label">负载均衡默认策略</span>
              <div className="udh-seg" role="radiogroup" aria-label="负载均衡默认策略">
                {STRATEGIES.map((item) => (
                  <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={status.config.loadBalanceStrategy === item}
                    title={LOAD_BALANCE_STRATEGY_LABELS[item]}
                    disabled={savingConfig}
                    onClick={() => {
                      if (status.config.loadBalanceStrategy !== item) void savePatch({ loadBalanceStrategy: item });
                    }}
                  >
                    {STRATEGY_SHORT[item]}
                  </button>
                ))}
              </div>
            </div>
            <div className="udh-checks">
              <Check
                checked={status.config.autoDispatchEnabled}
                disabled={savingConfig}
                label="自动负载均衡派发"
                onChange={(checked) => { void savePatch({ autoDispatchEnabled: checked }); }}
              />
              <Check
                checked={status.config.autoCreatePr}
                disabled={savingConfig}
                label="验证通过自动提 PR"
                onChange={(checked) => { void savePatch({ autoCreatePr: checked }); }}
              />
              <Check
                checked={status.config.autoMultiRepoUnlock}
                disabled={savingConfig}
                label="多仓上游完成自动解锁下游"
                onChange={(checked) => { void savePatch({ autoMultiRepoUnlock: checked }); }}
              />
            </div>
            <div className="udh-numbers">
              <label className="udh-field">
                <span>定时同步间隔（小时）</span>
                <input
                  type="number"
                  min={1}
                  max={168}
                  inputMode="numeric"
                  value={numbers.autoSyncIntervalHours}
                  onChange={(event) => {
                    dirtyNumbers.current = true;
                    setNumbers((prev) => ({ ...prev, autoSyncIntervalHours: event.target.value }));
                  }}
                  onBlur={() => { void commitNumbers(); }}
                />
              </label>
              <label className="udh-field">
                <span>每轮自动深析数</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  inputMode="numeric"
                  value={numbers.autoAnalyzeTopK}
                  onChange={(event) => {
                    dirtyNumbers.current = true;
                    setNumbers((prev) => ({ ...prev, autoAnalyzeTopK: event.target.value }));
                  }}
                  onBlur={() => { void commitNumbers(); }}
                />
              </label>
              <label className="udh-field">
                <span>自动演化并发上限</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  inputMode="numeric"
                  value={numbers.maxConcurrentAutopilotRuns}
                  onChange={(event) => {
                    dirtyNumbers.current = true;
                    setNumbers((prev) => ({ ...prev, maxConcurrentAutopilotRuns: event.target.value }));
                  }}
                  onBlur={() => { void commitNumbers(); }}
                />
              </label>
              <div className="udh-save-row">
                <button type="button" disabled={savingConfig} onClick={() => { void commitNumbers(); }}>
                  {savingConfig ? "保存中…" : "保存数值"}
                </button>
                {saveNote ? <span className="udh-saved" role="status">{saveNote}</span> : null}
              </div>
            </div>
          </div>
        ) : null}
      </section>

      <div className="udh-split">
        <form className="udh-form" data-testid="unified-dispatch-form" onSubmit={onSubmit}>
          <div className="udh-form-head">
            <h2>统一任务派发</h2>
            <p>四种入口，同一套路由、拆分和负载均衡。</p>
          </div>
          <div className="udh-tabs" role="tablist" aria-label="派发模式">
            {DISPATCH_MODES.map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={mode === item}
                onClick={() => setMode(item)}
              >
                {MODE_LABEL[item]}
              </button>
            ))}
          </div>

          <div className="udh-form-body" role="tabpanel">
            {catalogNote ? <p className="udh-quiet">{catalogNote}</p> : null}
            {mode === "single" ? (
              <div className="udh-fields">
                <label className="udh-field">
                  <span>目标仓库 / 项目</span>
                  <input
                    list={listId}
                    value={project}
                    placeholder="owner/repo，或本地路径"
                    spellCheck={false}
                    onChange={(event) => setProject(event.target.value)}
                  />
                </label>
                <label className="udh-field">
                  <span>任务标题</span>
                  <input value={title} onChange={(event) => setTitle(event.target.value)} />
                </label>
                <label className="udh-field">
                  <span>详细需求 / 改造描述</span>
                  <textarea rows={4} value={description} onChange={(event) => setDescription(event.target.value)} />
                </label>
                <div className="udh-grid-2">
                  <label className="udh-field">
                    <span>验收命令</span>
                    <input
                      value={singleVerify}
                      placeholder="可选，例如 npm test"
                      spellCheck={false}
                      onChange={(event) => setSingleVerify(event.target.value)}
                    />
                  </label>
                  <label className="udh-field">
                    <span>优先级 1–10</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={priority}
                      onChange={(event) => setPriority(clampInt(event.target.value, 1, 10, priority))}
                    />
                  </label>
                </div>
                <label className="udh-field">
                  <span>参考仓库</span>
                  <input
                    list={listId}
                    value={referenceRaw}
                    placeholder="可选。本地路径或已知仓，多个用逗号分隔"
                    spellCheck={false}
                    onChange={(event) => setReferenceRaw(event.target.value)}
                  />
                </label>
              </div>
            ) : null}

            {mode === "multi_repo" ? (
              <div className="udh-fields">
                <label className="udh-field">
                  <span>总协同目标</span>
                  <textarea rows={3} value={multiGoal} onChange={(event) => setMultiGoal(event.target.value)} />
                </label>
                <fieldset className="udh-repo-card">
                  <legend>上游底座仓</legend>
                  <label className="udh-field">
                    <span>项目 / 路径</span>
                    <input list={listId} value={upstreamProject} spellCheck={false} onChange={(event) => setUpstreamProject(event.target.value)} />
                  </label>
                  <label className="udh-field">
                    <span>改造契约说明</span>
                    <textarea rows={3} value={upstreamDescription} onChange={(event) => setUpstreamDescription(event.target.value)} />
                  </label>
                  <label className="udh-field">
                    <span>验收命令</span>
                    <input value={upstreamVerify} spellCheck={false} onChange={(event) => setUpstreamVerify(event.target.value)} />
                  </label>
                </fieldset>
                <div className="udh-down-head">
                  <h3>下游适配仓</h3>
                  <button type="button" onClick={() => setDownstreams((rows) => [...rows, makeDownstream()])}>+ 添加下游仓</button>
                </div>
                <div className="udh-down-list">
                  {downstreams.map((row, index) => (
                    <fieldset key={row.key} className="udh-repo-card">
                      <legend>下游仓 {index + 1}</legend>
                      <label className="udh-field">
                        <span>项目 / 路径</span>
                        <input
                          list={listId}
                          value={row.project}
                          spellCheck={false}
                          onChange={(event) => updateDownstream(row.key, { project: event.target.value })}
                        />
                      </label>
                      <label className="udh-field">
                        <span>适配说明</span>
                        <textarea
                          rows={3}
                          value={row.description}
                          onChange={(event) => updateDownstream(row.key, { description: event.target.value })}
                        />
                      </label>
                      <label className="udh-field">
                        <span>验收命令</span>
                        <input
                          value={row.verifyCommand}
                          spellCheck={false}
                          onChange={(event) => updateDownstream(row.key, { verifyCommand: event.target.value })}
                        />
                      </label>
                      <button
                        type="button"
                        className="udh-danger"
                        onClick={() => setDownstreams((rows) => rows.filter((item) => item.key !== row.key))}
                      >
                        删除
                      </button>
                    </fieldset>
                  ))}
                </div>
                <div className="udh-dag" aria-label="自动解锁顺序">
                  <div className="udh-dag-up">
                    <span>上游底座仓</span>
                    <strong className="udh-clip">{upstreamProject.trim() || "未填写"}</strong>
                  </div>
                  <div className="udh-dag-arrow" aria-hidden="true"><span /></div>
                  <ol className="udh-dag-down">
                    {downstreams.filter((row) => row.project.trim()).length === 0 ? (
                      <li className="udh-muted-line">下游仓 1 / 下游仓 2</li>
                    ) : downstreams.filter((row) => row.project.trim()).map((row, index) => (
                      <li key={row.key}>
                        <span>下游仓 {index + 1}</span>
                        <strong className="udh-clip">{row.project.trim()}</strong>
                      </li>
                    ))}
                  </ol>
                </div>
              </div>
            ) : null}

            {mode === "evolution_link" ? (
              <div className="udh-fields">
                <label className="udh-field">
                  <span>吸收边</span>
                  <select value={linkId} onChange={(event) => setLinkId(event.target.value)}>
                    <option value="">选择开源进化图谱中的边</option>
                    {linkId && !links.some((link) => link.id === linkId) ? (
                      <option value={linkId}>已指定吸收边 {linkId}</option>
                    ) : null}
                    {links.map((link) => (
                      <option key={link.id} value={link.id}>
                        {link.sourceRepoFullName} → {link.targetRepoFullName} · {REPO_ABSORPTION_STATUS_LABELS[link.status] ?? link.status} · 匹配度 {matchPct(link.strength)}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedLink ? (
                  <div className="udh-detail">
                    <p className="udh-detail-lead">
                      {selectedLink.sourceRepoFullName} → {selectedLink.targetRepoFullName}
                      <span>{REPO_ABSORPTION_STATUS_LABELS[selectedLink.status] ?? selectedLink.status}</span>
                      <span className="udh-digits">{matchPct(selectedLink.strength)}</span>
                    </p>
                    {selectedLink.rationale ? <p className="udh-prose">{selectedLink.rationale}</p> : null}
                    <h3>模块切入点</h3>
                    {(selectedLink.moduleAnalysis ?? []).length === 0 ? (
                      <p className="udh-empty">这条边还没有模块级切入点。</p>
                    ) : (
                      <ul className="udh-modules">
                        {selectedLink.moduleAnalysis.slice(0, 6).map((item) => (
                          <li key={item.id}>
                            <strong className="udh-clip">{item.sourceModulePath} → {item.targetModulePath}</strong>
                            <span>{item.absorbableMechanism}</span>
                            <em>{item.effort} · {item.risk}</em>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : (
                  <p className="udh-empty">选择一条边后，这里展示源仓到目标仓的模块切入点。</p>
                )}
                <label className="udh-field">
                  <span>覆写验收命令</span>
                  <input
                    value={linkVerify}
                    placeholder="留空则沿用吸收边自身的验收口径"
                    spellCheck={false}
                    onChange={(event) => setLinkVerify(event.target.value)}
                  />
                </label>
              </div>
            ) : null}

            {mode === "consolidation" ? (
              <div className="udh-fields">
                <div className="udh-grid-2">
                  <label className="udh-field">
                    <span>架构原语</span>
                    <select
                      value={primitiveId}
                      onChange={(event) => {
                        setPrimitiveId(event.target.value);
                        setItemId("");
                      }}
                    >
                      <option value="">选择架构原语</option>
                      {primitiveId && !primitives.some((item) => item.id === primitiveId) ? (
                        <option value={primitiveId}>已指定原语 {primitiveId}</option>
                      ) : null}
                      {primitives.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title} · {ARCHITECTURE_PRIMITIVE_STATUS_LABELS[item.status] ?? item.status}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="udh-field">
                    <span>收敛项</span>
                    <select value={itemId} onChange={(event) => setItemId(event.target.value)} disabled={!primitiveId && planItems.length === 0}>
                      <option value="">选择 consolidationPlan 项</option>
                      {itemId && !planItems.some((item) => item.id === itemId) ? (
                        <option value={itemId}>已指定收敛项 {itemId}</option>
                      ) : null}
                      {planItems.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title} · {ARCHITECTURE_CONSOLIDATION_KIND_LABELS[item.kind] ?? item.kind}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {selectedItem ? (
                  <ConsolidationDetail item={selectedItem} />
                ) : (
                  <p className="udh-empty">选定原语和收敛项后，这里列出要拆开的多仓目标。一键派发会拆成跨仓 Epic，并先启动上游仓。</p>
                )}
              </div>
            ) : null}
          </div>

          <datalist id={listId}>
            {suggestions.map((name) => <option key={name} value={name} />)}
          </datalist>

          <div className="udh-dispatch-bar">
            <div className="udh-grid-2">
              <label className="udh-field">
                <span>负载均衡策略</span>
                <select
                  value={strategy}
                  title={LOAD_BALANCE_STRATEGY_LABELS[strategy]}
                  onChange={(event) => setStrategyOverride(event.target.value as LoadBalanceStrategy)}
                >
                  {STRATEGIES.map((item) => (
                    <option key={item} value={item}>{STRATEGY_SHORT[item]}</option>
                  ))}
                </select>
              </label>
              <label className="udh-field">
                <span>执行宿主</span>
                <select value={executionHost} onChange={(event) => setExecutionHost(event.target.value as AgentExecutionHost)}>
                  {HOST_OPTIONS.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
              </label>
            </div>
            {strategy === "pinned" ? (
              <label className="udh-field">
                <span>Coding Agent</span>
                <select value={pinnedAgentId} onChange={(event) => setPinnedAgentId(event.target.value)}>
                  <option value="">选择要钉住的 Agent</option>
                  {(pool?.agents ?? []).map((agent) => (
                    <option key={agent.agentId} value={agent.agentId}>
                      {agent.agentName}{agent.eligible ? "" : " · 当前不可用"}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <div className="udh-checks udh-checks-bar">
              <Check
                checked={autoCreatePr}
                label="验证通过自动创建 PR"
                onChange={(checked) => setAutoCreatePrOverride(checked)}
              />
              <Check
                checked={dispatchImmediately}
                label="立即派发执行"
                onChange={setDispatchImmediately}
              />
            </div>
            {strategyOverride ? (
              <button type="button" className="udh-text" onClick={() => setStrategyOverride(null)}>跟随全局策略</button>
            ) : (
              <p className="udh-quiet">策略跟随全局默认：{STRATEGY_SHORT[strategy]}。</p>
            )}
            <div className="udh-submit-row">
              <button type="button" disabled={dispatchBusy !== null} onClick={() => { void runDispatch("preview"); }}>
                {dispatchBusy === "preview" ? "正在预览…" : "预览路由与拆分"}
              </button>
              <button type="submit" className="udh-accent udh-submit" disabled={dispatchBusy !== null || (strategy === "pinned" && !pinnedAgentId)}>
                {dispatchBusy === "submit" ? "正在派发…" : "⚡ 一键派发并负载均衡开发"}
              </button>
            </div>
            {formError ? <p className="udh-form-error" role="alert">{formError}</p> : null}
          </div>

          {receipt?.kind === "preview" ? <PreviewPanel data={receipt.data} /> : null}
          {receipt?.kind === "submit" ? <SubmitPanel data={receipt.data} onOpenPage={openPage} /> : null}
        </form>

        <aside className="udh-pool" data-testid="agent-load-pool">
          <div className="udh-pool-head">
            <div>
              <h2>Coding Agent 负载池</h2>
              <p className="udh-pool-stats">
                <span>可用 {pool?.eligibleAgents ?? "—"} / 共 {pool?.totalAgents ?? "—"}</span>
                <span>当前活跃并发 {activeRuns}</span>
              </p>
              <p className="udh-recommend">下一次默认推荐：{recommendedName || "暂无"}</p>
            </div>
            <button
              type="button"
              disabled={refreshingPool}
              onClick={() => {
                setRefreshingPool(true);
                void request<AgentPoolSnapshot>(`/api/opc/dispatch/pool?strategy=${encodeURIComponent(strategy)}`)
                  .then((snap) => {
                    if (!mounted.current) return;
                    setPool(snap);
                    setPoolError(null);
                  })
                  .catch((error: unknown) => {
                    if (!mounted.current) return;
                    setPoolError(readMessage(error));
                  })
                  .finally(() => {
                    if (mounted.current) setRefreshingPool(false);
                  });
              }}
            >
              {refreshingPool ? "刷新中…" : "刷新"}
            </button>
          </div>
          {pool?.generatedAt ? <p className="udh-quiet">池快照 {formatTime(pool.generatedAt)} · {STRATEGY_SHORT[pool.strategy] ?? pool.strategy}</p> : null}
          {poolError ? <p className="udh-inline-error">{poolError}</p> : null}
          {loading && !pool ? <p className="udh-empty">正在读取负载池…</p> : null}
          {!loading && (pool?.agents.length ?? 0) === 0 && !poolError ? <p className="udh-empty">负载池里还没有 Coding Agent。</p> : null}
          <div className="udh-agent-list">
            {(pool?.agents ?? []).map((agent) => {
              const badge = agentBadge(agent, recommendedId);
              const excluded = !agent.eligible || agent.cooledDown || agent.status === "disabled";
              return (
                <article key={agent.agentId} className={`udh-agent${agent.agentId === recommendedId ? " is-recommended" : ""}`}>
                  <header>
                    <strong className="udh-clip">{agent.agentName}</strong>
                    <span className={`udh-badge is-${badge.tone}`}>{badge.label}</span>
                  </header>
                  <p className="udh-agent-meta">
                    <span>活跃 {agent.activeRuns}</span>
                    <span className="udh-digits">24h {agent.recentDispatches24h} · {Math.round(agent.recentSharePct)}%</span>
                    <span className="udh-digits">综合 {formatScore(agent.lastScore)}</span>
                  </p>
                  <div className="udh-meter" aria-hidden="true"><span style={{ width: `${clampPct(agent.recentSharePct)}%` }} /></div>
                  {agent.remainingPct == null ? (
                    <p className="udh-quota-label">无限制/本地</p>
                  ) : (
                    <>
                      <p className="udh-quota-label udh-digits">配额余量 {Math.round(agent.remainingPct)}%</p>
                      <div className="udh-meter is-quota" aria-hidden="true"><span style={{ width: `${clampPct(agent.remainingPct)}%` }} /></div>
                    </>
                  )}
                  <ul className="udh-chips">
                    <li>能力分 {formatScore(agent.breakdown.capabilityScore)}</li>
                    <li>配额分 {formatScore(agent.breakdown.quotaHeadroomScore)}</li>
                    <li>临期加分 {formatScore(agent.breakdown.urgencyBonus)}</li>
                    <li>并发扣分 {formatPenalty(agent.breakdown.activeLoadPenalty)}</li>
                    <li>均衡扣分 {formatPenalty(agent.breakdown.fairnessPenalty)}</li>
                  </ul>
                  {excluded ? (
                    <p className="udh-exclude">{agent.excludeReason || (agent.cooledDown ? `冷却至 ${formatTime(agent.cooldownUntil)}` : "当前被排除在推荐之外")}</p>
                  ) : null}
                </article>
              );
            })}
          </div>
        </aside>
      </div>

      <div className="udh-bottom">
        <section className="udh-panel" data-testid="multirepo-workstreams">
          <header className="udh-panel-head">
            <h2>多仓协同进度</h2>
            <p>上游完成后再解锁下游。</p>
          </header>
          {streamError ? <p className="udh-inline-error">{streamError}</p> : null}
          {workstreams.length === 0 && !streamError ? <p className="udh-empty">还没有多仓协同 Epic。</p> : null}
          <div className="udh-ws-list">
            {workstreams.map((stream) => (
              <article key={stream.epicId} className="udh-ws">
                <header>
                  <div>
                    <h3 className="udh-clip">{stream.title}</h3>
                    <p className="udh-quiet">{stream.project} · {statusLabel(stream.status)} · {stream.doneSubtasks}/{stream.totalSubtasks}</p>
                  </div>
                  <strong className="udh-digits">{Math.round(stream.progressPct)}%</strong>
                </header>
                <div className="udh-ws-flow">
                  {stream.upstreamTask ? <TaskPill task={stream.upstreamTask} /> : <span className="udh-pill is-empty">无上游任务</span>}
                  <span className="udh-ws-arrow" aria-hidden="true">→</span>
                  <div className="udh-pill-row">
                    {stream.downstreamTasks.length === 0 ? <span className="udh-pill is-empty">无下游</span> : stream.downstreamTasks.map((task) => (
                      <TaskPill key={task.id} task={task} />
                    ))}
                  </div>
                </div>
                <div className="udh-meter is-progress" aria-hidden="true">
                  <span style={{ width: `${clampPct(stream.progressPct)}%` }} />
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="udh-panel">
          <header className="udh-panel-head">
            <h2>自动演化节拍</h2>
            <p>最近 10 次。</p>
          </header>
          {loading && !status ? <p className="udh-empty">正在读取总控状态…</p> : null}
          {!loading && cycles.length === 0 ? <p className="udh-empty">尚无自动演化节拍。</p> : null}
          <ol className="udh-cycles">
            {cycles.map((cycle) => (
              <li key={cycle.id}>
                <div className="udh-cycle-top">
                  <time dateTime={cycle.startedAt}>{formatTime(cycle.startedAt)}</time>
                  <span>{TRIGGER_LABEL[cycle.triggeredBy]}</span>
                  {cycle.dryRun ? <span className="udh-mini-tag">Dry-Run</span> : null}
                  {!cycle.enabled ? <span className="udh-mini-tag">已暂停</span> : null}
                </div>
                <p className="udh-digits udh-cycle-counts">
                  {cycle.synced ? "已同步" : "未同步"}
                  <span>分析 {cycle.analyzedLinks}</span>
                  <span>派发 {cycle.dispatchedTasks}</span>
                  <span>解锁 {cycle.unlockedDownstreamTasks}</span>
                  <span>已吸收 {cycle.absorbedLinks}</span>
                </p>
                {cycle.skippedReason ? <p className="udh-quiet">{cycle.skippedReason}</p> : null}
                {cycle.notes.length > 0 ? <p className="udh-prose">{cycle.notes.join("；")}</p> : null}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </section>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="udh-kpi">
      <b className="udh-digits">{value}</b>
      <span>{label}</span>
    </div>
  );
}

function Check({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="udh-check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}

function ConsolidationDetail({ item }: { item: ArchitectureConsolidationItem }) {
  return (
    <div className="udh-detail">
      <p className="udh-detail-lead">
        {item.title}
        <span>{ARCHITECTURE_CONSOLIDATION_KIND_LABELS[item.kind] ?? item.kind}</span>
        <span>{item.effort} · {item.risk}</span>
      </p>
      {item.proposedAction ? <p className="udh-prose">{item.proposedAction}</p> : null}
      <h3>涉及仓库</h3>
      <div className="udh-chip-cloud">
        {item.targetOwnedRepos.length === 0 ? <span className="udh-quiet">没有列出目标自有仓</span> : item.targetOwnedRepos.map((repo) => (
          <span key={repo} className="udh-repo-chip">{repo}</span>
        ))}
        {item.referenceStarRepos.map((repo) => (
          <span key={`ref-${repo}`} className="udh-repo-chip is-ref">{repo}</span>
        ))}
      </div>
      <p className="udh-quiet">一键派发会把这项拆成跨仓 Epic DAG，并先启动上游仓。</p>
    </div>
  );
}

function TaskPill({ task }: { task: MultiRepoWorkstreamTaskBrief }) {
  const tone = task.status === "done" || task.status === "published" ? "ok" : task.status === "failed" ? "bad" : "neutral";
  return (
    <span className={`udh-pill is-${tone}`} title={task.title}>
      <em>{ROLE_LABEL[task.role]}</em>
      {task.project}
      <b>{statusLabel(task.status)}</b>
    </span>
  );
}

function PreviewPanel({ data }: { data: UnifiedDispatchPreviewResult }) {
  return (
    <section className="udh-receipt" aria-live="polite">
      <header>
        <h3>路由预览</h3>
        <p>{STRATEGY_SHORT[data.strategy]} · {data.resolvedProject || "未解析项目"}</p>
      </header>
      {data.chosenAgent ? (
        <p className="udh-chosen">
          <strong>{data.chosenAgent.name}</strong>
          <span className="udh-digits">综合 {formatScore(data.chosenAgent.score)}</span>
          <span>{data.chosenAgent.reason}</span>
        </p>
      ) : (
        <p className="udh-empty">这次没有选出可派发的 Coding Agent。</p>
      )}
      <ol className="udh-plan">
        {data.plannedTasks.map((task, index) => (
          <li key={`${task.role}-${task.project}-${index}`}>
            <span className="udh-mini-tag">{ROLE_LABEL[task.role]}</span>
            <strong className="udh-clip">{task.title}</strong>
            <span className="udh-clip">{task.project}</span>
            <span>{task.recommendedAgentName || "待分配"}</span>
            {task.dependsOnIndices.length > 0 ? <em>等待 #{task.dependsOnIndices.map((item) => item + 1).join("、")}</em> : null}
            {task.routingReason ? <small>{task.routingReason}</small> : null}
          </li>
        ))}
      </ol>
      {data.warnings.length > 0 ? (
        <ul className="udh-warnings">
          {data.warnings.map((warning) => <li key={warning}>{warning}</li>)}
        </ul>
      ) : null}
    </section>
  );
}

function SubmitPanel({
  data,
  onOpenPage,
}: {
  data: UnifiedDispatchSubmitResult;
  onOpenPage: (event: MouseEvent<HTMLAnchorElement>, page: string) => void;
}) {
  const firstRun = data.dispatchedRuns[0];
  const factoryHref = firstRun ? `#dark-factory?run=${encodeURIComponent(firstRun.runId)}` : "#dark-factory";
  return (
    <section className="udh-receipt is-done" aria-live="polite">
      <header>
        <h3>派发回执</h3>
        <p>{data.summary}</p>
      </header>
      {data.epicId ? <p className="udh-digits">Epic {data.epicId}</p> : null}
      <p>延迟解锁的下游任务 {data.deferredTaskIds.length}</p>
      {data.dispatchedRuns.length === 0 ? <p className="udh-empty">这次没有立即启动运行。任务已入列，等待上游解锁。</p> : null}
      <ul className="udh-runs">
        {data.dispatchedRuns.map((run) => (
          <li key={run.runId}>
            <strong className="udh-clip">{run.taskTitle}</strong>
            <span className="udh-digits">任务 {run.taskId}</span>
            <span className="udh-digits">Run {run.runId}</span>
            <span>{run.agentName}</span>
          </li>
        ))}
      </ul>
      {data.tasks.length > data.dispatchedRuns.length ? (
        <ul className="udh-task-ids">
          {data.tasks.map((task) => (
            <li key={task.id}><span className="udh-digits">{task.id}</span> {task.title}</li>
          ))}
        </ul>
      ) : null}
      <div className="udh-jumps">
        <a href={factoryHref} onClick={(event) => onOpenPage(event, "dark-factory")}>暗工厂</a>
        <a href="#planning" onClick={(event) => onOpenPage(event, "planning")}>规划</a>
        <a href="#repo-evolution" onClick={(event) => onOpenPage(event, "repo-evolution")}>进化图谱</a>
      </div>
    </section>
  );
}
