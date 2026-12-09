import type { AgentExecutionHost } from "./dark-factory-types.ts";
import type {
  HerdrChildWorkerView,
  HflowDeliverySummary,
  HflowSlotHealthStatus,
  UiVerifyGateSummary,
} from "./hflow-v3-fusion-types.ts";
import type { LoadBalanceStrategy, ReferenceRepoContext } from "./unified-dispatch-types.ts";

/* ============================================================================
 * Shared Execution Pipeline v2 Contracts
 * Used by BOTH backend services (src/server/*) and frontend workbench (web/src/*).
 * ============================================================================ */

export const FORMATION_MODES = [
  "auto",
  "solo",
  "decompose",
  "race",
  "relay",
  "pair",
  "audit",
] as const;
export type FormationMode = (typeof FORMATION_MODES)[number];

export const FORMATION_MODE_LABELS: Record<FormationMode, string> = {
  auto: "自动选择队形",
  solo: "单兵直做（Solo）",
  decompose: "拆解分片（Decompose · hflow）",
  race: "赛马破题（Race）",
  relay: "接力续跑（Relay）",
  pair: "结对攻坚（Pair）",
  audit: "独立审计（Audit）",
};

export const FORMATION_MODE_HINTS: Record<FormationMode, string> = {
  auto: "根据复杂度与文件范围自动选择最合适队形",
  solo: "单文件/轻量改动，单 Worker 直接执行",
  decompose: "契约桩先行，PM Agent 按路径并行拆片给多 Coding Agent",
  race: "同题多 worktree/跨机并行探索，按实测择优合入 Best",
  relay: "长周期任务强制落盘可执行分支与检查点，跨会话无缝接棒",
  pair: "双异构 Agent 围绕同分支高频交替改错与互审，专治瓶颈",
  audit: "独立干净上下文 + 异构模型复跑实测与 diff 核查，产出判决",
};

export const PIPELINE_STAGES = ["todo", "design", "working", "finish"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const PIPELINE_STAGE_LABELS: Record<PipelineStage, string> = {
  todo: "Todo · 待办池",
  design: "Design · 方案设计",
  working: "Working · 执行与把关",
  finish: "Finish · 已交付清场",
};

export const FINISH_LIST_VIEWS = ["completed", "archived"] as const;
export type FinishListView = (typeof FINISH_LIST_VIEWS)[number];

export const FINISH_LIST_VIEW_LABELS: Record<FinishListView, string> = {
  completed: "已完成",
  archived: "已归档",
};

export const WORKING_SUBPHASES = [
  "queued",
  "executing",
  "qa_auditing",
  "fixing",
  "closing",
  "awaiting_pr",
  "blocked",
] as const;
export type WorkingSubphase = (typeof WORKING_SUBPHASES)[number];

export const WORKING_SUBPHASE_LABELS: Record<WorkingSubphase, string> = {
  queued: "排队待启动",
  executing: "队形开发中",
  qa_auditing: "独立审计把关",
  fixing: "打回原地返修",
  closing: "提交与收尾清场",
  awaiting_pr: "已提 PR 待合入",
  blocked: "需人工介入",
};

export const TASK_COMPLEXITIES = ["simple", "medium", "complex"] as const;
export type TaskComplexity = (typeof TASK_COMPLEXITIES)[number];

export const TASK_COMPLEXITY_LABELS: Record<TaskComplexity, string> = {
  simple: "简单（跳过设计）",
  medium: "中等（跳过设计）",
  complex: "复杂（进入 Design）",
};

export const TASK_RISK_TIERS = ["trivial", "low", "medium", "high", "critical"] as const;
export type TaskRiskTier = (typeof TASK_RISK_TIERS)[number];

export const TASK_RISK_TIER_LABELS: Record<TaskRiskTier, string> = {
  trivial: "极简（可跳过审计）",
  low: "低风险（硬验+轻量审计）",
  medium: "中风险（硬验+异构审计）",
  high: "高风险/大改动（全量严审+熔断）",
  critical: "核心关键（双裁判严审+硬门禁）",
};

export const TASK_ORIGIN_SOURCES = [
  "intake_chat",
  "repo_evolution",
  "gtm_agent",
  "source_discovery",
  "system_patrol",
  "manual",
] as const;
export type TaskOriginSource = (typeof TASK_ORIGIN_SOURCES)[number];

export const TASK_ORIGIN_SOURCE_LABELS: Record<TaskOriginSource, string> = {
  intake_chat: "对话确认",
  repo_evolution: "开源演化",
  gtm_agent: "GTM 需求雷达",
  source_discovery: "资料发现",
  system_patrol: "系统巡检",
  manual: "快捷填单",
};

/* ---------- Design Stage Contracts ---------- */

export type DesignStatus = "idle" | "researching" | "grilling" | "await_signoff" | "approved";

export interface DesignQuestionOption {
  label: string;
  description?: string;
}

export interface DesignQuestionItem {
  id: string;
  prompt: string;
  context?: string;
  options: DesignQuestionOption[];
  recommendedLabel?: string | null;
  answer?: string | null;
  answeredAt?: string | null;
  answeredVia?: "web" | "plannotator" | null;
}

export interface DesignArtifactState {
  status: DesignStatus;
  designDocPath: string | null;
  designMarkdown: string | null;
  summary: string | null;
  questions: DesignQuestionItem[];
  plannotatorThreadId: string | null;
  plannotatorUrl: string | null;
  researchRunner?: string | null;
  startedAt: string | null;
  approvedAt: string | null;
  updatedAt: string | null;
}

/* ---------- hflow v2 Execution / QA / Closeout Contracts ---------- */

export interface QaAuditState {
  riskTier: TaskRiskTier;
  skipAudit: boolean;
  round: number;
  maxRounds: number;
  escalations: string[];
  lastVerdict: "pass" | "reject" | "error" | null;
  lastSummary: string | null;
  verifyPassed: boolean | null;
  verifyOutputTail?: string | null;
  auditAgent: string | null;
  defects?: string[];
  updatedAt: string | null;
}

export type CloseoutPolicyMode = "auto_merge" | "open_pr";

export interface CloseoutState {
  policy: CloseoutPolicyMode;
  status: "pending" | "committed" | "merged" | "pr_open" | "cleaned" | "failed";
  commitSha: string | null;
  targetBranch: string | null;
  workBranch: string | null;
  prUrl: string | null;
  cleanedWorktrees: boolean;
  cleanedBranches: boolean;
  cleanedTempDirs: boolean;
  cleanedTerminals: boolean;
  summary: string | null;
  completedAt: string | null;
}

export interface HflowWorkerSnapshot {
  name: string;
  role: "driver" | "navigator" | "racer" | "shard" | "relay" | "auditor" | "solo";
  runner: string;
  host: string;
  status: string;
  branch?: string | null;
  changedFiles?: number;
  terminal?: string | null;
  updatedAt?: string | null;
}

export interface HflowExecutionSnapshot {
  batchId: string | null;
  mode: FormationMode;
  resolvedMode?: Exclude<FormationMode, "auto"> | null;
  subphase: WorkingSubphase;
  activeNodes: string[];
  gitHubRemote?: string | null;
  workers: HflowWorkerSnapshot[];
  qa: QaAuditState;
  closeout: CloseoutState | null;
  logTail?: string[];
  lastError?: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  runId?: string | null;
}

export interface HflowGraphNode {
  id: string;
  kind: "run" | "batch" | "task" | "attempt" | "snapshot" | "selection" | "checkpoint" | "verdict" | "comparison" | string;
  owner: string | null;
  label: string;
  status: string;
  data: Record<string, unknown>;
}

export interface HflowGraphEdge {
  id: string;
  kind: "continues" | "depends_on" | "from_base" | "candidate_result" | "produces" | "consumes" | "audits" | "compares" | "mention" | string;
  from: string;
  to: string;
  data?: Record<string, unknown> | null;
}

export interface HflowGraphLiveTerminal {
  address: string;
  status: string;
  pane_id?: string;
  tab_id?: string;
}

export interface HflowGraphSnapshot {
  schema_version: 1;
  scope: { kind: "run" | "batch" | "repo" | string; id: string };
  revision: string;
  unchanged?: boolean;
  event_cursors: Record<string, number>;
  nodes: HflowGraphNode[];
  edges: HflowGraphEdge[];
  live?: {
    status: "ok" | "unavailable" | string;
    observed_at: string;
    terminals: Record<string, HflowGraphLiveTerminal>;
  } | null;
}

export interface HflowGraphResponse {
  available: boolean;
  source: "cli" | "viz_cache" | "unavailable";
  snapshot: HflowGraphSnapshot | null;
  error?: string | null;
}

/**
 * Exact JSON spec passed from OPC OS -> `hflow v2` via `--spec-file`.
 */
export interface ExecutionSpec {
  version: "2.0";
  taskId: string;
  project: string;
  repoPath: string;
  title: string;
  description: string;
  formation: FormationMode;
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
  verifyCommand: string;
  designDocPath: string | null;
  referenceRepos: ReferenceRepoContext[];
  qaPolicy: {
    skipAudit: boolean;
    maxFixRounds: number;
    enableAutoEscalation: boolean;
    maxDurationSecs: number;
    maxCostUsd: number;
  };
  closeoutPolicy: {
    mode: CloseoutPolicyMode;
    autoPush: boolean;
    protectedRepo: boolean;
    cleanupAll: boolean;
  };
  fleet: {
    targetHost: string;
    preferredNodes: string[];
    gitHubHost: string;
    loadBalanceStrategy: LoadBalanceStrategy;
    pinnedRunner?: string | null;
  };
}

export const HERDR_ISOLATION_MODES = ["auto", "shared", "worktree"] as const;
export type HerdrIsolationMode = (typeof HERDR_ISOLATION_MODES)[number];

export const HERDR_ISOLATION_LABELS: Record<HerdrIsolationMode, string> = {
  auto: "自动（默认）",
  shared: "shared（当前工作树）",
  worktree: "worktree（独立分支隔离）",
};

export const HERDR_CLOSEOUT_MODES = ["auto", "auto_merge", "auto_push", "open_pr", "plan_only"] as const;
export type HerdrCloseoutMode = (typeof HERDR_CLOSEOUT_MODES)[number];

export const HERDR_CLOSEOUT_LABELS: Record<HerdrCloseoutMode, string> = {
  auto: "跟随交付策略（默认）",
  auto_merge: "验收后自动合并到本地分支",
  auto_push: "验收后自动合并并 push",
  open_pr: "独立分支提交并提 PR",
  plan_only: "仅出收尾计划（人工确认）",
};

export const DELIVERY_CLOSEOUT_MODES = ["auto_merge", "auto_merge_push", "open_pr", "manual"] as const;
export type DeliveryCloseoutMode = (typeof DELIVERY_CLOSEOUT_MODES)[number];

export const DELIVERY_CLOSEOUT_LABELS: Record<DeliveryCloseoutMode, string> = {
  auto_merge: "保障正确后自动合并（本地分支）",
  auto_merge_push: "保障正确后自动合并并 push",
  open_pr: "自动独立分支提 PR（人工合入）",
  manual: "仅出收尾计划（人工确认 --apply）",
};

export const REPO_CLOSEOUT_OVERRIDES = ["inherit", ...DELIVERY_CLOSEOUT_MODES] as const;
export type RepoCloseoutOverride = (typeof REPO_CLOSEOUT_OVERRIDES)[number];

export const REPO_CLOSEOUT_OVERRIDE_LABELS: Record<RepoCloseoutOverride, string> = {
  inherit: "跟随全局策略",
  auto_merge: "自动合并（本地）",
  auto_merge_push: "自动合并 + push",
  open_pr: "受保护仓 · 提 PR",
  manual: "仅出计划（人工）",
};

export const DELIVERY_QUALITY_GATES = ["verify_and_audit", "verify_only"] as const;
export type DeliveryQualityGate = (typeof DELIVERY_QUALITY_GATES)[number];

export const DELIVERY_QUALITY_GATE_LABELS: Record<DeliveryQualityGate, string> = {
  verify_and_audit: "硬验收 + 异构审计双把关（推荐）",
  verify_only: "硬验收全绿 + 无越界冲突即放行",
};

export const REPO_QUALITY_GATE_OVERRIDES = ["inherit", ...DELIVERY_QUALITY_GATES] as const;
export type RepoQualityGateOverride = (typeof REPO_QUALITY_GATE_OVERRIDES)[number];

export interface PipelineDeliverySettings {
  defaultCloseoutMode: DeliveryCloseoutMode;
  qualityGate: DeliveryQualityGate;
  defaultExecutorId?: string | null;
  autoSyncFinish: boolean;
  autoFallbackApply: boolean;
  fallbackAuditOnError: boolean;
  autoCleanupHerdrTab: boolean;
  updatedAt: string;
}

export interface EffectiveDeliveryPolicy {
  closeoutMode: DeliveryCloseoutMode;
  qualityGate: DeliveryQualityGate;
  protectedRepo: boolean;
  autoPush: boolean;
  defaultHost: string;
  defaultVerifyCommand: string | null;
  autoSyncFinish: boolean;
  autoFallbackApply: boolean;
  fallbackAuditOnError: boolean;
  autoCleanupHerdrTab: boolean;
  source: "global" | "repo" | "task";
}

/** The drawer previews the same closeout decision that the dispatch service executes. */
export function resolveCloseoutRules(
  settings: Pick<PipelineDeliverySettings, "defaultCloseoutMode" | "qualityGate"> | undefined,
  repo: { closeoutMode?: RepoCloseoutOverride; qualityGate?: RepoQualityGateOverride; protectedRepo: boolean; autoPush: boolean } | null | undefined,
  taskMode?: HerdrCloseoutMode | null,
) {
  let closeoutMode = settings?.defaultCloseoutMode ?? "auto_merge";
  let source: EffectiveDeliveryPolicy["source"] = "global";
  if (repo?.closeoutMode && repo.closeoutMode !== "inherit") {
    closeoutMode = repo.closeoutMode;
    source = "repo";
  } else if (repo?.protectedRepo) {
    closeoutMode = "open_pr";
    source = "repo";
  } else if (repo?.autoPush && closeoutMode === "auto_merge") {
    closeoutMode = "auto_merge_push";
    source = "repo";
  }
  if (taskMode && taskMode !== "auto") {
    const modes = { auto_merge: "auto_merge", auto_push: "auto_merge_push", open_pr: "open_pr", plan_only: "manual" } as const;
    closeoutMode = modes[taskMode];
    source = "task";
  }
  const qualityGate = repo?.qualityGate && repo.qualityGate !== "inherit"
    ? repo.qualityGate : settings?.qualityGate ?? "verify_and_audit";
  return {
    closeoutMode,
    qualityGate,
    protectedRepo: closeoutMode === "open_pr" || (source !== "task" && Boolean(repo?.protectedRepo)),
    autoPush: closeoutMode === "auto_merge_push" || (closeoutMode !== "manual" && Boolean(repo?.autoPush)),
    source,
  };
}

export function directVerifyCommand(flowVerify?: string | null, taskVerify?: string | null, repoVerify?: string | null) {
  return flowVerify?.trim() || taskVerify?.trim() || repoVerify?.trim() || "";
}

export const DIRECT_CALLBACK_EVENTS = [
  "started",
  "progress",
  "verify_passed",
  "verify_failed",
  "audit_passed",
  "audit_failed",
  "awaiting_closeout",
  "pr_open",
  "merged",
  "completed",
  "failed",
  "process_exited",
] as const;
export type DirectCallbackEvent = (typeof DIRECT_CALLBACK_EVENTS)[number];

export interface DirectCallbackEventRecord {
  event: DirectCallbackEvent;
  source: "agent_hook" | "shell_trap" | "bot_hook" | "reconciler";
  phase?: string | null;
  summary?: string | null;
  commitSha?: string | null;
  branch?: string | null;
  prUrl?: string | null;
  runId?: string | null;
  exitCode?: number | null;
  at: string;
}

export interface DirectDispatchDeliveryInfo {
  state: "in_progress" | "awaiting_closeout" | "merged" | "pr_open" | "verify_failed";
  phase?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  branch?: string | null;
  commitSha?: string | null;
  commitSubject?: string | null;
  prUrl?: string | null;
  pendingRunId?: string | null;
  activeRunId?: string | null;
  dirtyFiles?: string[];
  verifyPassed?: boolean | null;
  verifyOutput?: string | null;
  auditVerdict?: string | null;
  summary?: string | null;
  deliveryEngine?: HflowDeliverySummary | null;
  uiVerify?: UiVerifyGateSummary | null;
  checkedAt: string;
}

export type PipelineExecutorKind = "coding_agent" | "bot";

export interface PipelineExecutorOption {
  id: string;
  kind: PipelineExecutorKind;
  name: string;
  command?: string | null;
  binPath?: string | null;
  botId?: string | null;
  description?: string;
  trustStrategy?: string;
  launchMode?: "interactive_trusted" | "print_session";
  available: boolean;
  slot?: string | null;
  modelId?: string | null;
  modelFamily?: string | null;
  quotaBucket?: string | null;
  pinned?: boolean;
  reliability?: number | null;
  degraded?: boolean;
  healthStatus?: HflowSlotHealthStatus;
  blockedReason?: string | null;
  extraArgs?: string[];
}

/**
 * Optional herdr-flow parameters. Every field is optional; empty/omitted means
 * let the chosen coding-agent or Bot decide automatically in Herdr.
 */
export interface HerdrFlowDispatchParams {
  mode?: FormationMode;
  isolation?: HerdrIsolationMode;
  closeout?: HerdrCloseoutMode;
  host?: string;
  verify?: string;
  paths?: string;
  cwd?: string;
  skipAudit?: boolean;
  maxFixRounds?: number;
}

export interface DirectHerdrDispatchRecord {
  channel: "herdr_coding_agent" | "agent_home_bot";
  executorId: string;
  executorName: string;
  repoPath: string;
  herdrTerminal?: string | null;
  herdrSpaceId?: string | null;
  herdrSpaceName?: string | null;
  herdrTabId?: string | null;
  herdrTabCleaned?: boolean;
  herdrTabCleanedAt?: string | null;
  newWorkspace?: boolean;
  cliSessionId?: string | null;
  launchAdapterMode?: "interactive_trusted" | "print_session";
  botId?: string | null;
  botTaskId?: string | null;
  promptPreview?: string;
  herdrFlowParams?: HerdrFlowDispatchParams;
  baseSha?: string | null;
  baseBranch?: string | null;
  baseDirtyFiles?: string[];
  callbackTokenHash?: string | null;
  callbackUrl?: string | null;
  callbackEvents?: DirectCallbackEventRecord[];
  activeRunId?: string | null;
  deliveryPolicy?: EffectiveDeliveryPolicy | null;
  delivery?: DirectDispatchDeliveryInfo | null;
  queueHost?: string | null;
  queuedAt?: string | null;
  queuePosition?: number | null;
  queueLimit?: number | null;
  status: "queued" | "dispatched" | "running" | "done" | "blocked" | "failed" | "stopped";
  lastScreen?: string | null;
  dispatchedAt: string;
  updatedAt: string;
}

export function herdrWorkspaceKey(dispatch: DirectHerdrDispatchRecord): string {
  return JSON.stringify([dispatch.dispatchedAt, dispatch.herdrTabId, dispatch.herdrTerminal]);
}

export interface HerdrWorkspacePresence {
  tab: "open" | "closed" | "unknown";
  process: "live" | "ended" | "unknown";
  spaceId: string | null;
  spaceName: string | null;
  checkedAt: string;
  rawStatus?: string | null;
  hidden?: boolean;
  activeRunId?: string | null;
  childWorkers?: HerdrChildWorkerView[];
}

export type PastHerdrWorkspace = Pick<DirectHerdrDispatchRecord,
  "dispatchedAt" | "executorName" | "repoPath" | "herdrSpaceName" | "herdrTerminal" | "lastScreen" | "status"
>;

export const DEFAULT_MACHINE_CONCURRENCY_LIMIT = 6;
export const MIN_MACHINE_CONCURRENCY_LIMIT = 1;
export const MAX_MACHINE_CONCURRENCY_LIMIT = 32;

export interface PipelineConcurrencySettings {
  defaultMaxConcurrent: number;
  perMachineLimits: Record<string, number>;
  updatedAt: string;
}

export interface PipelineConcurrencyPatch {
  defaultMaxConcurrent?: number;
  /** Map of host alias -> integer limit (1..32), or null/0 to remove custom override and fall back to defaultMaxConcurrent. */
  perMachineLimits?: Record<string, number | null>;
}

export interface MachineConcurrencySlotInfo {
  machine: string;
  limit: number;
  activeCount: number;
  activeDirectCount?: number;
  activeHflowWorkerCount?: number;
  queuedCount: number;
  availableSlots: number;
  isCustomLimit: boolean;
}

export interface PipelineConcurrencySnapshot {
  settings: PipelineConcurrencySettings;
  totalActive: number;
  totalQueued: number;
  machines: MachineConcurrencySlotInfo[];
}

export type RepoMatchSource = "explicit" | "project_exact" | "content_match" | "fallback";

export interface ResolvedRepoCandidate {
  name: string;
  repoPath: string;
  remoteSlug?: string | null;
  score: number;
  matchedTerms: string[];
  reason: string;
}

export interface AvailableRepoOption {
  name: string;
  repoPath: string;
  remoteSlug?: string | null;
  description?: string;
  isFallback?: boolean;
}

export interface TaskRepoResolution {
  repoPath: string | null;
  repoName: string | null;
  source: RepoMatchSource;
  reason: string;
  matchedTerms: string[];
  candidates: ResolvedRepoCandidate[];
}

export interface ReviseTaskRequest {
  instruction?: string;
  targetProject?: string | null;
  targetRepoPath?: string | null;
  mode?: "agent_home" | "local_cli";
}

export interface ReviseTaskResult {
  ok: true;
  task: Record<string, unknown>;
  stage: PipelineStage;
  providerUsed: "agent_home" | "local_pm_cli" | "heuristic";
  botName: string;
  fallbackReason?: string | null;
  summary: string;
  changes: {
    projectChanged: boolean;
    titleChanged: boolean;
    descriptionChanged: boolean;
    cwdChanged: boolean;
  };
}

export interface TaskPipelineMetadata {
  originSource: TaskOriginSource;
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
  formation: FormationMode;
  targetHost: string;
  autoAdvanceEligible: boolean;
  focusGateStatus?: "allowed" | "deferred" | "none";
  focusGateReason?: string | null;
  protectedRepo?: boolean;
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  directDispatch?: DirectHerdrDispatchRecord | null;
  /** Current observation, populated only when projecting the board. */
  workspacePresence?: HerdrWorkspacePresence;
  previousWorkspaces?: PastHerdrWorkspace[];
  resolvedRepoPath?: string | null;
  repoMatchSource?: RepoMatchSource | null;
  repoMatchReason?: string | null;
  repoCandidates?: ResolvedRepoCandidate[];
  archivedAt?: string | null;
  archivedFromStatus?: "done" | "published" | null;
  design?: DesignArtifactState | null;
  execution?: HflowExecutionSnapshot | null;
  gtmSource?: {
    kind: "signal" | "diagnostic_fix" | "readme_audit" | "geo_audit" | "experiment";
    externalId: string;
    productSlug: string;
    score?: number | null;
    sourceUrl?: string | null;
    focusTier?: string | null;
  } | null;
}

/* ---------- Conversational Single Entry (IntakeProvider) ---------- */

export type IntakeProviderKind = "agent_home" | "local_pm_cli";

export interface IntakeProposal {
  project: string;
  repoPath?: string | null;
  title: string;
  description: string;
  verifyCommand?: string;
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
  formation: FormationMode;
  targetHost?: string;
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  referenceRepos?: string[];
  skipAudit?: boolean;
  reasoning?: string;
}

export interface IntakeTurn {
  id: string;
  text: string;
  reply: string;
  status: "pending" | "answered" | "failed";
  providerUsed: IntakeProviderKind;
  botName: string;
  fallbackReason?: string | null;
  error: string;
  proposal: IntakeProposal | null;
  taskId: string | null;
  stageAfterConfirm?: PipelineStage | null;
  createdAt: string;
}

export interface IntakeSessionView {
  sessionKey: string;
  activeProvider: IntakeProviderKind;
  preferredProvider: IntakeProviderKind;
  agentHomeAvailable: boolean;
  localPmCliAvailable: boolean;
  knownProjectsCount: number;
  turns: IntakeTurn[];
}

export interface IntakeSendInput {
  sessionKey?: string;
  id: string;
  text: string;
  preferredProvider?: IntakeProviderKind;
  projectHint?: string;
}

export interface IntakeCliCreatedTask {
  taskId: string;
  project: string;
  title: string;
  stage: PipelineStage;
  createdAt: string;
}

export interface IntakeCliSessionView {
  id: string;
  status: "running" | "closed" | "failed";
  executorId: string;
  executorName: string;
  project: string | null;
  repoPath: string;
  herdrTerminal: string | null;
  herdrSpaceId: string | null;
  herdrSpaceName: string | null;
  herdrTabId: string | null;
  cleanedTab: boolean;
  promptPreview: string;
  createdTasks: IntakeCliCreatedTask[];
  createdAt: string;
  updatedAt: string;
}

export interface IntakeConfirmInput {
  sessionKey?: string;
  turnId: string;
  overrides?: Partial<IntakeProposal>;
  autoStart?: boolean;
  executionHost?: AgentExecutionHost;
  strategy?: LoadBalanceStrategy;
}

export type IntakeSubmitMode = "agent_home" | "local_cli" | "direct";

export interface IntakeSubmitInput {
  text: string;
  projectHint?: string;
  mode?: IntakeSubmitMode;
  executorId?: string | null;
  priority?: number;
}

export interface IntakeJobCreatedTask {
  taskId: string;
  project: string;
  title: string;
  stage: PipelineStage;
  priority: number;
  formation: FormationMode;
}

export interface IntakeJobView {
  id: string;
  mode: IntakeSubmitMode;
  status: "analyzing" | "done" | "failed";
  text: string;
  projectHint: string | null;
  executorId: string | null;
  providerUsed: IntakeProviderKind | "direct";
  botName: string;
  fallbackReason: string | null;
  summary: string;
  error: string;
  createdTasks: IntakeJobCreatedTask[];
  createdAt: string;
  updatedAt: string;
}

export interface IntakeJobsListView {
  agentHomeAvailable: boolean;
  localPmCliAvailable: boolean;
  jobs: IntakeJobView[];
}

/* ---------- Demand-Side Discovery (@opc/gtm-agent) ---------- */

export interface GtmDiscoveryItem {
  kind: "signal" | "diagnostic_fix" | "readme_audit" | "geo_audit" | "experiment";
  externalId: string;
  productSlug: string;
  productName: string;
  repoUrl?: string | null;
  title: string;
  description: string;
  verifyCommand?: string;
  priority: number;
  confidenceScore: number;
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
  recommendedFormation: FormationMode;
  sourceUrl?: string | null;
  focusTier?: string | null;
  focusAllowedForAutoAdvance: boolean;
  focusReason?: string | null;
}

export interface GtmDiscoverySyncResult {
  ok: boolean;
  source: "pull" | "push";
  gtmAgentUrl: string | null;
  reachable: boolean;
  scannedCount: number;
  createdTaskIds: string[];
  dedupedCount: number;
  skippedDraftsCount: number;
  autoAdvancedTaskIds: string[];
  deferredByFocusGateIds: string[];
  warnings: string[];
  syncedAt: string;
}

/* ---------- Fleet Node View ---------- */

export interface FleetNodeSummary {
  id: string;
  hostAlias: string;
  ip: string | null;
  os: string | null;
  online: boolean;
  isLocal: boolean;
  executorKind: "herdr" | "ssh_tmux";
  load1: number | null;
  ncpu: number | null;
  memFreeMb: number | null;
  gpus: Array<{ name: string; utilPct: number | null }>;
  availableClis: string[];
  activeHflowJobs: number;
  gitHubReady?: boolean;
}

/* ---------- Pure Stage Mapping Helpers ---------- */

export function isArchivedTaskStatus(status: string): boolean {
  return (status || "").trim().toLowerCase() === "archived";
}

export function isCompletedFinishStatus(status: string): boolean {
  const s = (status || "").trim().toLowerCase();
  return s === "done" || s === "published";
}

/**
 * Maps a PlanningTask status into one of the 4 workbench columns.
 * Note: "archived" belongs to the finish column's dedicated archived view;
 * callers projecting the ordinary completed list MUST separate archived tasks
 * via `isArchivedTaskStatus(status)` so archived items are never shown as
 * ordinary completed tasks.
 */
export function mapTaskStatusToPipelineStage(
  status: string,
  metadata?: Record<string, unknown> | null,
): PipelineStage {
  const s = (status || "todo").toLowerCase();
  if (s === "done" || s === "published" || s === "archived") return "finish";
  if (s === "designing") return "design";
  if (
    s === "assigned" ||
    s === "in_progress" ||
    s === "pr_open" ||
    s === "review" ||
    s === "failed"
  ) {
    return "working";
  }
  const design =
    metadata && typeof metadata.design === "object" && metadata.design !== null
      ? (metadata.design as Record<string, unknown>)
      : null;
  if (
    design &&
    typeof design.status === "string" &&
    ["researching", "grilling", "await_signoff"].includes(design.status)
  ) {
    return "design";
  }
  return "todo";
}

export function extractTaskPipelineMetadata(
  metadata?: Record<string, unknown> | null,
  sourceRef?: string | null,
): TaskPipelineMetadata {
  const m = metadata && typeof metadata === "object" ? metadata : {};
  const rawPipe =
    m.pipeline && typeof m.pipeline === "object" && !Array.isArray(m.pipeline)
      ? (m.pipeline as Record<string, unknown>)
      : m;

  const src = (sourceRef ?? "").trim();
  let inferredOrigin: TaskOriginSource = "manual";
  if (src.startsWith("intake:") || src.startsWith("planning-chat:")) inferredOrigin = "intake_chat";
  else if (src.startsWith("gtm:")) inferredOrigin = "gtm_agent";
  else if (src.startsWith("repo-evolution:") || src.startsWith("evolution-link:")) inferredOrigin = "repo_evolution";
  else if (src.startsWith("discovery/") || src.startsWith("source-discovery:")) inferredOrigin = "source_discovery";
  else if (src.startsWith("patrol:") || src.startsWith("signal:")) inferredOrigin = "system_patrol";

  const originSource = TASK_ORIGIN_SOURCES.includes(rawPipe.originSource as TaskOriginSource)
    ? (rawPipe.originSource as TaskOriginSource)
    : inferredOrigin;
  const complexity = TASK_COMPLEXITIES.includes(rawPipe.complexity as TaskComplexity)
    ? (rawPipe.complexity as TaskComplexity)
    : "medium";
  const riskTier = TASK_RISK_TIERS.includes(rawPipe.riskTier as TaskRiskTier)
    ? (rawPipe.riskTier as TaskRiskTier)
    : complexity === "complex"
      ? "high"
      : complexity === "simple"
        ? "low"
        : "medium";
  const formation = FORMATION_MODES.includes(rawPipe.formation as FormationMode)
    ? (rawPipe.formation as FormationMode)
    : "auto";

  const design =
    (m.design ?? rawPipe.design) && typeof (m.design ?? rawPipe.design) === "object"
      ? ((m.design ?? rawPipe.design) as DesignArtifactState)
      : null;
  const execution =
    (m.execution ?? rawPipe.execution) && typeof (m.execution ?? rawPipe.execution) === "object"
      ? ((m.execution ?? rawPipe.execution) as HflowExecutionSnapshot)
      : null;
  const gtmSource =
    (m.gtmSource ?? rawPipe.gtmSource) && typeof (m.gtmSource ?? rawPipe.gtmSource) === "object"
      ? ((m.gtmSource ?? rawPipe.gtmSource) as TaskPipelineMetadata["gtmSource"])
      : null;

  const directDispatch =
    (m.directDispatch ?? rawPipe.directDispatch) && typeof (m.directDispatch ?? rawPipe.directDispatch) === "object"
      ? ((m.directDispatch ?? rawPipe.directDispatch) as DirectHerdrDispatchRecord)
      : null;
  const herdrFlow =
    rawPipe.herdrFlow && typeof rawPipe.herdrFlow === "object" && !Array.isArray(rawPipe.herdrFlow)
      ? (rawPipe.herdrFlow as HerdrFlowDispatchParams)
      : null;
  const executorId =
    typeof rawPipe.executorId === "string" && rawPipe.executorId.trim() ? rawPipe.executorId.trim() : null;
  const archivedAt =
    typeof rawPipe.archivedAt === "string" && rawPipe.archivedAt.trim()
      ? rawPipe.archivedAt.trim()
      : typeof m.archivedAt === "string" && m.archivedAt.trim()
        ? m.archivedAt.trim()
        : null;
  const rawArchivedFrom = rawPipe.archivedFromStatus ?? m.archivedFromStatus;
  const archivedFromStatus =
    rawArchivedFrom === "done" || rawArchivedFrom === "published"
      ? rawArchivedFrom
      : null;

  return {
    originSource,
    complexity,
    riskTier,
    formation,
    targetHost: typeof rawPipe.targetHost === "string" && rawPipe.targetHost.trim() ? rawPipe.targetHost.trim() : "auto",
    autoAdvanceEligible: Boolean(rawPipe.autoAdvanceEligible),
    focusGateStatus:
      rawPipe.focusGateStatus === "allowed" || rawPipe.focusGateStatus === "deferred"
        ? rawPipe.focusGateStatus
        : "none",
    focusGateReason: typeof rawPipe.focusGateReason === "string" ? rawPipe.focusGateReason : null,
    protectedRepo: Boolean(rawPipe.protectedRepo),
    executorId,
    herdrFlow,
    directDispatch,
    previousWorkspaces: Array.isArray(rawPipe.previousWorkspaces)
      ? rawPipe.previousWorkspaces.filter((row): row is PastHerdrWorkspace => Boolean(row && typeof row.dispatchedAt === "string" && typeof row.executorName === "string"))
      : undefined,
    archivedAt,
    archivedFromStatus,
    design,
    execution,
    gtmSource,
  };
}
