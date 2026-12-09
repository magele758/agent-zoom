/**
 * Control-plane coordinator for the 4-stage Kanban
 * (todo / design / working / finish), dual-source admission,
 * repo closeout policy, and the unified board projection.
 */
import { basename } from "node:path";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MACHINE_CONCURRENCY_LIMIT,
  DELIVERY_CLOSEOUT_MODES,
  DELIVERY_QUALITY_GATES,
  FORMATION_MODES,
  MAX_MACHINE_CONCURRENCY_LIMIT,
  MIN_MACHINE_CONCURRENCY_LIMIT,
  PIPELINE_STAGES,
  REPO_CLOSEOUT_OVERRIDES,
  REPO_QUALITY_GATE_OVERRIDES,
  TASK_COMPLEXITIES,
  TASK_ORIGIN_SOURCES,
  TASK_RISK_TIERS,
  extractTaskPipelineMetadata,
  isArchivedTaskStatus,
  isCompletedFinishStatus,
  mapTaskStatusToPipelineStage,
  resolveCloseoutRules,
  type AvailableRepoOption,
  type CloseoutPolicyMode,
  type CloseoutState,
  type DeliveryCloseoutMode,
  type DeliveryQualityGate,
  type EffectiveDeliveryPolicy,
  type FormationMode,
  type HerdrCloseoutMode,
  type HerdrFlowDispatchParams,
  type HflowExecutionSnapshot,
  type PipelineConcurrencyPatch,
  type PipelineConcurrencySettings,
  type PipelineConcurrencySnapshot,
  type PipelineDeliverySettings,
  type PipelineExecutorOption,
  type PipelineStage,
  type QaAuditState,
  type RepoCloseoutOverride,
  type RepoQualityGateOverride,
  type ReviseTaskRequest,
  type ReviseTaskResult,
  type TaskComplexity,
  type TaskOriginSource,
  type TaskPipelineMetadata,
  type TaskRepoResolution,
  type TaskRiskTier,
  type FleetNodeSummary,
} from "../execution-pipeline-types.ts";
import {
  CentralTaskIngestSchema,
  type CentralTaskIngestResult,
} from "../hflow-v3-fusion-types.ts";
import type { QueueLoadFeederStatusView } from "../queue-load-feeder-types.ts";
import type { PlanningTask } from "../task-planning-types.ts";
import type { WorkspaceLookup } from "./herdr-workspaces.ts";
import type { ReferenceRepoContext } from "../unified-dispatch-types.ts";
import {
  listScheduledDirectDispatches,
  normalizeDispatchMachine,
  sanitizeHerdrFlowParams,
  type ExecutorScanResult,
} from "./herdr-direct-dispatch.ts";
import { normalizeCanonicalHostAlias } from "./hflow-v3-ledger.ts";
import { isUmbrellaProjectName } from "./task-repo-matcher.ts";
import { ApiError } from "./logic.ts";
import {
  checkPpengCapabilityGate,
  isPpengDegradedVerdict,
  ppengTaskTarget,
  type EvaluatePpengGateOptions,
  type PpengGateEvaluator,
} from "./ppeng-eval-gate.ts";
import { submitAuth } from "./workflow/http.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

const FINISH_CAP = 40;
const HOST_MAX = 120;
const PR_URL_MAX = 500;
const SUMMARY_MAX = 4000;
const DEFAULT_MAX_FIX_ROUNDS = 3;

const GTM_SOURCE_KINDS = ["signal", "diagnostic_fix", "readme_audit", "geo_audit", "experiment"] as const;
type GtmSourceKind = (typeof GTM_SOURCE_KINDS)[number];

const SIMPLE_PATTERNS: readonly RegExp[] = [
  /\bdocs?\b/i,
  /\bdocumentation\b/i,
  /\btypos?\b/i,
  /\bcopy\b/i,
  /\breadme\b/i,
  /\bchangelog\b/i,
  /\bwording\b/i,
  /\bspelling\b/i,
  /\bnits?\b/i,
  /\bsmall\s+tweaks?\b/i,
  /文档/,
  /错别字/,
  /文案/,
  /微调/,
  /小改/,
];

const TRIVIAL_DOC_PATTERNS: readonly RegExp[] = [
  /\bdocs?\b/i,
  /\bdocumentation\b/i,
  /\btypos?\b/i,
  /\bcopy\b/i,
  /\breadme\b/i,
  /\bchangelog\b/i,
  /\bwording\b/i,
  /\bspelling\b/i,
  /\bnits?\b/i,
  /文档/,
  /错别字/,
  /文案/,
];

const COMPLEX_PATTERNS: readonly RegExp[] = [
  /\barchitectures?\b/i,
  /\barchitectural\b/i,
  /\bmulti[\s-]*repos?\b/i,
  /\brefactor(?:ing)?\b/i,
  /\bmigrations?\b/i,
  /\bmigrat(?:e|ing)\b/i,
  /\bengines?\b/i,
  /\bstate[\s-]*machines?\b/i,
  /架构/,
  /多仓/,
  /多仓库/,
  /跨仓/,
  /重构/,
  /迁移/,
  /引擎/,
  /状态机/,
];

const SUBSYSTEM_PATTERNS: readonly RegExp[] = [
  /前端|\bfrontend\b|\bui\b/i,
  /后端|\bbackend\b|\bapi\b|\bserver\b/i,
  /数据库|\bdatabase\b|\bdb\b/i,
  /认证|\bauth(?:entication|orization)?\b/i,
  /队列|\bworkers?\b|\bqueues?\b/i,
  /\bcli\b/i,
  /流水线|\bpipelines?\b/i,
  /缓存|\bcaches?\b|\bcaching\b/i,
  /移动端|\bmobile\b/i,
  /部署|\binfra(?:structure)?\b|\bdeploy(?:ment|ing)?\b/i,
];

const HIGH_PATTERNS: readonly RegExp[] = [
  /\bauth(?:entication|orization)?\b/i,
  /认证|鉴权/,
  /\bdatabases?\b/i,
  /\bdb\b/i,
  /数据库/,
  /\bsecurity\b/i,
  /\bvulnerabilit(?:y|ies)\b/i,
  /安全|漏洞/,
  /\bmulti[\s-]*repos?\b/i,
  /多仓|多仓库|跨仓/,
];

const TRIVIAL_BLOCKER_EXTRA: readonly RegExp[] = [
  /\barchitectures?\b/i,
  /\barchitectural\b/i,
  /\brefactor(?:ing)?\b/i,
  /\bmigrations?\b/i,
  /\bmigrat(?:e|ing)\b/i,
  /\bengines?\b/i,
  /架构|重构|迁移|引擎/,
];

const MULTI_REPO_PATTERNS: readonly RegExp[] = [
  /\bmulti[\s-]*repos?\b/i,
  /多仓|多仓库|跨仓/,
];

const RELAY_PATTERNS: readonly RegExp[] = [
  /\bmigrations?\b/i,
  /\bmigrat(?:e|ing)\b/i,
  /\brelays?\b/i,
  /\bcheckpoints?\b/i,
  /迁移|接力|长周期/,
];

const RACE_PATTERNS: readonly RegExp[] = [
  /\braces?\b/i,
  /\bspikes?\b/i,
  /\bprototypes?\b/i,
  /\balternatives\b/i,
  /赛马|多方案/,
];

const PAIR_PATTERNS: readonly RegExp[] = [
  /\bpairs?\b/i,
  /\bbottlenecks?\b/i,
  /结对|瓶颈/,
];

const PAIR_SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\bauth(?:entication|orization)?\b/i,
  /\bsecurity\b/i,
  /\bvulnerabilit(?:y|ies)\b/i,
  /\bstate[\s-]*machines?\b/i,
  /\bengines?\b/i,
  /认证|鉴权|安全|漏洞|状态机|引擎/,
];

export type SuggestedFormation = Exclude<FormationMode, "auto" | "audit">;

export interface ClassifyTaskInput {
  title: string;
  description?: string;
  project?: string;
  referenceReposCount?: number;
  complexity?: TaskComplexity;
  riskTier?: TaskRiskTier;
  formation?: FormationMode;
}

export interface ClassifyTaskResult {
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
  formation: FormationMode;
  suggestedFormation: SuggestedFormation;
}

export interface RepoCloseoutPolicyRecord {
  repo: string;
  protectedRepo: boolean;
  autoPush: boolean;
  defaultHost: string;
  closeoutMode: RepoCloseoutOverride;
  qualityGate: RepoQualityGateOverride;
  defaultVerifyCommand: string | null;
  updatedAt: string;
}

export const DEFAULT_PIPELINE_DELIVERY_SETTINGS: PipelineDeliverySettings = {
  defaultCloseoutMode: "auto_merge",
  qualityGate: "verify_and_audit",
  defaultExecutorId: null,
  autoSyncFinish: true,
  autoFallbackApply: true,
  fallbackAuditOnError: true,
  autoCleanupHerdrTab: true,
  updatedAt: "",
};

export interface ExecutionPipelineDeps {
  db: DatabaseSync;
  taskPlanning: TaskPlanningStore;
  isAutopilotEnabled?: () => boolean;
  getAutopilotSummary?: () => unknown;
  getFleetNodes?: () => Promise<FleetNodeSummary[]>;
  getActiveHflowWorkersByHost?: () => Record<string, number>;
  getQueueFeederStatus?: () => Promise<QueueLoadFeederStatusView | null> | QueueLoadFeederStatusView | null;
  getExecutors?: () => Promise<ExecutorScanResult>;
  getHerdrWorkspaces?: () => Promise<WorkspaceLookup>;
  resolveRepoPath?: (project: string) => string | null;
  resolveTaskRepo?: (task: PlanningTask, explicitCwd?: string | null) => TaskRepoResolution | null;
  evaluatePpengGate?: PpengGateEvaluator;
  listAvailableRepos?: () => AvailableRepoOption[];
  reviseTaskWithBot?: (input: {
    task: PlanningTask;
    instruction?: string;
    targetProject?: string | null;
    targetRepoPath?: string | null;
    targetRepoDescription?: string | null;
    mode?: "agent_home" | "local_cli";
  }) => Promise<{
    project: string;
    repoPath: string | null;
    title: string;
    description: string;
    verifyCommand: string;
    priority: number;
    complexity: TaskComplexity;
    riskTier: TaskRiskTier;
    formation: FormationMode;
    providerUsed: "agent_home" | "local_pm_cli" | "heuristic";
    botName: string;
    fallbackReason: string | null;
    summary: string;
  }>;
  getGtmStatus?: () => unknown;
  startDesign?: (taskId: string) => Promise<unknown>;
  launchWorking?: (
    taskId: string,
    opts?: {
      formation?: FormationMode;
      riskTier?: TaskRiskTier;
      targetHost?: string;
      skipAudit?: boolean;
      maxFixRounds?: number;
      executorId?: string | null;
      herdrFlow?: HerdrFlowDispatchParams | null;
    },
  ) => Promise<unknown>;
  cleanupTaskTab?: (taskId: string) => Promise<unknown> | unknown;
  onTaskFinished?: (taskId: string, task: PlanningTask) => Promise<void> | void;
  onConcurrencyChanged?: (settings: PipelineConcurrencySettings) => Promise<void> | void;
  drainQueue?: () => Promise<unknown>;
}

export interface AdmitTaskInput {
  project: string;
  title: string;
  description?: string;
  verifyCommand?: string;
  priority?: number;
  tags?: string[];
  sourceRef?: string | null;
  originSource: TaskOriginSource;
  complexity?: TaskComplexity;
  riskTier?: TaskRiskTier;
  formation?: FormationMode;
  targetHost?: string;
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  skipAudit?: boolean;
  referenceRepos?: ReferenceRepoContext[];
  autoAdvance?: boolean;
  focusGateStatus?: "allowed" | "deferred" | "none";
  focusGateReason?: string | null;
  gtmSource?: TaskPipelineMetadata["gtmSource"];
}

export interface AdmitTaskResult {
  task: PlanningTask;
  stage: PipelineStage;
  autoAdvanced: boolean;
}

export interface AdvanceFromTodoOptions {
  targetStage?: "design" | "working";
  formation?: FormationMode;
  riskTier?: TaskRiskTier;
  targetHost?: string;
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  skipAudit?: boolean;
  maxFixRounds?: number;
}

export interface AdvanceTaskResult {
  task: PlanningTask;
  stage: PipelineStage;
}

export interface UpdatePipelineConfigPatch {
  project?: string;
  title?: string;
  description?: string;
  verifyCommand?: string | null;
  priority?: number;
  clearExplicitCwd?: boolean;
  complexity?: TaskComplexity;
  riskTier?: TaskRiskTier;
  formation?: FormationMode;
  targetHost?: string;
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  skipAudit?: boolean;
  maxFixRounds?: number;
}

export interface CompletePrOptions {
  prUrl?: string | null;
  summary?: string | null;
}

export interface CompletePrResult {
  task: PlanningTask;
  stage: "finish";
}

export interface ArchiveTaskResult {
  task: PlanningTask;
  archived: boolean;
  stage: "finish";
}

export interface PipelineBoardCard extends PlanningTask {
  stage: PipelineStage;
  pipeline: TaskPipelineMetadata;
}

export interface FourStageBoardFilters {
  project?: string;
  originSource?: string;
  search?: string;
  includeSubtasks?: boolean;
}

export interface FourStageBoard {
  stages: Record<PipelineStage, PipelineBoardCard[]>;
  archived: PipelineBoardCard[];
  counts: {
    total: number;
    todo: number;
    design: number;
    working: number;
    finish: number;
    archived: number;
  };
  finishLimit: 40 | null;
  finishCapped: boolean;
  projects: string[];
  availableRepos?: AvailableRepoOption[];
  deliverySettings: PipelineDeliverySettings;
  concurrency: PipelineConcurrencySnapshot;
  repoPolicies: RepoCloseoutPolicyRecord[];
  fleetNodes: FleetNodeSummary[];
  executors?: PipelineExecutorOption[];
  defaultExecutorId?: string | null;
  herdrMachines?: string[];
  gtmStatus: unknown;
  autopilot: {
    enabled: boolean;
    summary: unknown;
  };
  queueFeeder?: QueueLoadFeederStatusView | null;
}

interface PolicyRow {
  repo: string;
  protected: unknown;
  auto_push: unknown;
  default_host: unknown;
  updated_at: unknown;
}

interface RepoDeliveryOverrideRow {
  repo: string;
  closeout_mode: unknown;
  quality_gate: unknown;
  default_verify_command: unknown;
  updated_at: unknown;
}

interface PipelineSettingRow {
  key: string;
  value_json: unknown;
  updated_at: unknown;
}

function isEnumValue<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isComplexity(value: unknown): value is TaskComplexity {
  return isEnumValue(value, TASK_COMPLEXITIES);
}

function isRiskTier(value: unknown): value is TaskRiskTier {
  return isEnumValue(value, TASK_RISK_TIERS);
}

function isFormation(value: unknown): value is FormationMode {
  return isEnumValue(value, FORMATION_MODES);
}

function isOrigin(value: unknown): value is TaskOriginSource {
  return isEnumValue(value, TASK_ORIGIN_SOURCES);
}

function isFocusGate(value: unknown): value is "allowed" | "deferred" | "none" {
  return value === "allowed" || value === "deferred" || value === "none";
}

function isGtmKind(value: unknown): value is GtmSourceKind {
  return isEnumValue(value, GTM_SOURCE_KINDS);
}

function isMaxFixRounds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function isMachineConcurrencyLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= MIN_MACHINE_CONCURRENCY_LIMIT && value <= MAX_MACHINE_CONCURRENCY_LIMIT;
}

function requireMachineConcurrencyLimit(value: unknown, field: string): number {
  if (!isMachineConcurrencyLimit(value)) {
    throw new ApiError(400, "invalid_concurrency_limit", `${field} 必须是 ${MIN_MACHINE_CONCURRENCY_LIMIT}–${MAX_MACHINE_CONCURRENCY_LIMIT} 的整数`);
  }
  return value;
}

function anyMatch(text: string, patterns: readonly RegExp[]): boolean {
  for (const pattern of patterns) {
    if (pattern.test(text)) return true;
  }
  return false;
}

function subsystemHitCount(description: string): number {
  let count = 0;
  for (const pattern of SUBSYSTEM_PATTERNS) {
    if (pattern.test(description)) count += 1;
  }
  return count;
}

function referenceCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value;
}

function suggestFormation(
  text: string,
  complexity: TaskComplexity,
  riskTier: TaskRiskTier,
  refs: number,
): SuggestedFormation {
  const multiRepo = anyMatch(text, MULTI_REPO_PATTERNS);
  if (anyMatch(text, RELAY_PATTERNS) && (complexity === "complex" || multiRepo || refs >= 2)) {
    return "relay";
  }
  if (anyMatch(text, RACE_PATTERNS) && complexity !== "simple") {
    return "race";
  }
  const pairSensitive = anyMatch(text, PAIR_SENSITIVE_PATTERNS);
  if (anyMatch(text, PAIR_PATTERNS) || (complexity === "complex" && riskTier === "high" && pairSensitive)) {
    return "pair";
  }
  if (complexity === "complex" || multiRepo || refs >= 2) {
    return "decompose";
  }
  return "solo";
}

export function classifyTaskInput(input: ClassifyTaskInput): ClassifyTaskResult {
  const title = typeof input.title === "string" ? input.title : "";
  const description = typeof input.description === "string" ? input.description : "";
  const project = typeof input.project === "string" ? input.project : "";
  const text = `${title}\n${description}\n${project}`;
  const refs = referenceCount(input.referenceReposCount);
  const complexSignal =
    anyMatch(text, COMPLEX_PATTERNS) || refs >= 2 || (description.length > 500 && subsystemHitCount(description) >= 2);
  const simpleSignal = anyMatch(text, SIMPLE_PATTERNS);

  const complexity: TaskComplexity = isComplexity(input.complexity)
    ? input.complexity
    : complexSignal
      ? "complex"
      : simpleSignal
        ? "simple"
        : "medium";

  const highSignal = anyMatch(text, HIGH_PATTERNS) || refs >= 2;
  const trivialDoc = anyMatch(text, TRIVIAL_DOC_PATTERNS);
  const trivialBlocked = highSignal || anyMatch(text, TRIVIAL_BLOCKER_EXTRA) || refs >= 2;
  const riskTier: TaskRiskTier = isRiskTier(input.riskTier)
    ? input.riskTier
    : complexity === "complex" || highSignal
      ? "high"
      : trivialDoc && !trivialBlocked
        ? "trivial"
        : complexity === "simple"
          ? "low"
          : "medium";

  const formation: FormationMode = isFormation(input.formation) ? input.formation : "auto";
  return {
    complexity,
    riskTier,
    formation,
    suggestedFormation: suggestFormation(text, complexity, riskTier, refs),
  };
}

function sqlFlag(value: unknown): boolean {
  if (value === true || value === 1 || value === 1n) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "t";
  }
  return false;
}

function requireJsonObject(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) {
    throw new ApiError(400, "bad_json", "请求体必须是 JSON 对象");
  }
  return record;
}

async function readJsonBody(c: Context, optional = false): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) {
    if (optional) return {};
    throw new ApiError(400, "bad_json", "请求体不能为空");
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
  }
}

function assertBoolean(value: unknown, code: string, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new ApiError(400, code, `${label} 必须是布尔值`);
  }
  return value;
}

function parseRequiredHost(value: unknown, code: string, label: string): string {
  if (typeof value !== "string") {
    throw new ApiError(400, code, `${label} 必须是 1–${HOST_MAX} 个字符的非空字符串`);
  }
  const host = value.trim();
  if (!host || host.length > HOST_MAX) {
    throw new ApiError(400, code, `${label} 必须是 1–${HOST_MAX} 个字符的非空字符串`);
  }
  return host;
}

function parseAdmitTargetHost(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ApiError(400, "invalid_target_host", `targetHost 必须是不超过 ${HOST_MAX} 个字符的字符串`);
  }
  const host = value.trim();
  if (host.length > HOST_MAX) {
    throw new ApiError(400, "invalid_target_host", `targetHost 不能超过 ${HOST_MAX} 个字符`);
  }
  return host || undefined;
}

function parseReferenceRepos(value: unknown): ReferenceRepoContext[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ApiError(400, "invalid_reference_repos", "referenceRepos 必须是仓库上下文数组");
  }
  return value.map((item) => {
    const record = asRecord(item);
    if (!record) {
      throw new ApiError(400, "invalid_reference_repos", "referenceRepos 的每一项必须是对象");
    }
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const repoPath = typeof record.repoPath === "string" ? record.repoPath.trim() : "";
    if (!name || !repoPath || (record.role !== "upstream" && record.role !== "reference")) {
      throw new ApiError(400, "invalid_reference_repos", "referenceRepos 需要 name、repoPath 与 role（upstream 或 reference）");
    }
    const repo: ReferenceRepoContext = { name, repoPath, role: record.role };
    if (record.branch !== undefined) {
      if (record.branch !== null && typeof record.branch !== "string") {
        throw new ApiError(400, "invalid_reference_repos", "referenceRepos.branch 必须是字符串或 null");
      }
      repo.branch = record.branch === null ? null : record.branch;
    }
    if (record.summary !== undefined) {
      if (typeof record.summary !== "string") {
        throw new ApiError(400, "invalid_reference_repos", "referenceRepos.summary 必须是字符串");
      }
      repo.summary = record.summary;
    }
    return repo;
  });
}

function parseGtmSource(value: unknown): TaskPipelineMetadata["gtmSource"] {
  if (value === undefined || value === null) return null;
  const record = asRecord(value);
  if (!record || !isGtmKind(record.kind)) {
    throw new ApiError(400, "invalid_gtm_source", "gtmSource.kind 不合法");
  }
  if (typeof record.externalId !== "string" || !record.externalId.trim()) {
    throw new ApiError(400, "invalid_gtm_source", "gtmSource.externalId 不能为空");
  }
  if (typeof record.productSlug !== "string" || !record.productSlug.trim()) {
    throw new ApiError(400, "invalid_gtm_source", "gtmSource.productSlug 不能为空");
  }
  const source: NonNullable<TaskPipelineMetadata["gtmSource"]> = {
    kind: record.kind,
    externalId: record.externalId.trim(),
    productSlug: record.productSlug.trim(),
  };
  if (record.score !== undefined) {
    if (record.score !== null && (typeof record.score !== "number" || !Number.isFinite(record.score))) {
      throw new ApiError(400, "invalid_gtm_source", "gtmSource.score 必须是数字或 null");
    }
    source.score = record.score as number | null;
  }
  if (record.sourceUrl !== undefined) {
    if (record.sourceUrl !== null && typeof record.sourceUrl !== "string") {
      throw new ApiError(400, "invalid_gtm_source", "gtmSource.sourceUrl 必须是字符串或 null");
    }
    source.sourceUrl = record.sourceUrl as string | null;
  }
  if (record.focusTier !== undefined) {
    if (record.focusTier !== null && typeof record.focusTier !== "string") {
      throw new ApiError(400, "invalid_gtm_source", "gtmSource.focusTier 必须是字符串或 null");
    }
    source.focusTier = record.focusTier as string | null;
  }
  return source;
}

function compareBoardCards(a: PlanningTask, b: PlanningTask): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.updatedAt === b.updatedAt) return 0;
  return a.updatedAt < b.updatedAt ? 1 : -1;
}

function compareArchivedCards(a: PipelineBoardCard, b: PipelineBoardCard): number {
  const aAt = a.pipeline.archivedAt ?? a.updatedAt;
  const bAt = b.pipeline.archivedAt ?? b.updatedAt;
  if (aAt !== bAt) return aAt < bAt ? 1 : -1;
  return compareBoardCards(a, b);
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function buildLaunchOptions(pipeline: Record<string, unknown>): {
  formation?: FormationMode;
  riskTier?: TaskRiskTier;
  targetHost?: string;
  skipAudit?: boolean;
  maxFixRounds?: number;
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
} {
  const opts: {
    formation?: FormationMode;
    riskTier?: TaskRiskTier;
    targetHost?: string;
    skipAudit?: boolean;
    maxFixRounds?: number;
    executorId?: string | null;
    herdrFlow?: HerdrFlowDispatchParams | null;
  } = {};
  if (isFormation(pipeline.formation)) opts.formation = pipeline.formation;
  if (isRiskTier(pipeline.riskTier)) opts.riskTier = pipeline.riskTier;
  if (typeof pipeline.targetHost === "string" && pipeline.targetHost.trim()) {
    opts.targetHost = pipeline.targetHost.trim();
  }
  if (typeof pipeline.skipAudit === "boolean") opts.skipAudit = pipeline.skipAudit;
  if (isMaxFixRounds(pipeline.maxFixRounds)) opts.maxFixRounds = pipeline.maxFixRounds;
  if (typeof pipeline.executorId === "string" && pipeline.executorId.trim()) {
    opts.executorId = pipeline.executorId.trim();
  }
  if (pipeline.herdrFlow && typeof pipeline.herdrFlow === "object" && !Array.isArray(pipeline.herdrFlow)) {
    opts.herdrFlow = sanitizeHerdrFlowParams(pipeline.herdrFlow);
  }
  return opts;
}

function minimalExecution(
  pipeline: Record<string, unknown>,
  closeout: CloseoutState,
  now: string,
): HflowExecutionSnapshot {
  const qa: QaAuditState = {
    riskTier: isRiskTier(pipeline.riskTier) ? pipeline.riskTier : "medium",
    skipAudit: Boolean(pipeline.skipAudit),
    round: 0,
    maxRounds: isMaxFixRounds(pipeline.maxFixRounds) ? pipeline.maxFixRounds : DEFAULT_MAX_FIX_ROUNDS,
    escalations: [],
    lastVerdict: null,
    lastSummary: null,
    verifyPassed: null,
    auditAgent: null,
    updatedAt: now,
  };
  return {
    batchId: null,
    mode: isFormation(pipeline.formation) ? pipeline.formation : "auto",
    subphase: "closing",
    activeNodes: [],
    workers: [],
    qa,
    closeout,
    startedAt: null,
    updatedAt: now,
  };
}

export class ExecutionPipelineService {
  private concurrencyChanged?: Promise<void>;

  constructor(private readonly deps: ExecutionPipelineDeps) {
    this.deps.db.exec(`CREATE TABLE IF NOT EXISTS opc_repo_policies (
  repo TEXT PRIMARY KEY,
  protected INTEGER NOT NULL DEFAULT 0,
  auto_push INTEGER NOT NULL DEFAULT 0,
  default_host TEXT NOT NULL DEFAULT 'auto',
  updated_at TEXT NOT NULL
)`);
    this.deps.db.exec(`CREATE TABLE IF NOT EXISTS opc_pipeline_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);
    this.deps.db.exec(`CREATE TABLE IF NOT EXISTS opc_repo_delivery_overrides (
  repo TEXT PRIMARY KEY,
  closeout_mode TEXT NOT NULL DEFAULT 'inherit',
  quality_gate TEXT NOT NULL DEFAULT 'inherit',
  default_verify_command TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
)`);
  }

  getConcurrencySettings(): PipelineConcurrencySettings {
    const defaults = { defaultMaxConcurrent: DEFAULT_MACHINE_CONCURRENCY_LIMIT, perMachineLimits: {}, updatedAt: "" };
    const row = this.deps.db
      .prepare(`SELECT key, value_json, updated_at FROM opc_pipeline_settings WHERE key = ?`)
      .get("concurrency") as PipelineSettingRow | undefined;
    if (!row || typeof row.value_json !== "string") return defaults;
    try {
      const parsed = asRecord(JSON.parse(row.value_json));
      if (!parsed) return defaults;
      const overrides = Object.entries(asRecord(parsed.perMachineLimits) ?? {}).flatMap(([host, limit]) =>
        host.trim() && isMachineConcurrencyLimit(limit) ? [[normalizeDispatchMachine(host), limit] as const] : []);
      return {
        defaultMaxConcurrent: isMachineConcurrencyLimit(parsed.defaultMaxConcurrent) ? parsed.defaultMaxConcurrent : defaults.defaultMaxConcurrent,
        perMachineLimits: Object.fromEntries(overrides),
        updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
      };
    } catch {
      return defaults;
    }
  }

  setConcurrencySettings(patch: PipelineConcurrencyPatch): PipelineConcurrencySettings {
    const current = this.getConcurrencySettings();
    const defaultMaxConcurrent = patch.defaultMaxConcurrent === undefined ? current.defaultMaxConcurrent :
      requireMachineConcurrencyLimit(patch.defaultMaxConcurrent, "defaultMaxConcurrent");
    const overrides = new Map(Object.entries(current.perMachineLimits));
    if (patch.perMachineLimits !== undefined) {
      const limits = asRecord(patch.perMachineLimits);
      if (!limits) throw new ApiError(400, "invalid_machine_limits", "perMachineLimits 必须是机器名到并发上限的对象");
      for (const [host, value] of Object.entries(limits)) {
        const alias = normalizeDispatchMachine(parseRequiredHost(host, "invalid_machine", "机器名"));
        const previous = [...overrides.keys()].find((key) => key.toLowerCase() === alias.toLowerCase());
        if (previous) overrides.delete(previous);
        if (value === null || (typeof value === "number" && Number.isFinite(value) && value <= 0)) continue;
        overrides.set(previous ?? alias, requireMachineConcurrencyLimit(value, alias));
      }
    }
    const updatedAt = new Date().toISOString();
    const next = { defaultMaxConcurrent, perMachineLimits: Object.fromEntries(overrides), updatedAt };
    this.deps.db.prepare(
      `INSERT INTO opc_pipeline_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run("concurrency", JSON.stringify(next), updatedAt);
    const onChanged = this.deps.onConcurrencyChanged;
    if (onChanged) {
      const changed = this.concurrencyChanged
        ? this.concurrencyChanged.catch(() => {}).then(() => onChanged(next))
        : (async () => { await onChanged(next); })();
      this.concurrencyChanged = changed;
      void changed.finally(() => {
        if (this.concurrencyChanged === changed) this.concurrencyChanged = undefined;
      }).catch(() => {});
    }
    return next;
  }

  resolveMachineConcurrencyLimit(machine: string): number {
    const settings = this.getConcurrencySettings();
    const alias = normalizeDispatchMachine(machine).toLowerCase();
    const custom = Object.entries(settings.perMachineLimits).find(([name]) => name.toLowerCase() === alias);
    return custom?.[1] ?? settings.defaultMaxConcurrent;
  }

  getConcurrencySnapshot(
    extraMachines: string[] = [],
    launchReservations?: Iterable<readonly [taskId: string, machine: string]>,
  ): PipelineConcurrencySnapshot {
    const settings = this.getConcurrencySettings();
    const overrides = new Map(Object.entries(settings.perMachineLimits).map(([host, limit]) => [host.toLowerCase(), limit]));
    const machines = new Map<
      string,
      { machine: string; activeDirectCount: number; activeHflowWorkerCount: number; queuedCount: number }
    >();
    const ensureMachine = (host: string) => {
      const machine = normalizeDispatchMachine(host);
      const key = machine.toLowerCase();
      const info = machines.get(key) ?? { machine, activeDirectCount: 0, activeHflowWorkerCount: 0, queuedCount: 0 };
      machines.set(key, info);
      return info;
    };
    for (const host of ["local", ...extraMachines, ...Object.keys(settings.perMachineLimits)]) ensureMachine(host);
    let totalQueued = 0;
    const scheduledHosts = new Map<string, string>();
    for (const { task, dispatch, machine } of listScheduledDirectDispatches(this.deps.taskPlanning)) {
      if (launchReservations) scheduledHosts.set(task.id, machine.toLowerCase());
      const info = ensureMachine(machine);
      if (dispatch.status === "queued") {
        info.queuedCount += 1;
        totalQueued += 1;
      } else {
        info.activeDirectCount += 1;
      }
    }
    for (const [taskId, machine] of launchReservations ?? []) {
      if (scheduledHosts.get(taskId) === machine.toLowerCase()) continue;
      ensureMachine(machine).activeDirectCount += 1;
    }
    const hasHflowWorkerSource = typeof this.deps.getActiveHflowWorkersByHost === "function";
    if (hasHflowWorkerSource) {
      let workerCounts: Record<string, number> = {};
      try {
        const raw = this.deps.getActiveHflowWorkersByHost!();
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          workerCounts = raw;
        }
      } catch {
        workerCounts = {};
      }
      for (const [rawHost, rawCount] of Object.entries(workerCounts)) {
        if (typeof rawCount !== "number" || !Number.isFinite(rawCount) || rawCount <= 0) continue;
        const count = Math.floor(rawCount);
        if (count <= 0) continue;
        const normalizedHost = normalizeDispatchMachine(normalizeCanonicalHostAlias(rawHost));
        ensureMachine(normalizedHost).activeHflowWorkerCount += count;
      }
    }
    let totalActive = 0;
    const machineSlots = [...machines].map(([key, info]) => {
      const custom = overrides.get(key);
      const limit = custom ?? settings.defaultMaxConcurrent;
      const activeCount = Math.max(info.activeDirectCount, info.activeHflowWorkerCount);
      totalActive += activeCount;
      const availableSlots = Math.max(0, limit - activeCount);
      const isCustomLimit = custom !== undefined;
      if (hasHflowWorkerSource) {
        return {
          machine: info.machine,
          limit,
          activeCount,
          activeDirectCount: info.activeDirectCount,
          activeHflowWorkerCount: info.activeHflowWorkerCount,
          queuedCount: info.queuedCount,
          availableSlots,
          isCustomLimit,
        };
      }
      return {
        machine: info.machine,
        limit,
        activeCount,
        queuedCount: info.queuedCount,
        availableSlots,
        isCustomLimit,
      };
    });
    return {
      settings,
      totalActive,
      totalQueued,
      machines: machineSlots,
    };
  }

  async readConcurrency(): Promise<PipelineConcurrencySnapshot> {
    const [fleetNodes, { herdrMachines }] = await this.readExecutionTargets();
    return this.getConcurrencySnapshot([...herdrMachines, ...fleetNodes.map((node) => node.hostAlias)]);
  }

  async updateConcurrency(patch: PipelineConcurrencyPatch): Promise<PipelineConcurrencySnapshot> {
    this.setConcurrencySettings(patch);
    try {
      await this.concurrencyChanged;
    } finally {
      await this.deps.drainQueue?.();
    }
    return this.readConcurrency();
  }

  getDeliverySettings(): PipelineDeliverySettings {
    const row = this.deps.db
      .prepare(`SELECT key, value_json, updated_at FROM opc_pipeline_settings WHERE key = ?`)
      .get("delivery") as PipelineSettingRow | undefined;
    if (!row || typeof row.value_json !== "string") {
      return { ...DEFAULT_PIPELINE_DELIVERY_SETTINGS };
    }
    try {
      const parsed = asRecord(JSON.parse(row.value_json));
      if (!parsed) return { ...DEFAULT_PIPELINE_DELIVERY_SETTINGS };
      const rawDefaultExecutor =
        typeof parsed.defaultExecutorId === "string" ? parsed.defaultExecutorId.trim() : "";
      const defaultExecutorId =
        rawDefaultExecutor && rawDefaultExecutor !== "auto" ? rawDefaultExecutor.slice(0, 120) : null;
      return {
        defaultCloseoutMode: isEnumValue(parsed.defaultCloseoutMode, DELIVERY_CLOSEOUT_MODES)
          ? parsed.defaultCloseoutMode
          : DEFAULT_PIPELINE_DELIVERY_SETTINGS.defaultCloseoutMode,
        qualityGate: isEnumValue(parsed.qualityGate, DELIVERY_QUALITY_GATES)
          ? parsed.qualityGate
          : DEFAULT_PIPELINE_DELIVERY_SETTINGS.qualityGate,
        defaultExecutorId,
        autoSyncFinish:
          typeof parsed.autoSyncFinish === "boolean"
            ? parsed.autoSyncFinish
            : DEFAULT_PIPELINE_DELIVERY_SETTINGS.autoSyncFinish,
        autoFallbackApply:
          typeof parsed.autoFallbackApply === "boolean"
            ? parsed.autoFallbackApply
            : DEFAULT_PIPELINE_DELIVERY_SETTINGS.autoFallbackApply,
        fallbackAuditOnError:
          typeof parsed.fallbackAuditOnError === "boolean"
            ? parsed.fallbackAuditOnError
            : DEFAULT_PIPELINE_DELIVERY_SETTINGS.fallbackAuditOnError,
        autoCleanupHerdrTab:
          typeof parsed.autoCleanupHerdrTab === "boolean"
            ? parsed.autoCleanupHerdrTab
            : DEFAULT_PIPELINE_DELIVERY_SETTINGS.autoCleanupHerdrTab,
        updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
      };
    } catch {
      return { ...DEFAULT_PIPELINE_DELIVERY_SETTINGS };
    }
  }

  setDeliverySettings(patch: Partial<Omit<PipelineDeliverySettings, "updatedAt">>): PipelineDeliverySettings {
    const current = this.getDeliverySettings();
    let defaultCloseoutMode = current.defaultCloseoutMode;
    if (patch.defaultCloseoutMode !== undefined) {
      if (!isEnumValue(patch.defaultCloseoutMode, DELIVERY_CLOSEOUT_MODES)) {
        throw new ApiError(400, "invalid_closeout_mode", "defaultCloseoutMode 不合法");
      }
      defaultCloseoutMode = patch.defaultCloseoutMode;
    }
    let qualityGate = current.qualityGate;
    if (patch.qualityGate !== undefined) {
      if (!isEnumValue(patch.qualityGate, DELIVERY_QUALITY_GATES)) {
        throw new ApiError(400, "invalid_quality_gate", "qualityGate 不合法");
      }
      qualityGate = patch.qualityGate;
    }
    let defaultExecutorId = current.defaultExecutorId ?? null;
    if (patch.defaultExecutorId !== undefined) {
      if (patch.defaultExecutorId === null) {
        defaultExecutorId = null;
      } else if (typeof patch.defaultExecutorId !== "string") {
        throw new ApiError(400, "invalid_default_executor", "defaultExecutorId 必须是字符串或 null");
      } else {
        const trimmed = patch.defaultExecutorId.trim();
        if (!trimmed || trimmed === "auto") {
          defaultExecutorId = null;
        } else if (trimmed.length > 120) {
          throw new ApiError(400, "invalid_default_executor", "defaultExecutorId 过长");
        } else {
          defaultExecutorId = trimmed;
        }
      }
    }
    const autoSyncFinish =
      patch.autoSyncFinish === undefined
        ? current.autoSyncFinish
        : assertBoolean(patch.autoSyncFinish, "invalid_delivery_setting", "autoSyncFinish");
    const autoFallbackApply =
      patch.autoFallbackApply === undefined
        ? current.autoFallbackApply
        : assertBoolean(patch.autoFallbackApply, "invalid_delivery_setting", "autoFallbackApply");
    const fallbackAuditOnError =
      patch.fallbackAuditOnError === undefined
        ? current.fallbackAuditOnError
        : assertBoolean(patch.fallbackAuditOnError, "invalid_delivery_setting", "fallbackAuditOnError");
    const autoCleanupHerdrTab =
      patch.autoCleanupHerdrTab === undefined
        ? current.autoCleanupHerdrTab
        : assertBoolean(patch.autoCleanupHerdrTab, "invalid_delivery_setting", "autoCleanupHerdrTab");
    const updatedAt = new Date().toISOString();
    const next: PipelineDeliverySettings = {
      defaultCloseoutMode,
      qualityGate,
      defaultExecutorId,
      autoSyncFinish,
      autoFallbackApply,
      fallbackAuditOnError,
      autoCleanupHerdrTab,
      updatedAt,
    };
    this.deps.db
      .prepare(
        `INSERT INTO opc_pipeline_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run("delivery", JSON.stringify(next), updatedAt);
    return next;
  }

  getRepoPolicy(project: string): RepoCloseoutPolicyRecord {
    const repo = this.requireProject(project);
    const base = this.readPolicyRow(repo);
    const override = this.readDeliveryOverrideRow(repo);
    return this.mergeRepoPolicy(repo, base, override);
  }

  resolveEffectiveDeliveryPolicy(
    project: string,
    taskCloseout?: HerdrCloseoutMode | null,
  ): EffectiveDeliveryPolicy {
    const globalSettings = this.getDeliverySettings();
    const repoPolicy = project.trim() ? this.getRepoPolicy(project) : null;

    return {
      ...resolveCloseoutRules(globalSettings, repoPolicy, taskCloseout),
      defaultHost: repoPolicy?.defaultHost ?? "auto",
      defaultVerifyCommand: repoPolicy?.defaultVerifyCommand ?? null,
      autoSyncFinish: globalSettings.autoSyncFinish,
      autoFallbackApply: globalSettings.autoFallbackApply,
      fallbackAuditOnError: globalSettings.fallbackAuditOnError,
      autoCleanupHerdrTab: globalSettings.autoCleanupHerdrTab,
    };
  }

  setRepoPolicy(
    project: string,
    patch: Partial<
      Pick<
        RepoCloseoutPolicyRecord,
        "protectedRepo" | "autoPush" | "defaultHost" | "closeoutMode" | "qualityGate" | "defaultVerifyCommand"
      >
    >,
  ): RepoCloseoutPolicyRecord {
    const repo = this.requireProject(project);
    const current = this.getRepoPolicy(repo);

    let closeoutMode: RepoCloseoutOverride = current.closeoutMode;
    let protectedRepo = current.protectedRepo;
    let autoPush = current.autoPush;

    if (patch.closeoutMode !== undefined) {
      if (!isEnumValue(patch.closeoutMode, REPO_CLOSEOUT_OVERRIDES)) {
        throw new ApiError(400, "invalid_closeout_mode", "closeoutMode 不合法");
      }
      closeoutMode = patch.closeoutMode;
      if (closeoutMode === "open_pr") {
        protectedRepo = true;
      } else if (closeoutMode === "auto_merge_push") {
        protectedRepo = false;
        autoPush = true;
      } else if (closeoutMode === "auto_merge" || closeoutMode === "manual" || closeoutMode === "inherit") {
        protectedRepo = false;
        autoPush = false;
      }
    }

    if (patch.protectedRepo !== undefined) {
      protectedRepo = assertBoolean(patch.protectedRepo, "invalid_policy", "protectedRepo");
      if (patch.closeoutMode === undefined) {
        if (protectedRepo) closeoutMode = "open_pr";
        else if (closeoutMode === "open_pr") closeoutMode = autoPush ? "auto_merge_push" : "inherit";
      }
    }

    if (patch.autoPush !== undefined) {
      autoPush = assertBoolean(patch.autoPush, "invalid_policy", "autoPush");
      if (patch.closeoutMode === undefined && !protectedRepo) {
        if (autoPush && (closeoutMode === "inherit" || closeoutMode === "auto_merge")) {
          closeoutMode = "auto_merge_push";
        } else if (!autoPush && closeoutMode === "auto_merge_push") {
          closeoutMode = "auto_merge";
        }
      }
    }

    let qualityGate: RepoQualityGateOverride = current.qualityGate;
    if (patch.qualityGate !== undefined) {
      if (!isEnumValue(patch.qualityGate, REPO_QUALITY_GATE_OVERRIDES)) {
        throw new ApiError(400, "invalid_quality_gate", "qualityGate 不合法");
      }
      qualityGate = patch.qualityGate;
    }

    let defaultVerifyCommand: string | null = current.defaultVerifyCommand;
    if (patch.defaultVerifyCommand !== undefined) {
      if (patch.defaultVerifyCommand === null) {
        defaultVerifyCommand = null;
      } else if (typeof patch.defaultVerifyCommand === "string") {
        const trimmed = patch.defaultVerifyCommand.trim().slice(0, 1000);
        defaultVerifyCommand = trimmed || null;
      } else {
        throw new ApiError(400, "invalid_verify_command", "defaultVerifyCommand 必须是字符串或 null");
      }
    }

    const defaultHost =
      patch.defaultHost === undefined ? current.defaultHost : parseRequiredHost(patch.defaultHost, "invalid_default_host", "defaultHost");
    const updatedAt = new Date().toISOString();
    this.deps.db
      .prepare(
        `INSERT INTO opc_repo_policies (repo, protected, auto_push, default_host, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET
           protected = excluded.protected,
           auto_push = excluded.auto_push,
           default_host = excluded.default_host,
           updated_at = excluded.updated_at`,
      )
      .run(repo, protectedRepo ? 1 : 0, autoPush ? 1 : 0, defaultHost, updatedAt);
    this.deps.db
      .prepare(
        `INSERT INTO opc_repo_delivery_overrides (repo, closeout_mode, quality_gate, default_verify_command, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET
           closeout_mode = excluded.closeout_mode,
           quality_gate = excluded.quality_gate,
           default_verify_command = excluded.default_verify_command,
           updated_at = excluded.updated_at`,
      )
      .run(repo, closeoutMode, qualityGate, defaultVerifyCommand ?? "", updatedAt);
    return {
      repo,
      protectedRepo,
      autoPush,
      defaultHost,
      closeoutMode,
      qualityGate,
      defaultVerifyCommand,
      updatedAt,
    };
  }

  listRepoPolicies(): RepoCloseoutPolicyRecord[] {
    const rows = this.deps.db
      .prepare(
        `SELECT repo, protected, auto_push, default_host, updated_at
         FROM opc_repo_policies
         ORDER BY updated_at DESC, repo ASC`,
      )
      .all() as unknown as PolicyRow[];
    const overrides = this.deps.db
      .prepare(
        `SELECT repo, closeout_mode, quality_gate, default_verify_command, updated_at
         FROM opc_repo_delivery_overrides`,
      )
      .all() as unknown as RepoDeliveryOverrideRow[];
    const overrideMap = new Map<string, RepoDeliveryOverrideRow>(overrides.map((o) => [String(o.repo), o]));
    const baseMap = new Map<string, PolicyRow>(rows.map((r) => [String(r.repo), r]));
    const allRepos = new Set<string>([...baseMap.keys(), ...overrideMap.keys()]);
    const result: RepoCloseoutPolicyRecord[] = [];
    for (const repo of allRepos) {
      result.push(this.mergeRepoPolicy(repo, baseMap.get(repo) ?? null, overrideMap.get(repo) ?? null));
    }
    return result.sort((a, b) => (a.updatedAt === b.updatedAt ? a.repo.localeCompare(b.repo) : a.updatedAt < b.updatedAt ? 1 : -1));
  }

  async admitTask(input: AdmitTaskInput): Promise<AdmitTaskResult> {
    const body = requireJsonObject(input);
    const project = this.requireProject(typeof body.project === "string" ? body.project : "");
    if (typeof body.title !== "string" || !body.title.trim()) {
      throw new ApiError(400, "title_required", "任务标题不能为空");
    }
    const title = body.title.trim();
    if (!isOrigin(body.originSource)) {
      throw new ApiError(400, "invalid_origin_source", "originSource 不合法");
    }
    const originSource = body.originSource;

    let complexity: TaskComplexity | undefined;
    if (body.complexity !== undefined) {
      if (!isComplexity(body.complexity)) {
        throw new ApiError(400, "invalid_complexity", "complexity 必须是 simple、medium 或 complex");
      }
      complexity = body.complexity;
    }
    let riskTier: TaskRiskTier | undefined;
    if (body.riskTier !== undefined) {
      if (!isRiskTier(body.riskTier)) {
        throw new ApiError(400, "invalid_risk_tier", "riskTier 必须是 trivial、low、medium 或 high");
      }
      riskTier = body.riskTier;
    }
    let formation: FormationMode | undefined;
    if (body.formation !== undefined) {
      if (!isFormation(body.formation)) {
        throw new ApiError(400, "invalid_formation", "formation 不合法");
      }
      formation = body.formation;
    }
    if (body.autoAdvance !== undefined) {
      assertBoolean(body.autoAdvance, "invalid_auto_advance", "autoAdvance");
    }
    if (body.skipAudit !== undefined) {
      assertBoolean(body.skipAudit, "invalid_skip_audit", "skipAudit");
    }
    const explicitHost = parseAdmitTargetHost(body.targetHost);
    let focusGateStatus: "allowed" | "deferred" | "none" = "none";
    if (body.focusGateStatus !== undefined) {
      if (!isFocusGate(body.focusGateStatus)) {
        throw new ApiError(400, "invalid_focus_gate", "focusGateStatus 必须是 allowed、deferred 或 none");
      }
      focusGateStatus = body.focusGateStatus;
    }
    let focusGateReason: string | null = null;
    if (body.focusGateReason !== undefined && body.focusGateReason !== null) {
      if (typeof body.focusGateReason !== "string") {
        throw new ApiError(400, "invalid_focus_gate", "focusGateReason 必须是字符串或 null");
      }
      focusGateReason = body.focusGateReason.trim() || null;
    }
    if (body.description !== undefined && typeof body.description !== "string") {
      throw new ApiError(400, "invalid_description", "description 必须是字符串");
    }
    if (body.verifyCommand !== undefined && typeof body.verifyCommand !== "string") {
      throw new ApiError(400, "invalid_verify_command", "verifyCommand 必须是字符串");
    }
    if (body.sourceRef !== undefined && body.sourceRef !== null && typeof body.sourceRef !== "string") {
      throw new ApiError(400, "invalid_source_ref", "sourceRef 必须是字符串或 null");
    }
    if (body.priority !== undefined) {
      if (typeof body.priority !== "number" || !Number.isInteger(body.priority) || body.priority < 1 || body.priority > 10) {
        throw new ApiError(400, "invalid_priority", "priority 必须是 1–10 的整数");
      }
    }
    if (body.tags !== undefined) {
      if (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string")) {
        throw new ApiError(400, "invalid_tags", "tags 必须是字符串数组");
      }
    }
    const referenceRepos = parseReferenceRepos(body.referenceRepos);
    const gtmSource = parseGtmSource(body.gtmSource);

    const isIntake = originSource === "intake_chat";
    let autopilotOn = false;
    if (!isIntake) {
      autopilotOn = this.deps.isAutopilotEnabled?.() === true;
    }
    const autoAdvanceEligible = isIntake
      ? body.autoAdvance !== false
      : autopilotOn && body.autoAdvance === true && focusGateStatus !== "deferred";

    const classified = classifyTaskInput({
      title,
      description: typeof body.description === "string" ? body.description : undefined,
      project,
      referenceReposCount: referenceRepos.length,
      complexity,
      riskTier,
      formation,
    });
    const policy = this.getRepoPolicy(project);
    const herdrFlow = body.herdrFlow ? sanitizeHerdrFlowParams(body.herdrFlow) : null;
    const executorId = typeof body.executorId === "string" && body.executorId.trim() ? body.executorId.trim() : null;
    const targetHost = explicitHost || herdrFlow?.host || policy.defaultHost.trim() || "auto";
    const metadata: Record<string, unknown> = {
      pipeline: {
        originSource,
        complexity: classified.complexity,
        riskTier: classified.riskTier,
        formation: herdrFlow?.mode ?? classified.formation,
        targetHost,
        executorId,
        herdrFlow,
        autoAdvanceEligible,
        focusGateStatus,
        focusGateReason,
        protectedRepo: policy.protectedRepo,
        gtmSource,
        design: null,
        execution: null,
        skipAudit: Boolean(body.skipAudit ?? herdrFlow?.skipAudit),
        suggestedFormation: classified.suggestedFormation,
      },
      referenceRepos,
    };

    const created = this.deps.taskPlanning.createTask({
      project,
      title,
      description: typeof body.description === "string" ? body.description : undefined,
      verifyCommand: typeof body.verifyCommand === "string" ? body.verifyCommand : undefined,
      priority: typeof body.priority === "number" ? body.priority : undefined,
      tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
      sourceRef: body.sourceRef === undefined ? undefined : (body.sourceRef as string | null),
      status: "todo",
      metadata,
    });

    if (!autoAdvanceEligible) {
      return {
        task: created,
        stage: mapTaskStatusToPipelineStage(created.status, created.metadata),
        autoAdvanced: false,
      };
    }

    const advanced = await this.advanceFromTodo(
      created.id,
      isIntake
        ? { targetStage: classified.complexity === "complex" ? "design" : "working" }
        : undefined,
    );
    return { task: advanced.task, stage: advanced.stage, autoAdvanced: true };
  }

  async ingestCentralTask(rawInput: unknown): Promise<CentralTaskIngestResult> {
    const parsed = CentralTaskIngestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ApiError(
        400,
        "invalid_central_intake",
        parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      );
    }
    const input = parsed.data;
    const sourceRef = `agent-home:${input.externalRef}`;
    const existing = this.deps.taskPlanning
      .listTasks({ includeSubtasks: true })
      .find((t) => (t.sourceRef ?? "").trim() === sourceRef);

    if (existing) {
      const pipe = extractTaskPipelineMetadata(existing.metadata, existing.sourceRef);
      const stage = mapTaskStatusToPipelineStage(existing.status, existing.metadata);
      const started =
        stage === "working" ||
        stage === "finish" ||
        Boolean(pipe.directDispatch && pipe.directDispatch.status !== "queued");
      const rawPipe = asRecord(asRecord(existing.metadata)?.pipeline);
      const queued =
        pipe.directDispatch?.status === "queued" || (!started && stage === "todo" && rawPipe?.autoQueue === true);
      return {
        ok: true,
        deduplicated: true,
        started,
        queued,
        stage,
        taskId: existing.id,
        externalRef: input.externalRef,
        formation: pipe.formation,
        complexity: pipe.complexity,
        riskTier: pipe.riskTier,
      };
    }

    const repoPath = input.repoPath || null;
    const repoBasename = repoPath ? basename(repoPath).trim().slice(0, 120) : "";
    const project = input.project.trim() || repoBasename || "default";
    const priorityMap: Record<"P0" | "P1" | "P2" | "P3", number> = {
      P0: 10,
      P1: 8,
      P2: 5,
      P3: 3,
    };
    const mappedPriority = priorityMap[input.priority];

    const classified = classifyTaskInput({
      title: input.title,
      description: input.description,
      project,
      complexity: input.complexity,
      riskTier: input.riskTier,
      formation: input.formation,
    });
    const policy = this.getRepoPolicy(project);
    const sanitizedFlow = sanitizeHerdrFlowParams({
      ...(repoPath ? { cwd: repoPath } : {}),
      ...(input.formation !== "auto" ? { mode: input.formation } : {}),
      ...(input.targetHost && input.targetHost !== "auto" ? { host: input.targetHost } : {}),
      ...(input.verifyCommand ? { verify: input.verifyCommand } : {}),
    });
    const herdrFlow = Object.keys(sanitizedFlow).length > 0 ? sanitizedFlow : null;
    const targetHost = (input.targetHost && input.targetHost.trim()) || policy.defaultHost.trim() || "auto";
    const formation: FormationMode = input.formation !== "auto" ? input.formation : classified.formation;
    const requesterBotId = input.requesterBotId || null;
    const sessionId = input.sessionId || null;
    const goalId = input.goalId || null;
    const callbackUrl = input.callbackUrl || null;

    const metadata: Record<string, unknown> = {
      pipeline: {
        originSource: "intake_chat" as TaskOriginSource,
        complexity: classified.complexity,
        riskTier: classified.riskTier,
        formation,
        targetHost,
        executorId: null,
        herdrFlow,
        resolvedRepoPath: repoPath,
        autoAdvanceEligible: input.autoStart,
        autoQueue: input.autoQueue,
        focusGateStatus: "none",
        focusGateReason: null,
        protectedRepo: policy.protectedRepo,
        gtmSource: null,
        design: null,
        execution: null,
        skipAudit: false,
        suggestedFormation: classified.suggestedFormation,
        requesterBotId,
        sessionId,
        goalId,
        callbackUrl,
        repoPath,
      },
      centralIntake: {
        externalRef: input.externalRef,
        requesterBotId,
        sessionId,
        goalId,
        callbackUrl,
        autoQueue: input.autoQueue,
        repoPath,
      },
    };

    const created = this.deps.taskPlanning.createTask({
      project,
      title: input.title,
      description: input.description.slice(0, 10_000),
      verifyCommand: input.verifyCommand,
      priority: mappedPriority,
      sourceRef,
      status: "todo",
      metadata,
    });

    let currentTask = created;
    let started = false;
    if (input.autoStart && classified.complexity !== "complex") {
      const advanced = await this.advanceFromTodo(created.id, { targetStage: "working" });
      currentTask = advanced.task;
      started = true;
    }

    const stage = mapTaskStatusToPipelineStage(currentTask.status, currentTask.metadata);
    const pipeAfter = extractTaskPipelineMetadata(currentTask.metadata, currentTask.sourceRef);
    const queued = pipeAfter.directDispatch?.status === "queued" || (!started && input.autoQueue && stage === "todo");
    return {
      ok: true,
      deduplicated: false,
      started,
      queued,
      stage,
      taskId: currentTask.id,
      externalRef: input.externalRef,
      formation: pipeAfter.formation,
      complexity: pipeAfter.complexity,
      riskTier: pipeAfter.riskTier,
    };
  }

  async advanceFromTodo(taskId: string, opts?: AdvanceFromTodoOptions): Promise<AdvanceTaskResult> {
    const id = this.requireTaskId(taskId);
    if (opts?.targetStage !== undefined && opts.targetStage !== "design" && opts.targetStage !== "working") {
      throw new ApiError(400, "invalid_target_stage", "targetStage 必须是 design 或 working");
    }
    if (opts?.formation !== undefined && !isFormation(opts.formation)) {
      throw new ApiError(400, "invalid_formation", "formation 不合法");
    }
    if (opts?.riskTier !== undefined && !isRiskTier(opts.riskTier)) {
      throw new ApiError(400, "invalid_risk_tier", "riskTier 必须是 trivial、low、medium 或 high");
    }
    if (opts?.targetHost !== undefined) {
      parseRequiredHost(opts.targetHost, "invalid_target_host", "targetHost");
    }
    if (opts?.skipAudit !== undefined) {
      assertBoolean(opts.skipAudit, "invalid_skip_audit", "skipAudit");
    }
    if (opts?.maxFixRounds !== undefined && !isMaxFixRounds(opts.maxFixRounds)) {
      throw new ApiError(400, "invalid_max_fix_rounds", "maxFixRounds 必须是 1–20 的整数");
    }

    const existing = this.deps.taskPlanning.getTask(id);
    const meta = asRecord(existing.metadata) ?? {};
    const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
    if (opts?.formation !== undefined) pipeline.formation = opts.formation;
    if (opts?.riskTier !== undefined) pipeline.riskTier = opts.riskTier;
    if (opts?.targetHost !== undefined) pipeline.targetHost = opts.targetHost.trim();
    if (opts?.skipAudit !== undefined) pipeline.skipAudit = opts.skipAudit;
    if (opts?.maxFixRounds !== undefined) pipeline.maxFixRounds = opts.maxFixRounds;
    if (opts?.executorId !== undefined) {
      pipeline.executorId = typeof opts.executorId === "string" && opts.executorId.trim() ? opts.executorId.trim() : null;
    }
    if (opts?.herdrFlow !== undefined) {
      const nextFlow = opts.herdrFlow ? sanitizeHerdrFlowParams(opts.herdrFlow) : null;
      pipeline.herdrFlow = nextFlow;
      if (nextFlow?.mode) pipeline.formation = nextFlow.mode;
      if (nextFlow?.host) pipeline.targetHost = nextFlow.host;
    }

    const complexity: TaskComplexity = isComplexity(pipeline.complexity) ? pipeline.complexity : "medium";
    const targetStage: "design" | "working" =
      opts?.targetStage ?? (complexity === "complex" ? "design" : "working");

    if (targetStage === "working") {
      if (existing.status !== "todo" && existing.status !== "designing") {
        throw new ApiError(409, "pipeline_stage", `任务当前状态为 ${existing.status}，仅 todo 或 designing 可以推进到 working`);
      }
    } else if (existing.status !== "todo") {
      throw new ApiError(409, "pipeline_stage", `任务当前状态为 ${existing.status}，仅 todo 可以推进`);
    }

    const nextMetadata: Record<string, unknown> = { ...meta, pipeline };

    if (targetStage === "design") {
      if (this.deps.startDesign) {
        this.deps.taskPlanning.updateTask(id, { metadata: nextMetadata });
        await this.deps.startDesign(id);
        let fresh = this.deps.taskPlanning.getTask(id);
        if (fresh.status === "todo") {
          fresh = this.deps.taskPlanning.updateTask(id, { status: "designing" });
        }
        return { task: fresh, stage: mapTaskStatusToPipelineStage(fresh.status, fresh.metadata) };
      }
      const updated = this.deps.taskPlanning.updateTask(id, { status: "designing", metadata: nextMetadata });
      return { task: updated, stage: mapTaskStatusToPipelineStage(updated.status, updated.metadata) };
    }

    if (this.deps.launchWorking) {
      this.deps.taskPlanning.updateTask(id, { metadata: nextMetadata });
      await this.deps.launchWorking(id, buildLaunchOptions(pipeline));
      let fresh = this.deps.taskPlanning.getTask(id);
      if (fresh.status === "todo" || fresh.status === "designing") {
        fresh = this.deps.taskPlanning.updateTask(id, { status: "in_progress" });
      }
      return { task: fresh, stage: mapTaskStatusToPipelineStage(fresh.status, fresh.metadata) };
    }
    const updated = this.deps.taskPlanning.updateTask(id, { status: "in_progress", metadata: nextMetadata });
    return { task: updated, stage: mapTaskStatusToPipelineStage(updated.status, updated.metadata) };
  }

  updateTaskPipelineConfig(taskId: string, patch: UpdatePipelineConfigPatch): PlanningTask {
    const id = this.requireTaskId(taskId);
    const body = requireJsonObject(patch);
    const hasProject = body.project !== undefined;
    const hasTitle = body.title !== undefined;
    const hasDescription = body.description !== undefined;
    const hasVerifyCommand = body.verifyCommand !== undefined;
    const hasPriority = body.priority !== undefined;
    const clearExplicitCwd = body.clearExplicitCwd === true;
    const hasComplexity = body.complexity !== undefined;
    const hasRisk = body.riskTier !== undefined;
    const hasFormation = body.formation !== undefined;
    const hasHost = body.targetHost !== undefined;
    const hasSkip = body.skipAudit !== undefined;
    const hasRounds = body.maxFixRounds !== undefined;
    const hasExecutor = body.executorId !== undefined;
    const hasHerdrFlow = body.herdrFlow !== undefined;
    const existing = this.deps.taskPlanning.getTask(id);
    if (
      !hasProject &&
      !hasTitle &&
      !hasDescription &&
      !hasVerifyCommand &&
      !hasPriority &&
      !clearExplicitCwd &&
      !hasComplexity &&
      !hasRisk &&
      !hasFormation &&
      !hasHost &&
      !hasSkip &&
      !hasRounds &&
      !hasExecutor &&
      !hasHerdrFlow
    ) {
      return existing;
    }
    if (hasProject && (typeof body.project !== "string" || !body.project.trim())) {
      throw new ApiError(400, "invalid_project", "project 必须是非空字符串");
    }
    if (hasTitle && (typeof body.title !== "string" || !body.title.trim())) {
      throw new ApiError(400, "invalid_title", "title 必须是非空字符串");
    }
    if (hasDescription && typeof body.description !== "string") {
      throw new ApiError(400, "invalid_description", "description 必须是字符串");
    }
    if (hasVerifyCommand && body.verifyCommand !== null && typeof body.verifyCommand !== "string") {
      throw new ApiError(400, "invalid_verify_command", "verifyCommand 必须是字符串或 null");
    }
    if (hasPriority && (typeof body.priority !== "number" || !Number.isInteger(body.priority) || body.priority < 1 || body.priority > 10)) {
      throw new ApiError(400, "invalid_priority", "priority 必须是 1–10 的整数");
    }
    if (hasComplexity && !isComplexity(body.complexity)) {
      throw new ApiError(400, "invalid_complexity", "complexity 必须是 simple、medium 或 complex");
    }
    if (hasRisk && !isRiskTier(body.riskTier)) {
      throw new ApiError(400, "invalid_risk_tier", "riskTier 必须是 trivial、low、medium 或 high");
    }
    if (hasFormation && !isFormation(body.formation)) {
      throw new ApiError(400, "invalid_formation", "formation 不合法");
    }
    if (hasHost) parseRequiredHost(body.targetHost, "invalid_target_host", "targetHost");
    if (hasSkip) assertBoolean(body.skipAudit, "invalid_skip_audit", "skipAudit");
    if (hasRounds && !isMaxFixRounds(body.maxFixRounds)) {
      throw new ApiError(400, "invalid_max_fix_rounds", "maxFixRounds 必须是 1–20 的整数");
    }
    if (hasExecutor && body.executorId !== null && typeof body.executorId !== "string") {
      throw new ApiError(400, "invalid_executor_id", "executorId 必须是字符串或 null");
    }

    const meta = asRecord(existing.metadata) ?? {};
    const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
    if (hasComplexity) pipeline.complexity = body.complexity;
    if (hasRisk) pipeline.riskTier = body.riskTier;
    if (hasFormation) pipeline.formation = body.formation;
    if (hasHost) pipeline.targetHost = (body.targetHost as string).trim();
    if (hasSkip) pipeline.skipAudit = body.skipAudit;
    if (hasRounds) pipeline.maxFixRounds = body.maxFixRounds;
    if (hasExecutor) {
      pipeline.executorId = typeof body.executorId === "string" && body.executorId.trim() ? body.executorId.trim() : null;
    }
    if (hasHerdrFlow) {
      const nextFlow = body.herdrFlow ? sanitizeHerdrFlowParams(body.herdrFlow) : null;
      pipeline.herdrFlow = nextFlow;
      if (nextFlow?.mode) pipeline.formation = nextFlow.mode;
      else if (body.herdrFlow && !nextFlow?.mode && !hasFormation) pipeline.formation = "auto";
      if (nextFlow?.host) pipeline.targetHost = nextFlow.host;
      else if (body.herdrFlow && !nextFlow?.host && !hasHost) pipeline.targetHost = "auto";
    }
    if (clearExplicitCwd) {
      const curFlow = asRecord(pipeline.herdrFlow);
      if (curFlow && "cwd" in curFlow) {
        const cleanedFlow = { ...curFlow };
        delete cleanedFlow.cwd;
        pipeline.herdrFlow = Object.keys(cleanedFlow).length > 0 ? cleanedFlow : null;
      }
    }
    const taskPatch: Record<string, unknown> = { metadata: { ...meta, pipeline } };
    if (hasProject) taskPatch.project = (body.project as string).trim();
    if (hasTitle) taskPatch.title = (body.title as string).trim();
    if (hasDescription) taskPatch.description = (body.description as string).trim();
    if (hasVerifyCommand) taskPatch.verifyCommand = typeof body.verifyCommand === "string" ? body.verifyCommand.trim() : "";
    if (hasPriority) taskPatch.priority = body.priority;
    return this.deps.taskPlanning.updateTask(id, taskPatch);
  }

  listAvailableRepos(): AvailableRepoOption[] {
    return this.deps.listAvailableRepos?.() ?? [];
  }

  async reviseTask(taskId: string, req: ReviseTaskRequest): Promise<ReviseTaskResult> {
    const id = this.requireTaskId(taskId);
    const existing = this.deps.taskPlanning.getTask(id);
    const body = requireJsonObject(req ?? {});
    const instruction = typeof body.instruction === "string" ? body.instruction.trim().slice(0, 2000) : "";
    const targetProject = typeof body.targetProject === "string" ? body.targetProject.trim().slice(0, 120) : "";
    const targetRepoPath = typeof body.targetRepoPath === "string" ? body.targetRepoPath.trim().slice(0, 500) : "";
    const mode = body.mode === "local_cli" ? "local_cli" : "agent_home";

    const repos = this.listAvailableRepos();
    const matchedRepo =
      (targetRepoPath ? repos.find((r) => r.repoPath === targetRepoPath) : undefined) ??
      (targetProject ? repos.find((r) => r.name.toLowerCase() === targetProject.toLowerCase() || r.remoteSlug?.toLowerCase() === targetProject.toLowerCase()) : undefined);

    const effectiveTargetProject = targetProject || matchedRepo?.name || null;
    const effectiveTargetPath = targetRepoPath || matchedRepo?.repoPath || null;

    let revised: {
      project: string;
      repoPath: string | null;
      title: string;
      description: string;
      verifyCommand: string;
      priority: number;
      complexity: TaskComplexity;
      riskTier: TaskRiskTier;
      formation: FormationMode;
      providerUsed: "agent_home" | "local_pm_cli" | "heuristic";
      botName: string;
      fallbackReason: string | null;
      summary: string;
    };

    if (this.deps.reviseTaskWithBot) {
      revised = await this.deps.reviseTaskWithBot({
        task: existing,
        instruction,
        targetProject: effectiveTargetProject,
        targetRepoPath: effectiveTargetPath,
        targetRepoDescription: matchedRepo?.description ?? null,
        mode,
      });
    } else {
      const cleanTitle = existing.title.replace(/^\*\*|\*\*$/g, "").replace(/\*\*/g, "").trim() || existing.title;
      revised = {
        project: effectiveTargetProject || existing.project,
        repoPath: effectiveTargetPath,
        title: cleanTitle,
        description: instruction ? `${instruction}\n\n${existing.description || cleanTitle}` : existing.description || cleanTitle,
        verifyCommand: existing.verifyCommand || "",
        priority: existing.priority,
        complexity: "medium",
        riskTier: "medium",
        formation: "auto",
        providerUsed: "heuristic",
        botName: "规则订正",
        fallbackReason: null,
        summary: `已更新目标仓库为 ${effectiveTargetProject || existing.project}`,
      };
    }

    const finalRepo =
      (revised.repoPath ? repos.find((r) => r.repoPath === revised.repoPath) : undefined) ??
      repos.find((r) => r.name.toLowerCase() === revised.project.toLowerCase() || r.remoteSlug?.toLowerCase() === revised.project.toLowerCase());
    const finalProject = finalRepo?.name ?? revised.project;
    const finalRepoPath = effectiveTargetPath || revised.repoPath || finalRepo?.repoPath || null;

    const meta = asRecord(existing.metadata) ?? {};
    const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
    pipeline.complexity = revised.complexity;
    pipeline.riskTier = revised.riskTier;
    if (revised.formation && revised.formation !== "auto") pipeline.formation = revised.formation;
    const existingFlow = { ...(asRecord(pipeline.herdrFlow) ?? {}) };
    const existingCwd = typeof existingFlow.cwd === "string" ? existingFlow.cwd.trim() : "";
    if (finalRepo && !targetRepoPath) {
      // Bound cleanly to a known owned repo via project_exact — clear stale explicit cwd so chips stay active
      delete existingFlow.cwd;
    } else if (finalRepoPath && !finalRepo) {
      existingFlow.cwd = finalRepoPath;
    } else if (targetRepoPath && finalRepo) {
      delete existingFlow.cwd;
    }
    pipeline.herdrFlow = Object.keys(existingFlow).length > 0 ? existingFlow : null;
    pipeline.lastRevisedAt = new Date().toISOString();
    pipeline.lastRevisedBy = revised.botName;

    const updated = this.deps.taskPlanning.updateTask(id, {
      project: finalProject,
      title: revised.title,
      description: revised.description,
      verifyCommand: revised.verifyCommand,
      priority: revised.priority,
      metadata: { ...meta, pipeline },
    });

    return {
      ok: true,
      task: updated as unknown as Record<string, unknown>,
      stage: mapTaskStatusToPipelineStage(updated.status, updated.metadata),
      providerUsed: revised.providerUsed,
      botName: revised.botName,
      fallbackReason: revised.fallbackReason,
      summary: revised.summary,
      changes: {
        projectChanged: updated.project !== existing.project,
        titleChanged: updated.title !== existing.title,
        descriptionChanged: updated.description !== existing.description,
        cwdChanged: Boolean(finalRepoPath && finalRepoPath !== existingCwd),
      },
    };
  }

  private async requireCompletionGate(task: PlanningTask, prUrl?: string | null): Promise<void> {
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const direct = pipe.directDispatch;
    const delivery = direct?.delivery;
    const execution = pipe.execution;
    const closeoutRunId =
      delivery?.pendingRunId ??
      (execution?.subphase === "closing" && (!execution.closeout || execution.closeout.status === "pending")
        ? execution.runId
        : null);
    let repoPath = nullableString(direct?.repoPath)?.trim() || nullableString(pipe.herdrFlow?.cwd)?.trim() ||
      task.externalSession?.workspace?.trim() || task.classification?.canonicalWorkspace?.trim() || null;
    if (!repoPath) {
      try {
        const match = this.deps.resolveTaskRepo?.(task);
        if (match?.source !== "fallback") repoPath = match?.repoPath?.trim() || null;
        repoPath ??= this.deps.resolveRepoPath?.(task.project)?.trim() || null;
      } catch {
        // A known ppeng target still goes through the evaluator with an unresolved workspace.
      }
    }
    const targetSha = execution?.closeout?.commitSha ?? delivery?.commitSha ?? delivery?.headSha;
    const recordedFailure =
      delivery?.state === "verify_failed" ||
      delivery?.verifyPassed === false ||
      execution?.qa?.verifyPassed === false ||
      execution?.qa?.lastVerdict === "reject";
    const explicitCallbackVerdict = recordedFailure
      ? "capability_eval_degraded"
      : [
          nullableString(asRecord(direct)?.capabilityEvalVerdict),
          delivery?.auditVerdict,
          execution?.qa?.lastVerdict,
        ].find(isPpengDegradedVerdict);
    const options: EvaluatePpengGateOptions = {
      ...ppengTaskTarget(task, repoPath, prUrl, delivery?.prUrl, execution?.closeout?.prUrl),
      baseSha: direct?.baseSha ?? delivery?.baseSha,
      targetSha: closeoutRunId ? undefined : targetSha ?? (task.status === "pr_open" ? null : undefined),
      closeoutRunId,
      explicitCallbackVerdict,
    };
    const reason = await checkPpengCapabilityGate(options, this.deps.evaluatePpengGate);
    if (reason !== null) throw new ApiError(422, "capability_eval_degraded", reason);
  }

  private requireUnchangedCompletionTask(task: PlanningTask): void {
    const current = this.deps.taskPlanning.getTask(task.id);
    if (JSON.stringify(current) !== JSON.stringify(task)) {
      throw new ApiError(409, "pipeline_task_changed", "任务在完成操作期间发生变化，请重试");
    }
  }

  async completePrAndFinish(taskId: string, opts?: CompletePrOptions): Promise<CompletePrResult> {
    const id = this.requireTaskId(taskId);
    const existing = this.deps.taskPlanning.getTask(id);
    if (existing.status !== "pr_open") {
      throw new ApiError(409, "pipeline_not_pr_open", `任务当前状态为 ${existing.status}，仅 pr_open 可以完成并清场`);
    }

    let nextPrUrl: string | null | undefined;
    if (opts?.prUrl !== undefined) {
      if (opts.prUrl !== null && typeof opts.prUrl !== "string") {
        throw new ApiError(400, "invalid_pr_url", "prUrl 必须是字符串或 null");
      }
      if (typeof opts.prUrl === "string") {
        const trimmed = opts.prUrl.trim();
        if (trimmed.length > PR_URL_MAX) {
          throw new ApiError(400, "invalid_pr_url", `prUrl 不能超过 ${PR_URL_MAX} 个字符`);
        }
        nextPrUrl = trimmed || null;
      } else {
        nextPrUrl = null;
      }
    }

    let nextSummary: string | null | undefined;
    if (opts?.summary !== undefined) {
      if (opts.summary !== null && typeof opts.summary !== "string") {
        throw new ApiError(400, "invalid_summary", "summary 必须是字符串或 null");
      }
      if (typeof opts.summary === "string") {
        const trimmed = opts.summary.trim().slice(0, SUMMARY_MAX);
        nextSummary = trimmed || null;
      } else {
        nextSummary = null;
      }
    }

    await this.requireCompletionGate(existing, nextPrUrl);
    this.requireUnchangedCompletionTask(existing);

    const meta = asRecord(existing.metadata) ?? {};
    const pipeline = { ...(asRecord(meta.pipeline) ?? {}) };
    const topExecution = asRecord(meta.execution);
    const nestedExecution = asRecord(pipeline.execution);
    const existingExecution = topExecution ?? nestedExecution;
    const existingCloseout = asRecord(topExecution?.closeout) ?? asRecord(nestedExecution?.closeout);
    const preservedPolicy =
      existingCloseout?.policy === "auto_merge" || existingCloseout?.policy === "open_pr"
        ? existingCloseout.policy
        : this.closeoutModeForPolicy(this.getRepoPolicy(existing.project));
    const now = new Date().toISOString();
    const closeout: CloseoutState = {
      policy: preservedPolicy,
      status: "cleaned",
      commitSha: nullableString(existingCloseout?.commitSha),
      targetBranch: nullableString(existingCloseout?.targetBranch),
      workBranch: nullableString(existingCloseout?.workBranch),
      prUrl: nextPrUrl === undefined ? nullableString(existingCloseout?.prUrl) : nextPrUrl,
      cleanedWorktrees: true,
      cleanedBranches: true,
      cleanedTempDirs: true,
      cleanedTerminals: true,
      summary: nextSummary === undefined ? nullableString(existingCloseout?.summary) : nextSummary,
      completedAt: now,
    };
    const execution: HflowExecutionSnapshot = existingExecution
      ? {
          ...(existingExecution as unknown as HflowExecutionSnapshot),
          closeout,
          updatedAt: now,
        }
      : minimalExecution(pipeline, closeout, now);
    const nextMetadata: Record<string, unknown> = {
      ...meta,
      execution,
      pipeline: {
        ...pipeline,
        execution,
      },
    };
    const patch: { status: "done"; metadata: Record<string, unknown>; prUrl?: string | null } = {
      status: "done",
      metadata: nextMetadata,
    };
    if (nextPrUrl !== undefined) patch.prUrl = nextPrUrl;
    const updated = this.deps.taskPlanning.updateTask(id, patch);
    await this.deps.onTaskFinished?.(id, updated);
    const fresh = this.deps.taskPlanning.getTask(id);
    return { task: fresh, stage: "finish" };
  }

  async getFourStageBoard(filters?: FourStageBoardFilters): Promise<FourStageBoard> {
    const projectFilter = filters?.project?.trim() ?? "";
    const originRaw = filters?.originSource?.trim() ?? "";
    const search = filters?.search?.trim().toLowerCase() ?? "";
    if (originRaw && !isOrigin(originRaw)) {
      throw new ApiError(400, "invalid_origin_source", "originSource 不合法");
    }
    const originFilter = originRaw && isOrigin(originRaw) ? originRaw : undefined;
    const hasBoardFilter = Boolean(projectFilter || originRaw || search);

    const tasks = this.deps.taskPlanning.listTasks({
      project: projectFilter || undefined,
      includeSubtasks: filters?.includeSubtasks === true,
    });
    const slimBoardCard = (task: PlanningTask, stage: PipelineStage, pipeline: TaskPipelineMetadata): PipelineBoardCard => {
      // Avoid sending 3x duplicated 8KB terminal screen blobs per card across board/finish/archived.
      // Full live terminal logs are fetched on demand via GET /api/opc/pipeline/tasks/:id/live-status.
      let compactPipeline = pipeline;
      if (
        pipeline.directDispatch &&
        (stage === "finish" || isArchivedTaskStatus(task.status)) &&
        ((pipeline.directDispatch.lastScreen?.length ?? 0) > 400 || (pipeline.directDispatch.promptPreview?.length ?? 0) > 240)
      ) {
        compactPipeline = {
          ...pipeline,
          directDispatch: {
            ...pipeline.directDispatch,
            lastScreen: pipeline.directDispatch.lastScreen ? pipeline.directDispatch.lastScreen.slice(-400) : null,
            promptPreview: pipeline.directDispatch.promptPreview ? pipeline.directDispatch.promptPreview.slice(0, 240) : undefined,
          },
        };
      }
      const rawMeta = asRecord(task.metadata);
      let compactMeta: Record<string, unknown> | undefined = task.metadata;
      if (rawMeta && ("directDispatch" in rawMeta || "execution" in rawMeta || "pipeline" in rawMeta)) {
        const rest: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawMeta)) {
          if (k === "directDispatch" || k === "execution" || k === "pipeline") continue;
          rest[k] = v;
        }
        compactMeta = rest;
      }
      return { ...task, metadata: compactMeta, stage, pipeline: compactPipeline };
    };

    const stages: Record<PipelineStage, PipelineBoardCard[]> = {
      todo: [],
      design: [],
      working: [],
      finish: [],
    };
    const archived: PipelineBoardCard[] = [];
    for (const task of tasks) {
      const pipeline = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      if (originFilter && pipeline.originSource !== originFilter) continue;
      if (search) {
        const haystack = `${task.title}\n${task.description}\n${task.project}`.toLowerCase();
        if (!haystack.includes(search)) continue;
      }
      if (isArchivedTaskStatus(task.status)) {
        pipeline.resolvedRepoPath = pipeline.herdrFlow?.cwd?.trim() || pipeline.directDispatch?.repoPath || null;
        archived.push(slimBoardCard(task, "finish", pipeline));
        continue;
      }
      if (this.deps.resolveTaskRepo) {
        let res: TaskRepoResolution | null = null;
        try {
          res = this.deps.resolveTaskRepo(task, pipeline.herdrFlow?.cwd ?? null);
        } catch {
          res = null;
        }
        const flowCwd = pipeline.herdrFlow?.cwd?.trim() ?? null;
        let resolved = res?.repoPath ?? flowCwd;
        if (resolved == null && this.deps.resolveRepoPath) {
          try {
            resolved = this.deps.resolveRepoPath(task.project) ?? null;
          } catch {
            resolved = null;
          }
        }
        pipeline.resolvedRepoPath = resolved ?? null;
        pipeline.repoMatchSource = res?.source ?? null;
        pipeline.repoMatchReason = res?.reason ?? null;
        pipeline.repoCandidates = res?.candidates ?? [];
      } else if (this.deps.resolveRepoPath) {
        try {
          pipeline.resolvedRepoPath = pipeline.herdrFlow?.cwd?.trim() || this.deps.resolveRepoPath(task.project) || null;
        } catch {
          pipeline.resolvedRepoPath = pipeline.herdrFlow?.cwd?.trim() || null;
        }
      }
      const stage = mapTaskStatusToPipelineStage(task.status, task.metadata);
      stages[stage].push(slimBoardCard(task, stage, pipeline));
    }
    for (const stage of PIPELINE_STAGES) {
      stages[stage].sort(compareBoardCards);
    }
    archived.sort(compareArchivedCards);

    const finishAll = stages.finish;
    const finishCapped = !hasBoardFilter && finishAll.length > FINISH_CAP;
    const finish = finishCapped ? finishAll.slice(0, FINISH_CAP) : finishAll;
    const counts = {
      todo: stages.todo.length,
      design: stages.design.length,
      working: stages.working.length,
      finish: finishAll.length,
      archived: archived.length,
      total: stages.todo.length + stages.design.length + stages.working.length + finishAll.length + archived.length,
    };

    const herdrCards = [...stages.working, ...finish, ...archived, ...stages.todo, ...stages.design]
      .filter((card) => card.pipeline.directDispatch?.channel === "herdr_coding_agent" && card.pipeline.directDispatch.status !== "queued");
    const [[fleetNodes, execResult], workspaceFor] = await Promise.all([
      this.readExecutionTargets(),
      herdrCards.length ? this.deps.getHerdrWorkspaces?.() : undefined,
    ]);
    if (workspaceFor) {
      for (const card of herdrCards) card.pipeline.workspacePresence = workspaceFor(card.id, card.pipeline.directDispatch!);
    }
    const { executors, herdrMachines } = execResult;
    let defaultExecutorId = execResult.defaultExecutorId;

    let gtmStatus: unknown = null;
    try {
      gtmStatus = this.deps.getGtmStatus?.() ?? null;
    } catch {
      gtmStatus = null;
    }

    let autopilotEnabled = false;
    try {
      autopilotEnabled = this.deps.isAutopilotEnabled?.() ?? false;
    } catch {
      autopilotEnabled = false;
    }
    let autopilotSummary: unknown = null;
    try {
      autopilotSummary = this.deps.getAutopilotSummary?.() ?? null;
    } catch {
      autopilotSummary = null;
    }

    let queueFeeder: QueueLoadFeederStatusView | null = null;
    try {
      queueFeeder = (await this.deps.getQueueFeederStatus?.()) ?? null;
    } catch {
      queueFeeder = null;
    }

    const deliverySettings = this.getDeliverySettings();
    const configuredDefaultExecutorId = deliverySettings.defaultExecutorId ?? null;
    if (configuredDefaultExecutorId && executors.some((e) => e.id === configuredDefaultExecutorId && e.available)) {
      defaultExecutorId = configuredDefaultExecutorId;
    }

    return {
      stages: {
        todo: stages.todo,
        design: stages.design,
        working: stages.working,
        finish,
      },
      archived,
      counts,
      finishLimit: hasBoardFilter ? null : FINISH_CAP,
      finishCapped,
      projects: this.deps.taskPlanning.listProjects(),
      availableRepos: this.listAvailableRepos(),
      deliverySettings,
      concurrency: this.getConcurrencySnapshot([...herdrMachines, ...fleetNodes.map((node) => node.hostAlias)]),
      repoPolicies: this.listRepoPolicies(),
      fleetNodes,
      executors,
      defaultExecutorId,
      herdrMachines,
      gtmStatus,
      autopilot: {
        enabled: autopilotEnabled,
        summary: autopilotSummary,
      },
      queueFeeder,
    };
  }

  private async readExecutionTargets() {
    return Promise.all([
      (async (): Promise<FleetNodeSummary[]> => {
        if (!this.deps.getFleetNodes) return [];
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        try {
          const probe = Promise.resolve(this.deps.getFleetNodes());
          probe.catch(() => {});
          const nodes = await Promise.race<FleetNodeSummary[] | null>([
            probe,
            new Promise<null>((resolve) => {
              timeoutHandle = setTimeout(() => resolve(null), 400);
              if (typeof timeoutHandle === "object" && "unref" in timeoutHandle) timeoutHandle.unref();
            }),
          ]);
          return Array.isArray(nodes) ? nodes : [];
        } catch {
          return [];
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }
      })(),
      (async (): Promise<{ executors: PipelineExecutorOption[]; defaultExecutorId: string | null; herdrMachines: string[] }> => {
        if (!this.deps.getExecutors) return { executors: [], defaultExecutorId: null, herdrMachines: [] };
        try {
          const scan = await this.deps.getExecutors();
          return {
            executors: Array.isArray(scan.executors) ? scan.executors : [],
            defaultExecutorId: scan.defaultExecutorId ?? null,
            herdrMachines: Array.isArray(scan.herdrMachines) ? scan.herdrMachines : [],
          };
        } catch {
          return { executors: [], defaultExecutorId: null, herdrMachines: [] };
        }
      })(),
    ]);
  }

  archiveTask(taskId: string): ArchiveTaskResult {
    const id = this.requireTaskId(taskId);
    const existing = this.deps.taskPlanning.getTask(id);
    if (isArchivedTaskStatus(existing.status)) {
      return { task: existing, archived: true, stage: "finish" };
    }
    if (!isCompletedFinishStatus(existing.status)) {
      throw new ApiError(
        409,
        "pipeline_not_finished",
        `任务当前状态为 ${existing.status}，仅已完成任务可归档`,
      );
    }
    const now = new Date().toISOString();
    const meta = asRecord(existing.metadata) ?? {};
    const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
    pipeline.archivedAt = now;
    pipeline.archivedFromStatus = existing.status === "published" ? "published" : "done";
    const updated = this.deps.taskPlanning.updateTask(id, {
      status: "archived",
      metadata: { ...meta, pipeline },
    });
    return { task: updated, archived: true, stage: "finish" };
  }

  async unarchiveTask(taskId: string): Promise<ArchiveTaskResult> {
    const id = this.requireTaskId(taskId);
    const existing = this.deps.taskPlanning.getTask(id);
    if (!isArchivedTaskStatus(existing.status)) {
      throw new ApiError(
        409,
        "pipeline_not_archived",
        `任务当前状态为 ${existing.status}，仅已归档任务可取消归档`,
      );
    }
    await this.requireCompletionGate(existing);
    this.requireUnchangedCompletionTask(existing);

    const meta = asRecord(existing.metadata) ?? {};
    const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
    const archivedMeta = extractTaskPipelineMetadata(existing.metadata, existing.sourceRef);
    const restoreStatus: PlanningTask["status"] =
      archivedMeta.archivedFromStatus === "published" ? "published" : "done";
    delete pipeline.archivedAt;
    delete pipeline.archivedFromStatus;
    const nextMeta: Record<string, unknown> = { ...meta, pipeline };
    delete nextMeta.archivedAt;
    delete nextMeta.archivedFromStatus;
    const updated = this.deps.taskPlanning.updateTask(id, {
      status: restoreStatus,
      metadata: nextMeta,
    });
    return { task: updated, archived: false, stage: "finish" };
  }

  async deleteTask(taskId: string): Promise<{ ok: true; deletedIds: string[] }> {
    const id = this.requireTaskId(taskId);
    await Promise.resolve(this.deps.cleanupTaskTab?.(id)).catch(() => {});
    const res = this.deps.taskPlanning.deleteTask(id);
    return { ok: true, deletedIds: res.deletedIds };
  }

  async batchDeleteTasks(rawIds: unknown): Promise<{ ok: true; deletedIds: string[]; failedIds: Array<{ id: string; message: string }> }> {
    const taskIds = this.requireBatchIds(rawIds);
    const deletedIds: string[] = [];
    const failedIds: Array<{ id: string; message: string }> = [];
    for (const id of taskIds) {
      try {
        await Promise.resolve(this.deps.cleanupTaskTab?.(id)).catch(() => {});
        const res = this.deps.taskPlanning.deleteTask(id);
        deletedIds.push(...res.deletedIds);
      } catch (err) {
        failedIds.push({ id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return { ok: true, deletedIds: [...new Set(deletedIds)], failedIds };
  }

  async batchTransitionStage(
    rawIds: unknown,
    rawStage: unknown,
  ): Promise<{ ok: true; targetStage: PipelineStage; updatedIds: string[]; failedIds: Array<{ id: string; message: string }> }> {
    const taskIds = this.requireBatchIds(rawIds);
    if (!isEnumValue(rawStage, PIPELINE_STAGES)) {
      throw new ApiError(400, "invalid_target_stage", "targetStage 必须是 todo、design、working 或 finish");
    }
    const targetStage = rawStage;
    const statusForStage: Record<PipelineStage, PlanningTask["status"]> = {
      todo: "todo",
      design: "designing",
      working: "in_progress",
      finish: "done",
    };
    const nextStatus = statusForStage[targetStage];
    const updatedIds: string[] = [];
    const failedIds: Array<{ id: string; message: string }> = [];

    for (const id of taskIds) {
      try {
        const existing = this.deps.taskPlanning.getTask(id);
        if (targetStage === "finish") {
          await this.requireCompletionGate(existing);
          this.requireUnchangedCompletionTask(existing);
        }
        const wasArchived = isArchivedTaskStatus(existing.status);
        const archivedMeta = wasArchived ? extractTaskPipelineMetadata(existing.metadata, existing.sourceRef) : null;
        const meta = asRecord(existing.metadata) ?? {};
        const nextMeta: Record<string, unknown> = { ...meta };
        if (wasArchived) {
          delete nextMeta.archivedAt;
          delete nextMeta.archivedFromStatus;
          const archivedPipe = asRecord(nextMeta.pipeline);
          if (archivedPipe) {
            const cleanedPipe: Record<string, unknown> = { ...archivedPipe };
            delete cleanedPipe.archivedAt;
            delete cleanedPipe.archivedFromStatus;
            nextMeta.pipeline = cleanedPipe;
          }
        }
        if (targetStage === "todo") {
          const topDesign = asRecord(nextMeta.design);
          if (topDesign && typeof topDesign.status === "string" && ["researching", "grilling", "await_signoff"].includes(topDesign.status)) {
            nextMeta.design = { ...topDesign, status: "idle" };
          }
          const pipe = asRecord(nextMeta.pipeline);
          if (pipe) {
            const pipeDesign = asRecord(pipe.design);
            if (pipeDesign && typeof pipeDesign.status === "string" && ["researching", "grilling", "await_signoff"].includes(pipeDesign.status)) {
              nextMeta.pipeline = { ...pipe, design: { ...pipeDesign, status: "idle" } };
            }
          }
        }
        if (targetStage === "todo") {
          await Promise.resolve(this.deps.cleanupTaskTab?.(id)).catch(() => {});
        }
        const resolvedStatus: PlanningTask["status"] =
          targetStage === "finish" && wasArchived && archivedMeta?.archivedFromStatus === "published"
            ? "published"
            : nextStatus;
        const updated = this.deps.taskPlanning.updateTask(id, {
          status: resolvedStatus,
          metadata: nextMeta,
        });
        if (targetStage === "finish") {
          await Promise.resolve().then(() => this.deps.cleanupTaskTab?.(id)).catch(() => {});
          if (!(wasArchived && existing.completedAt)) {
            await Promise.resolve(this.deps.onTaskFinished?.(id, updated)).catch(() => {});
          }
        }
        updatedIds.push(id);
      } catch (err) {
        failedIds.push({ id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return { ok: true, targetStage, updatedIds, failedIds };
  }

  rebindTodoRepos(opts?: { dryRun?: boolean; includeDesign?: boolean }): {
    ok: true;
    dryRun: boolean;
    scanned: number;
    updatedCount: number;
    items: Array<{
      taskId: string;
      title: string;
      fromProject: string;
      toProject: string;
      repoPath: string;
      reason: string;
    }>;
  } {
    const dryRun = Boolean(opts?.dryRun);
    if (!this.deps.resolveTaskRepo) {
      return { ok: true, dryRun, scanned: 0, updatedCount: 0, items: [] };
    }
    const allowedStatuses = new Set(opts?.includeDesign ? ["todo", "designing"] : ["todo"]);
    const tasks = this.deps.taskPlanning
      .listTasks({ includeSubtasks: false })
      .filter((t) => allowedStatuses.has(t.status));
    const items: Array<{
      taskId: string;
      title: string;
      fromProject: string;
      toProject: string;
      repoPath: string;
      reason: string;
    }> = [];
    let scanned = 0;

    for (const task of tasks) {
      if (!isUmbrellaProjectName(task.project)) continue;
      scanned += 1;
      const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const existingCwd = pipe.herdrFlow?.cwd?.trim() || "";
      const existingLeaf = existingCwd ? existingCwd.split("/").filter(Boolean).at(-1) ?? "" : "";
      if (existingCwd && !isUmbrellaProjectName(existingLeaf)) {
        // Respect explicit user-specified non-fallback cwd
        continue;
      }
      const res = this.deps.resolveTaskRepo(task, null);
      if (!res || res.source !== "content_match" || !res.repoPath || !res.repoName) continue;
      if (isUmbrellaProjectName(res.repoName)) continue;

      items.push({
        taskId: task.id,
        title: task.title,
        fromProject: task.project,
        toProject: res.repoName,
        repoPath: res.repoPath,
        reason: res.reason,
      });

      if (!dryRun) {
        const meta = asRecord(task.metadata) ?? {};
        const nextPipe: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
        if (existingCwd && isUmbrellaProjectName(existingLeaf)) {
          const nextFlow = { ...(asRecord(nextPipe.herdrFlow) ?? {}) };
          delete nextFlow.cwd;
          nextPipe.herdrFlow = nextFlow;
        }
        nextPipe.repoMatchSource = res.source;
        nextPipe.repoMatchReason = res.reason;
        nextPipe.autoReboundFrom = task.project;
        this.deps.taskPlanning.updateTask(task.id, {
          project: res.repoName,
          metadata: { ...meta, pipeline: nextPipe },
        });
      }
    }

    return { ok: true, dryRun, scanned, updatedCount: items.length, items };
  }

  private requireBatchIds(rawIds: unknown): string[] {
    if (!Array.isArray(rawIds)) {
      throw new ApiError(400, "invalid_task_ids", "taskIds 必须是非空字符串数组");
    }
    const ids = [...new Set(rawIds.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean))];
    if (ids.length === 0) {
      throw new ApiError(400, "empty_task_ids", "请至少选择 1 个任务");
    }
    if (ids.length > 100) {
      throw new ApiError(400, "too_many_task_ids", "单次批量操作最多支持 100 个任务");
    }
    return ids;
  }

  private requireProject(project: string): string {
    if (typeof project !== "string" || !project.trim()) {
      throw new ApiError(400, "project_required", "project 不能为空");
    }
    return project.trim();
  }

  private requireTaskId(taskId: string): string {
    if (typeof taskId !== "string" || !taskId.trim()) {
      throw new ApiError(400, "task_id_required", "任务 ID 不能为空");
    }
    return taskId.trim();
  }

  private closeoutModeForPolicy(policy: RepoCloseoutPolicyRecord): CloseoutPolicyMode {
    return policy.protectedRepo ? "open_pr" : "auto_merge";
  }

  private mergeRepoPolicy(
    repo: string,
    base: PolicyRow | null,
    override: RepoDeliveryOverrideRow | null,
  ): RepoCloseoutPolicyRecord {
    const protectedRepo = base ? sqlFlag(base.protected) : false;
    const autoPush = base ? sqlFlag(base.auto_push) : false;
    const defaultHost =
      base && typeof base.default_host === "string" && base.default_host.trim() ? base.default_host : "auto";
    let closeoutMode: RepoCloseoutOverride =
      override && isEnumValue(override.closeout_mode, REPO_CLOSEOUT_OVERRIDES) ? override.closeout_mode : "inherit";
    if (closeoutMode === "inherit") {
      if (protectedRepo) closeoutMode = "open_pr";
      else if (autoPush) closeoutMode = "auto_merge_push";
    }
    const qualityGate: RepoQualityGateOverride =
      override && isEnumValue(override.quality_gate, REPO_QUALITY_GATE_OVERRIDES) ? override.quality_gate : "inherit";
    const rawVerify =
      override && typeof override.default_verify_command === "string" ? override.default_verify_command.trim() : "";
    const baseUpdated = base && typeof base.updated_at === "string" ? base.updated_at : "";
    const ovUpdated = override && typeof override.updated_at === "string" ? override.updated_at : "";
    return {
      repo,
      protectedRepo: protectedRepo || closeoutMode === "open_pr",
      autoPush: autoPush || closeoutMode === "auto_merge_push",
      defaultHost,
      closeoutMode,
      qualityGate,
      defaultVerifyCommand: rawVerify || null,
      updatedAt: ovUpdated > baseUpdated ? ovUpdated : baseUpdated,
    };
  }

  private readPolicyRow(repo: string): PolicyRow | null {
    const row = this.deps.db
      .prepare(
        `SELECT repo, protected, auto_push, default_host, updated_at
         FROM opc_repo_policies
         WHERE repo = ?`,
      )
      .get(repo) as PolicyRow | undefined;
    return row ?? null;
  }

  private readDeliveryOverrideRow(repo: string): RepoDeliveryOverrideRow | null {
    const row = this.deps.db
      .prepare(
        `SELECT repo, closeout_mode, quality_gate, default_verify_command, updated_at
         FROM opc_repo_delivery_overrides
         WHERE repo = ?`,
      )
      .get(repo) as RepoDeliveryOverrideRow | undefined;
    return row ?? null;
  }
}

export function registerExecutionPipelineRoutes(
  app: Hono,
  service: ExecutionPipelineService,
  requireUser: (c: Context) => unknown,
  submitToken?: string,
): void {
  const base = "/api/opc/pipeline";
  const { permits } = submitAuth(submitToken);
  const guard = async (c: Context, next: () => Promise<void>) => {
    if (!permits(c)) requireUser(c);
    c.header("Cache-Control", "no-store");
    await next();
  };
  app.use(base, guard);
  app.use(`${base}/*`, guard);

  app.get(`${base}/board`, async (c) => {
    const includeRaw = c.req.query("includeSubtasks");
    const board = await service.getFourStageBoard({
      project: c.req.query("project"),
      originSource: c.req.query("originSource"),
      search: c.req.query("search"),
      includeSubtasks: includeRaw === "1" || includeRaw === "true",
    });
    return c.json(board);
  });

  app.get(`${base}/concurrency`, async (c) => c.json(await service.readConcurrency()));

  app.patch(`${base}/concurrency`, async (c) => {
    const patch = requireJsonObject(await readJsonBody(c)) as PipelineConcurrencyPatch;
    return c.json(await service.updateConcurrency(patch));
  });

  app.post(`${base}/admit`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c));
    const result = await service.admitTask(body as unknown as AdmitTaskInput);
    return c.json(result, 201);
  });

  app.post(`${base}/central-intake`, async (c) => {
    const body = await readJsonBody(c);
    const result = await service.ingestCentralTask(body);
    return c.json(result, result.deduplicated ? 200 : 201);
  });

  app.post(`${base}/tasks/batch-delete`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c));
    const result = await service.batchDeleteTasks(body.taskIds ?? body.ids);
    return c.json(result);
  });

  app.post(`${base}/tasks/batch-stage`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c));
    const result = await service.batchTransitionStage(body.taskIds ?? body.ids, body.targetStage ?? body.stage);
    return c.json(result);
  });

  app.get(`${base}/repos`, (c) => {
    return c.json({ repos: service.listAvailableRepos() });
  });

  app.post(`${base}/tasks/rebind-repos`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c, true));
    const result = service.rebindTodoRepos({
      dryRun: body.dryRun === true,
      includeDesign: body.includeDesign === true,
    });
    return c.json(result);
  });

  app.delete(`${base}/tasks/:id`, async (c) => {
    const result = await service.deleteTask(c.req.param("id"));
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/advance`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c, true));
    const result = await service.advanceFromTodo(c.req.param("id"), body as AdvanceFromTodoOptions);
    return c.json(result);
  });

  app.patch(`${base}/tasks/:id/config`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c));
    const task = service.updateTaskPipelineConfig(c.req.param("id"), body as UpdatePipelineConfigPatch);
    return c.json({ task });
  });

  app.post(`${base}/tasks/:id/revise`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c, true));
    const result = await service.reviseTask(c.req.param("id"), body as ReviseTaskRequest);
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/complete-pr`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c, true));
    const result = await service.completePrAndFinish(c.req.param("id"), body as CompletePrOptions);
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/archive`, (c) => {
    const result = service.archiveTask(c.req.param("id"));
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/unarchive`, async (c) => {
    const result = await service.unarchiveTask(c.req.param("id"));
    return c.json(result);
  });

  app.get(`${base}/delivery-settings`, (c) => {
    return c.json({
      settings: service.getDeliverySettings(),
      repoPolicies: service.listRepoPolicies(),
    });
  });

  app.put(`${base}/delivery-settings`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c));
    const patch: Partial<Omit<PipelineDeliverySettings, "updatedAt">> = {};
    if ("defaultCloseoutMode" in body) patch.defaultCloseoutMode = body.defaultCloseoutMode as DeliveryCloseoutMode;
    if ("qualityGate" in body) patch.qualityGate = body.qualityGate as DeliveryQualityGate;
    if ("defaultExecutorId" in body) patch.defaultExecutorId = body.defaultExecutorId as string | null;
    if ("autoSyncFinish" in body) patch.autoSyncFinish = body.autoSyncFinish as boolean;
    if ("autoFallbackApply" in body) patch.autoFallbackApply = body.autoFallbackApply as boolean;
    if ("fallbackAuditOnError" in body) patch.fallbackAuditOnError = body.fallbackAuditOnError as boolean;
    if ("autoCleanupHerdrTab" in body) patch.autoCleanupHerdrTab = body.autoCleanupHerdrTab as boolean;
    return c.json({ settings: service.setDeliverySettings(patch) });
  });

  app.get(`${base}/repo-policies`, (c) => {
    return c.json({ policies: service.listRepoPolicies() });
  });

  app.put(`${base}/repo-policies`, async (c) => {
    const body = requireJsonObject(await readJsonBody(c));
    const project = typeof body.project === "string" ? body.project : typeof body.repo === "string" ? body.repo : "";
    const patch: Partial<
      Pick<
        RepoCloseoutPolicyRecord,
        "protectedRepo" | "autoPush" | "defaultHost" | "closeoutMode" | "qualityGate" | "defaultVerifyCommand"
      >
    > = {};
    if ("protectedRepo" in body) patch.protectedRepo = body.protectedRepo as boolean;
    if ("autoPush" in body) patch.autoPush = body.autoPush as boolean;
    if ("defaultHost" in body) patch.defaultHost = body.defaultHost as string;
    if ("closeoutMode" in body) patch.closeoutMode = body.closeoutMode as RepoCloseoutOverride;
    if ("qualityGate" in body) patch.qualityGate = body.qualityGate as RepoQualityGateOverride;
    if ("defaultVerifyCommand" in body) patch.defaultVerifyCommand = body.defaultVerifyCommand as string | null;
    return c.json(service.setRepoPolicy(project, patch));
  });
}
