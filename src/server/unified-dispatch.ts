import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { AgentCandidateScore } from "../domains/resources/index.ts";
import type { ResourcesDepartment } from "../domains/resources/index.ts";
import type { AgentExecutionHost, AgentRecord, AgentRunRecord } from "../dark-factory-types.ts";
import type { AssetRecord, MainlineRecord, ProductRecord } from "../kernel/types.ts";
import type { OpcKernel } from "../kernel/index.ts";
import type {
  LaunchConsolidationPlanResult,
  PromoteLinkToTaskInput,
  PromoteLinkToTaskResult,
  RepoEvolutionAutopilotTickOptions,
  RepoEvolutionAutopilotTickResult,
  RepoEvolutionStats,
  UpdateRepoEvolutionConfigInput,
} from "../repo-evolution-types.ts";
import type { PlanningTask, PlanningTaskWithSubtasks } from "../task-planning-types.ts";
import {
  LOAD_BALANCE_STRATEGY_LABELS,
  type AgentLoadPoolItem,
  type AgentPoolSnapshot,
  type AutopilotConfig,
  type AutopilotCycleSummary,
  type AutopilotStatusResponse,
  type DispatchedRunReceipt,
  type LoadBalanceStrategy,
  type MultiRepoWorkstreamSummary,
  type MultiRepoWorkstreamTaskBrief,
  type PlannedDispatchTaskPreview,
  type ReferenceRepoContext,
  type UnifiedDispatchMode,
  type UnifiedDispatchPreviewResult,
  type UnifiedDispatchSubmitInput,
  type UnifiedDispatchSubmitResult,
  type UpdateAutopilotConfigInput,
} from "../unified-dispatch-types.ts";
import type { DarkFactoryStore } from "./dark-factory.ts";
import { ApiError } from "./logic.ts";
import type { RepoEvolutionService } from "./repo-evolution.ts";
import type { TaskPlanningStore } from "./task-planning.ts";
import { submitAuth } from "./workflow/http.ts";

export interface UnifiedDispatchOptions {
  db: DatabaseSync;
  kernel: OpcKernel;
  taskPlanning: TaskPlanningStore;
  darkFactory: DarkFactoryStore;
  resources: ResourcesDepartment;
  repoEvolution?: RepoEvolutionService | null;
  resolveRepoPath?: (project: string) => string | null;
  nowFn?: () => number;
}

interface ResolvedProject {
  project: string;
  assetId: string | null;
  mainlineId: string | null;
  repoPath: string | null;
  verifyCommand: string;
}

interface EvolutionBridge {
  updateConfig(input: UpdateRepoEvolutionConfigInput): Promise<unknown>;
  getStats(): Promise<RepoEvolutionStats>;
  promoteLinkToTask?(linkId: string, input: PromoteLinkToTaskInput): Promise<PromoteLinkToTaskResult>;
  launchConsolidationPlan?(
    primitiveId: string,
    input: {
      itemId: string;
      upstreamProject?: string;
      upstreamRepoPath?: string;
      dispatchImmediately?: boolean;
      autoCreatePr?: boolean;
      note?: string;
    },
  ): Promise<LaunchConsolidationPlanResult>;
  runAutopilotTick?(options: RepoEvolutionAutopilotTickOptions): Promise<RepoEvolutionAutopilotTickResult>;
}

interface QuotaWindow {
  reportedRemaining: number | null;
  resetsAt: string | null;
}

interface QuotaTool {
  tool: string;
  name: string;
  diagnostic: string | null;
  windows: QuotaWindow[];
}

interface ManualQuotaPlan {
  name: string;
  reportedRemaining: number | null;
  capacity: number | null;
  unit: string | null;
  resetsAt: string | null;
}

interface QuotaSnap {
  matchedTool: string | null;
  diagnostic: string | null;
  remainingPct: number | null;
  resetsAt: string | null;
  urgencyBonus: number;
}

interface NormalizedDispatchInput {
  mode: UnifiedDispatchMode;
  title: string;
  description: string;
  project: string;
  repoPath: string;
  verifyCommand: string;
  priority: number;
  tags: string[];
  requiredCapabilities: string[];
  referenceRepos: ReferenceRepoContext[];
  upstreamProject: string;
  upstreamRepoPath: string;
  upstreamTitle: string;
  upstreamDescription: string;
  upstreamVerifyCommand: string;
  downstreamRepos: Array<{
    project: string;
    repoPath: string;
    title: string;
    description: string;
    verifyCommand: string;
    requiredCapabilities: string[];
  }>;
  linkId: string;
  primitiveId: string;
  itemId: string;
  strategy?: LoadBalanceStrategy;
  pinnedAgentId: string;
  autoCreatePr?: boolean;
  executionHost?: AgentExecutionHost;
  isEmergencyBug: boolean;
  dispatchImmediately: boolean;
}

interface PreparedNode {
  role: "single" | "upstream" | "downstream";
  project: string;
  title: string;
  description: string;
  dependsOnIndices: number[];
  resolvedRepoPath: string | null;
  verifyCommand: string;
  requiredCapabilities: string[];
  assetId: string | null;
  mainlineId: string | null;
  recommendedAgentId: string | null;
  recommendedAgentName: string | null;
  routingReason: string;
  score: number;
}

interface PreparedDispatch {
  mode: UnifiedDispatchMode;
  strategy: LoadBalanceStrategy;
  resolvedProject: string;
  resolvedRepoPath: string | null;
  chosenAgent: UnifiedDispatchPreviewResult["chosenAgent"];
  candidateScores: AgentLoadPoolItem[];
  nodes: PreparedNode[];
  warnings: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FAILOVER_LIMIT = 3;
const STRATEGY_VALUES = ["balanced", "least_loaded", "quota_first", "pinned"] as const;
const AUTOMATION_VALUES = ["mailbox_review", "auto_opportunity", "full_auto"] as const;

const updateConfigSchema = z.object({
  enabled: z.boolean().optional(),
  automationMode: z.enum(AUTOMATION_VALUES).optional(),
  autoSyncIntervalHours: z.number().int().min(1).max(168).optional(),
  autoAnalyzeTopK: z.number().int().min(1).max(20).optional(),
  autoDispatchEnabled: z.boolean().optional(),
  autoCreatePr: z.boolean().optional(),
  autoMultiRepoUnlock: z.boolean().optional(),
  maxConcurrentAutopilotRuns: z.number().int().min(1).max(20).optional(),
  loadBalanceStrategy: z.enum(STRATEGY_VALUES).optional(),
});

const referenceRepoSchema = z.object({
  name: z.string().trim().min(1).max(160),
  repoPath: z.string().trim().min(1).max(500),
  branch: z.string().trim().max(200).nullable().optional(),
  role: z.enum(["upstream", "reference"]).optional(),
  summary: z.string().max(1000).optional(),
});

const downstreamSchema = z.object({
  project: z.string().trim().min(1).max(160),
  repoPath: z.string().trim().max(500).optional(),
  title: z.string().trim().max(300).optional(),
  description: z.string().max(10_000).optional(),
  verifyCommand: z.string().max(2000).optional(),
  requiredCapabilities: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});

const submitSchema = z.object({
  mode: z.enum(["single", "multi_repo", "evolution_link", "consolidation"]).optional(),
  title: z.string().trim().max(300).optional(),
  description: z.string().max(12_000).optional(),
  project: z.string().trim().max(160).optional(),
  repoPath: z.string().trim().max(500).optional(),
  verifyCommand: z.string().max(2000).optional(),
  priority: z.number().int().min(1).max(10).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  requiredCapabilities: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  referenceRepos: z.array(referenceRepoSchema).max(8).optional(),
  upstreamProject: z.string().trim().max(160).optional(),
  upstreamRepoPath: z.string().trim().max(500).optional(),
  upstreamTitle: z.string().trim().max(300).optional(),
  upstreamDescription: z.string().max(12_000).optional(),
  upstreamVerifyCommand: z.string().max(2000).optional(),
  downstreamRepos: z.array(downstreamSchema).max(20).optional(),
  linkId: z.string().trim().min(1).max(160).optional(),
  primitiveId: z.string().trim().min(1).max(160).optional(),
  itemId: z.string().trim().min(1).max(160).optional(),
  strategy: z.enum(STRATEGY_VALUES).optional(),
  pinnedAgentId: z.string().trim().min(1).max(160).optional(),
  autoCreatePr: z.boolean().optional(),
  executionHost: z.enum(["subprocess", "herdr"]).optional(),
  isEmergencyBug: z.boolean().optional(),
  dispatchImmediately: z.boolean().optional(),
});

const tickSchema = z.object({
  dryRun: z.boolean().optional(),
  forceSync: z.boolean().optional(),
  triggeredBy: z.enum(["scheduled", "manual", "toggle", "event"]).optional(),
});

const toggleSchema = z.object({
  enabled: z.boolean().optional(),
});

const CAPABILITY_RULES: Array<{ capability: string; pattern: RegExp }> = [
  { capability: "bugfix", pattern: /\b(bug|fix|crash|error|exception|hotfix|regress)\b|修复|报错|崩溃|故障|缺陷/i },
  { capability: "test", pattern: /\b(test|spec|assert|e2e|unit|verify)\b|测试|单测|验收/i },
  { capability: "ui", pattern: /\b(ui|ux|css|react|frontend|component|page|view|layout)\b|界面|前端|组件|页面|样式/i },
  { capability: "refactor", pattern: /\b(refactor|cleanup|decouple|modular)\b|重构|解耦|整理/i },
  { capability: "architecture", pattern: /\b(arch|architecture|kernel|schema|protocol|design)\b|架构|内核|设计|模型/i },
  { capability: "review", pattern: /\b(review|audit|security|vuln)\b|评审|审计|安全/i },
  { capability: "automation", pattern: /\b(ci|cd|deploy|script|cron|watchdog|automation|workflow)\b|自动化|部署|巡检|流水线/i },
  { capability: "fullstack", pattern: /\b(api|endpoint|server|route|sqlite|database|fullstack)\b|接口|后端|全栈|数据库/i },
];

const TOOL_ALIASES: Array<{ canonical: string[]; pattern: RegExp }> = [
  { canonical: ["codex"], pattern: /\b(codex|openai)\b/i },
  { canonical: ["claude"], pattern: /\b(claude|anthropic)\b/i },
  { canonical: ["antigravity", "gemini", "agy"], pattern: /\b(agy|antigravity|gemini)\b/i },
  { canonical: ["cursor"], pattern: /\b(cursor)\b/i },
  { canonical: ["grok-build", "grok"], pattern: /\b(grok)\b/i },
];

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function asBool(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "1" || text === "true" || text === "t") return true;
    if (text === "0" || text === "false" || text === "f" || text === "") return false;
  }
  return fallback;
}

function asInt(value: unknown, fallback: number): number {
  const num = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text || null;
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return String(err);
}

function writeChanges(result: unknown): number {
  if (!result || typeof result !== "object" || !("changes" in result)) return 0;
  const changes = Number((result as { changes?: number | bigint }).changes ?? 0);
  return Number.isFinite(changes) ? changes : 0;
}

function parseWith<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ApiError(
      400,
      "unified_dispatch_input",
      parsed.error.issues
        .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
        .join(" / "),
    );
  }
  return parsed.data;
}

function isStrategy(value: unknown): value is LoadBalanceStrategy {
  return typeof value === "string" && (STRATEGY_VALUES as readonly string[]).includes(value);
}

function isExecutionHost(value: unknown): value is AgentExecutionHost {
  return value === "subprocess" || value === "herdr";
}

function pushUnique(list: string[], message: string): void {
  if (message && !list.includes(message)) list.push(message);
}

function sliceText(value: string, max: number): string {
  return value.trim().slice(0, max);
}

function basenameOf(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? value.trim();
}

function looksLikeLocalPath(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  if (!text) return null;
  if (text.startsWith("/") || text.startsWith("~") || text.startsWith("./") || text.startsWith("../")) return text;
  if (/^[A-Za-z]:[\\/]/.test(text)) return text;
  if (text.includes("\\")) return text;
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) return null;
  if (text.includes("/")) return text;
  return null;
}

function sameText(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function mergeTags(required: string[], extra?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...required, ...(extra ?? [])]) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 20) break;
  }
  return out;
}

function inferCapabilities(title: string, description = ""): string[] {
  const combined = `${title}\n${description}`;
  const matched: string[] = [];
  for (const rule of CAPABILITY_RULES) {
    if (rule.pattern.test(combined)) matched.push(rule.capability);
  }
  return matched;
}

function capabilityScoreFor(
  agent: AgentRecord,
  title: string,
  description: string,
  required?: string[],
): number {
  const source = required && required.length > 0 ? required : inferCapabilities(title, description);
  const target = [...new Set(source.map((item) => item.trim().toLowerCase()).filter(Boolean))];
  if (target.length === 0) return 0;
  const caps = new Set(agent.capabilities.map((item) => item.toLowerCase()));
  const haystack = `${agent.name} ${agent.description}`.toLowerCase();
  let matched = 0;
  for (const cap of target) {
    if (caps.has(cap) || haystack.includes(cap)) matched += 1;
  }
  return matched * 15;
}

function readReferenceRepos(metadata: Record<string, unknown> | null | undefined): ReferenceRepoContext[] {
  const raw = metadata?.referenceRepos;
  if (!Array.isArray(raw)) return [];
  const repos: ReferenceRepoContext[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const repoPath = typeof rec.repoPath === "string" ? rec.repoPath.trim() : "";
    if (!name || !repoPath) continue;
    const repo: ReferenceRepoContext = {
      name,
      repoPath,
      role: rec.role === "upstream" ? "upstream" : "reference",
      branch: rec.branch == null ? null : typeof rec.branch === "string" ? rec.branch : null,
    };
    if (typeof rec.summary === "string" && rec.summary.trim()) repo.summary = rec.summary;
    repos.push(repo);
  }
  return repos;
}

function mergeReferenceRepos(base: ReferenceRepoContext[], extra: ReferenceRepoContext[]): ReferenceRepoContext[] {
  const map = new Map<string, ReferenceRepoContext>();
  for (const repo of [...base, ...extra]) {
    if (!repo.name.trim() || !repo.repoPath.trim()) continue;
    map.set(`${repo.role}:${repo.repoPath}`, {
      ...repo,
      name: repo.name.trim(),
      repoPath: repo.repoPath.trim(),
    });
  }
  return [...map.values()].slice(0, 8);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function isFailoverable(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  if (err.code === "task_already_active" || err.code === "epic_has_subtasks" || err.code === "dispatch_input") {
    return false;
  }
  return err.status === 409 || err.status === 404 || err.status >= 500;
}

function doneStatus(status: string): boolean {
  return status === "done" || status === "published";
}

export function sumLedgerCostUsd(db: DatabaseSync, project: string): number {
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='opc_agent_runs'").get();
    if (!table) return 0;
    const cols = new Set(
      (db.prepare("PRAGMA table_info(opc_agent_runs)").all() as Array<{ name?: string }>)
        .map((col) => col.name)
        .filter((name): name is string => Boolean(name)),
    );
    if (!cols.has("cost_source") || !cols.has("cost_usd")) return 0;
    const row = db.prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM opc_agent_runs WHERE project = ? AND cost_source = 'ledger'",
    ).get(project) as { usd?: number } | undefined;
    const usd = Number(row?.usd ?? 0);
    return Number.isFinite(usd) ? usd : 0;
  } catch {
    return 0;
  }
}

function taskRole(task: PlanningTask, fallback: "upstream" | "downstream" | "single"): "upstream" | "downstream" | "single" {
  const role = task.metadata?.multiRepoRole;
  if (role === "upstream" || role === "downstream" || role === "single") return role;
  return fallback;
}

function isMultiRepoEpic(epic: PlanningTaskWithSubtasks): boolean {
  const projects = new Set(epic.subtasks.map((task) => task.project.trim()).filter(Boolean));
  const source = (epic.sourceRef ?? "").toLowerCase();
  const tags = epic.tags.map((tag) => tag.toLowerCase());
  const tagged = tags.includes("multi-repo") || tags.includes("consolidation");
  const sourced = source.includes("multi-repo") || source.includes("consolidation");
  const roles = epic.subtasks.some((task) => {
    const role = task.metadata?.multiRepoRole;
    return role === "upstream" || role === "downstream";
  });
  return projects.size >= 2 || sourced || tagged || roles;
}

export class UnifiedDispatchService {
  private readonly db: DatabaseSync;
  private readonly kernel: OpcKernel;
  private readonly taskPlanning: TaskPlanningStore;
  private readonly darkFactory: DarkFactoryStore;
  private readonly resources: ResourcesDepartment;
  private repoEvolution: RepoEvolutionService | null;
  private readonly resolveRepoPath?: (project: string) => string | null;
  private readonly nowFn: () => number;
  private tickInFlight = false;
  private disposed = false;
  private readonly unlockInFlight = new Set<string>();
  private unsubRun: (() => void) | null = null;
  private unsubRelease: (() => void) | null = null;

  constructor(options: UnifiedDispatchOptions) {
    this.db = options.db;
    this.kernel = options.kernel;
    this.taskPlanning = options.taskPlanning;
    this.darkFactory = options.darkFactory;
    this.resources = options.resources;
    this.repoEvolution = options.repoEvolution ?? null;
    this.resolveRepoPath = options.resolveRepoPath;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.ensureSchema();
    this.subscribe();
  }

  attachRepoEvolution(repoEvolution: RepoEvolutionService | null): void {
    this.repoEvolution = repoEvolution;
  }

  getAutopilotConfig(): AutopilotConfig {
    const row = this.readConfigRow() ?? this.rereadConfigRow();
    return this.mapConfig(row);
  }

  async updateAutopilotConfig(patch: UpdateAutopilotConfigInput, actor = "founder"): Promise<AutopilotConfig> {
    const parsed = parseWith(updateConfigSchema, patch);
    const current = this.getAutopilotConfig();
    if (Object.values(parsed).every((value) => value === undefined)) return current;
    const next: AutopilotConfig = {
      ...current,
      ...parsed,
      updatedAt: this.nowIso(),
    };
    this.writeConfig(next);
    await this.syncEvolutionConfig(next);
    this.emitPolicy(actor, next);
    return this.getAutopilotConfig();
  }

  async toggleAutopilot(enabled?: boolean, actor = "founder"): Promise<AutopilotStatusResponse> {
    const parsed = enabled === undefined ? {} : parseWith(toggleSchema, { enabled });
    const current = this.getAutopilotConfig();
    const nextEnabled = parsed.enabled === undefined ? !current.enabled : parsed.enabled;
    await this.updateAutopilotConfig({ enabled: nextEnabled }, actor);
    return this.getAutopilotStatus();
  }

  async getAutopilotStatus(): Promise<AutopilotStatusResponse> {
    const config = this.getAutopilotConfig();
    const evolution = this.evolution();
    let evolutionStats: RepoEvolutionStats | null = null;
    if (evolution) {
      try {
        evolutionStats = await evolution.getStats();
      } catch {
        evolutionStats = null;
      }
    }
    return {
      config,
      repoEvolutionAvailable: Boolean(this.repoEvolution),
      activeAutopilotRuns: this.countActiveRuns(),
      agentPool: this.getAgentPool({ strategy: config.loadBalanceStrategy }),
      recentCycles: this.listRecentCycles(15),
      evolutionStats,
    };
  }

  getAgentPool(options?: {
    strategy?: LoadBalanceStrategy;
    project?: string;
    title?: string;
    description?: string;
    requiredCapabilities?: string[];
    pinnedAgentId?: string;
    isEmergencyBug?: boolean;
  }): AgentPoolSnapshot {
    const strategy = options?.strategy ?? this.getAutopilotConfig().loadBalanceStrategy;
    const nowMs = this.nowFn();
    const generatedAt = new Date(nowMs).toISOString();
    const title = options?.title?.trim() ?? "";
    const description = options?.description ?? "";
    const emergency = options?.isEmergencyBug === true;
    const pinnedAgentId = options?.pinnedAgentId?.trim() || "";
    const project = options?.project?.trim() ?? "";
    const canonicalProject = project ? this.resolveCanonicalProject(project).project : "";
    const quotaCatalog = this.readQuotaCatalog();
    const floor = emergency ? 2 : quotaCatalog.floor;
    const remote = this.trySelectOptimal({
      project: canonicalProject || project,
      title: title || canonicalProject || project || "派发",
      description,
      requiredCapabilities: options?.requiredCapabilities,
      isEmergencyBug: emergency,
      strategy,
    });
    const runs = this.safeListRuns();
    const activeRuns = runs.filter((run) => run.status === "running" || run.status === "queued");
    const activeByAgent = new Map<string, number>();
    for (const run of activeRuns) {
      activeByAgent.set(run.agentId, (activeByAgent.get(run.agentId) ?? 0) + 1);
    }
    const recentByAgent = this.countRecentDispatches(runs, new Date(nowMs - DAY_MS).toISOString());
    let totalRecent = 0;
    for (const count of recentByAgent.values()) totalRecent += count;

    let agents: AgentRecord[] = [];
    try {
      agents = this.darkFactory.listAgents();
    } catch {
      agents = [];
    }

    const items: AgentLoadPoolItem[] = agents.map((agent) => {
      const remoteScore = remote?.get(agent.id) ?? null;
      const localQuota = this.matchQuota(agent, quotaCatalog.tools, quotaCatalog.plans, nowMs);
      const remainingPct = remoteScore ? remoteScore.remainingPct : localQuota.remainingPct;
      const diagnostic = remoteScore ? remoteScore.diagnostic : localQuota.diagnostic;
      const matchedTool = remoteScore ? remoteScore.matchedTool : localQuota.matchedTool;
      const resetsAt = remoteScore ? remoteScore.resetsAt : localQuota.resetsAt;
      const capabilityScore = remoteScore
        ? remoteScore.breakdown.capabilityScore
        : capabilityScoreFor(agent, title, description, options?.requiredCapabilities);
      const quotaHeadroomScore = remoteScore
        ? remoteScore.breakdown.quotaHeadroomScore
        : round2((remainingPct ?? 60) * 0.4);
      const urgencyBonus = remoteScore ? remoteScore.breakdown.urgencyBonus : localQuota.urgencyBonus;
      const active = activeByAgent.get(agent.id) ?? 0;
      const recent = recentByAgent.get(agent.id) ?? 0;
      const cooldown = this.readCooldown(agent.id, nowMs);
      const penalties = this.penaltiesFor(strategy, active, recent);
      let excludeReason = this.excludeReason({
        agent,
        diagnostic,
        matchedTool,
        remainingPct,
        floor,
        cooledDown: cooldown.cooledDown,
        cooldownReason: cooldown.reason,
        emergency,
      });
      if (!excludeReason && remoteScore?.excludeReason) excludeReason = remoteScore.excludeReason;
      let lastScore = this.scoreFor(strategy, {
        capabilityScore,
        quotaHeadroomScore,
        urgencyBonus,
        remainingPct,
        activeLoadPenalty: penalties.activeLoadPenalty,
        fairnessPenalty: penalties.fairnessPenalty,
      });
      if (strategy === "pinned" && pinnedAgentId && agent.id === pinnedAgentId && agent.status !== "disabled" && !cooldown.cooledDown) {
        excludeReason = null;
        lastScore = round2(lastScore + 10_000);
      }
      return {
        agentId: agent.id,
        agentName: agent.name,
        status: agent.status,
        matchedTool,
        diagnostic,
        remainingPct,
        resetsAt,
        activeRuns: active,
        recentDispatches24h: recent,
        recentSharePct: totalRecent > 0 ? round2((recent / totalRecent) * 100) : 0,
        cooledDown: cooldown.cooledDown,
        cooldownUntil: cooldown.cooldownUntil,
        consecutiveFailures: cooldown.consecutiveFailures,
        capabilities: agent.capabilities,
        eligible: excludeReason === null,
        excludeReason,
        lastScore,
        breakdown: {
          capabilityScore: round2(capabilityScore),
          quotaHeadroomScore: round2(quotaHeadroomScore),
          urgencyBonus: round2(urgencyBonus),
          activeLoadPenalty: penalties.activeLoadPenalty,
          fairnessPenalty: penalties.fairnessPenalty,
        },
      };
    });

    items.sort((a, b) => this.compareAgents(a, b));
    const recommended = items.find((item) => item.eligible) ?? null;
    return {
      generatedAt,
      strategy,
      totalAgents: items.length,
      eligibleAgents: items.filter((item) => item.eligible).length,
      activeRuns: activeRuns.length,
      maxConcurrentAgents: this.maxConcurrentAgents(),
      recommendedAgentId: recommended?.agentId ?? null,
      recommendedAgentName: recommended?.agentName ?? null,
      agents: items,
    };
  }

  async previewDispatch(raw: UnifiedDispatchSubmitInput | unknown): Promise<UnifiedDispatchPreviewResult> {
    return this.toPreview(this.prepareDispatch(this.normalizeSubmit(raw)));
  }

  async submitDispatch(raw: UnifiedDispatchSubmitInput | unknown, actor = "founder"): Promise<UnifiedDispatchSubmitResult> {
    const input = this.normalizeSubmit(raw);
    if (input.mode === "evolution_link") return this.submitEvolution(input, actor);
    if (input.mode === "consolidation") return this.submitConsolidation(input, actor);
    if (input.mode === "multi_repo") return this.submitMulti(input, actor);
    return this.submitSingle(input, actor);
  }

  private async rejectFrozenOrOverBudget(task: PlanningTask): Promise<void> {
    const emergency = (task.type === "bug" && task.priority >= 9) || task.metadata.isEmergencyBug === true;
    const admission = this.kernel.registry.checkAdmission(task.project || task.title, {
      isEmergencyBug: emergency,
    });
    if (!admission.allowed) {
      throw new ApiError(409, admission.code ?? "mainline_frozen", admission.reason ?? "主线冻结，拒绝派发");
    }
    const ledgerUsd = sumLedgerCostUsd(this.db, task.project);
    const policyCap = this.kernel.decisions.getPolicy().autoApproveMaxCostUsd;
    const rawBudget = task.metadata.budgetUsd;
    const nodeBudget = typeof rawBudget === "number" && Number.isFinite(rawBudget) ? rawBudget : null;
    const capUsd = nodeBudget === null ? policyCap : Math.min(policyCap, nodeBudget);
    if (!(ledgerUsd > capUsd)) return;
    const reason = `累计真实账本费用 $${ledgerUsd.toFixed(4)} 超过上限 $${capUsd.toFixed(4)}`;
    await this.kernel.decisions.propose({
      dedupeKey: `dispatch-budget:${task.project}:${task.id}`,
      domain: "factory",
      kind: "budget_cap",
      riskLevel: "high",
      projectOrAssetRef: task.project,
      title: `超出预算，拒绝派发「${task.title.slice(0, 80)}」`,
      backgroundSummary: reason,
      costEstimateUsd: ledgerUsd,
      costSource: "ledger",
      options: [{
        id: "hold",
        label: "暂缓派发，转总裁信箱",
        outcome: "rejected",
        handlerKey: "factory.budget_hold",
      }],
      recommendedOptionId: "hold",
    }).catch(() => {});
    throw new ApiError(409, "budget_exceeded", reason);
  }

  async dispatchExistingTask(
    taskId: string,
    options?: {
      strategy?: LoadBalanceStrategy;
      pinnedAgentId?: string;
      autoCreatePr?: boolean;
      executionHost?: "subprocess" | "herdr";
      isEmergencyBug?: boolean;
      referenceRepos?: UnifiedDispatchSubmitInput["referenceRepos"];
      requiredCapabilities?: string[];
      triggeredBy?: string;
    },
  ): Promise<DispatchedRunReceipt> {
    const task = this.taskPlanning.getTask(taskId);
    if (task.type === "epic" && task.subtasks.length > 0) {
      throw new ApiError(400, "epic_has_subtasks", `禁止直接派发包含 ${task.subtasks.length} 个子任务的父级 Epic`);
    }
    await this.rejectFrozenOrOverBudget(task);
    const active = this.findActiveRun(task.id);
    if (active) return this.receiptFromExisting(task, active, options?.strategy, options?.triggeredBy);

    const hintedRepo = typeof task.metadata.repoPath === "string" ? task.metadata.repoPath : null;
    const resolved = this.resolveCanonicalProject(task.project, {
      repoPath: hintedRepo,
      verifyCommand: task.verifyCommand,
    });
    const strategy = options?.strategy
      ?? (isStrategy(task.metadata.loadBalanceStrategy) ? task.metadata.loadBalanceStrategy : this.getAutopilotConfig().loadBalanceStrategy);
    const requiredCapabilities = options?.requiredCapabilities ?? stringList(task.metadata.requiredCapabilities);
    const pool = this.getAgentPool({
      strategy,
      project: resolved.project || task.project,
      title: task.title,
      description: task.description,
      requiredCapabilities,
      pinnedAgentId: options?.pinnedAgentId,
      isEmergencyBug: options?.isEmergencyBug === true || task.metadata.isEmergencyBug === true,
    });
    const candidates = pool.agents.filter((item) => item.eligible).slice(0, FAILOVER_LIMIT);
    if (candidates.length === 0) {
      throw new ApiError(409, "no_eligible_agent", "没有可派发的 Coding Agent（全部禁用、熔断或配额不足）");
    }

    const referenceRepos = mergeReferenceRepos(readReferenceRepos(task.metadata), options?.referenceRepos ?? []);
    const autoCreatePr = options?.autoCreatePr
      ?? (typeof task.metadata.autoCreatePr === "boolean" ? task.metadata.autoCreatePr : this.getAutopilotConfig().autoCreatePr);
    const executionHost = options?.executionHost
      ?? (isExecutionHost(task.metadata.executionHost) ? task.metadata.executionHost : undefined);
    const verifyCommand = (task.verifyCommand || resolved.verifyCommand).trim();
    const repoPath = resolved.repoPath;
    const failures: string[] = [];

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      try {
        const run = this.darkFactory.dispatch({
          taskId: task.id,
          taskTitle: sliceText(task.title, 240),
          taskDescription: task.description.slice(0, 12_000),
          project: sliceText(resolved.project || task.project, 120),
          repoPath: repoPath || undefined,
          agentId: candidate.agentId,
          autoCreatePr,
          verifyCommand: verifyCommand || undefined,
          executionHost,
          isEmergency: options?.isEmergencyBug === true || task.metadata.isEmergencyBug === true,
          referenceRepos: referenceRepos.length > 0 ? referenceRepos : undefined,
        });
        const reason = this.dispatchReason(strategy, candidate, index, options?.triggeredBy);
        this.rememberDispatch(task, run, {
          strategy,
          score: candidate.lastScore,
          reason,
          referenceRepos,
          triggeredBy: options?.triggeredBy ?? "unified_dispatch",
        });
        return this.toReceipt(task, run, strategy, candidate.lastScore, reason);
      } catch (err) {
        if (err instanceof ApiError && err.code === "task_already_active") {
          const raced = this.findActiveRun(task.id);
          if (raced) return this.receiptFromExisting(task, raced, strategy, options?.triggeredBy);
        }
        failures.push(`${candidate.agentName}: ${errorText(err)}`);
        if (!isFailoverable(err) || index === candidates.length - 1) {
          if (failures.length > 1) {
            throw new ApiError(409, "dispatch_failover_exhausted", `负载均衡派发失败：${failures.join(" | ")}`);
          }
          throw err;
        }
      }
    }
    throw new ApiError(409, "dispatch_failover_exhausted", `负载均衡派发失败：${failures.join(" | ") || "无可用 Agent"}`);
  }

  async unlockDependentTasksForCompleted(
    completedTaskId: string,
    context?: { branchName?: string | null; repoPath?: string | null; worktreePath?: string | null; summary?: string },
  ): Promise<{ unlockedTaskIds: string[]; dispatchedRunIds: string[]; notes: string[] }> {
    const empty = { unlockedTaskIds: [] as string[], dispatchedRunIds: [] as string[], notes: [] as string[] };
    if (this.disposed || !completedTaskId.trim()) return empty;
    if (this.unlockInFlight.has(completedTaskId)) {
      return { ...empty, notes: [`任务 ${completedTaskId} 的下游解锁正在进行`] };
    }
    this.unlockInFlight.add(completedTaskId);
    try {
      const config = this.getAutopilotConfig();
      const todos = this.taskPlanning.listTasks({ status: "todo", includeSubtasks: true });
      const candidates = todos.filter(
        (task) => task.id !== completedTaskId && task.dependsOn.includes(completedTaskId),
      );
      if (candidates.length === 0) return empty;

      const notes: string[] = [];
      const unlockedTaskIds: string[] = [];
      const dispatchedRunIds: string[] = [];
      const upstreamRef = this.upstreamReference(completedTaskId, context);

      for (const candidate of candidates) {
        let depMet = false;
        try {
          const dep = this.taskPlanning.areDependenciesMet(candidate.id);
          const otherBlocking = dep.blockingIds.filter((id) => id !== completedTaskId);
          depMet = dep.met || otherBlocking.length === 0;
          if (!depMet) {
            notes.push(`任务 ${candidate.id} 仍有未完成依赖：${otherBlocking.join(", ")}`);
            continue;
          }
        } catch (err) {
          notes.push(`任务 ${candidate.id} 依赖检查失败：${errorText(err)}`);
          continue;
        }

        const metaUnlock = candidate.metadata?.autoUnlockDownstream === true;
        if (!config.enabled && !config.autoMultiRepoUnlock) {
          notes.push(`总开关关闭且多仓自动解锁关闭，跳过任务 ${candidate.id}`);
          continue;
        }
        if (!(config.enabled && config.autoMultiRepoUnlock) && !metaUnlock) {
          notes.push(`未开启自动解锁，跳过任务 ${candidate.id}`);
          continue;
        }
        if (this.findActiveRun(candidate.id)) {
          notes.push(`任务 ${candidate.id} 已有进行中的运行，跳过重复派发`);
          continue;
        }

        const referenceRepos = mergeReferenceRepos(
          readReferenceRepos(candidate.metadata),
          upstreamRef ? [upstreamRef] : [],
        );
        if (!upstreamRef) {
          notes.push(`上游 ${completedTaskId} 没有可用仓库路径，任务 ${candidate.id} 不附带参考仓`);
        }
        try {
          const receipt = await this.dispatchExistingTask(candidate.id, {
            referenceRepos,
            triggeredBy: "multi_repo_auto_unlock",
            strategy: isStrategy(candidate.metadata.loadBalanceStrategy) ? candidate.metadata.loadBalanceStrategy : undefined,
            requiredCapabilities: stringList(candidate.metadata.requiredCapabilities),
            autoCreatePr: typeof candidate.metadata.autoCreatePr === "boolean" ? candidate.metadata.autoCreatePr : undefined,
            executionHost: isExecutionHost(candidate.metadata.executionHost) ? candidate.metadata.executionHost : undefined,
            isEmergencyBug: candidate.metadata.isEmergencyBug === true,
          });
          unlockedTaskIds.push(candidate.id);
          dispatchedRunIds.push(receipt.runId);
        } catch (err) {
          notes.push(`任务 ${candidate.id} 自动解锁失败：${errorText(err)}`);
        }
      }
      return { unlockedTaskIds, dispatchedRunIds, notes };
    } finally {
      this.unlockInFlight.delete(completedTaskId);
    }
  }

  async runAutopilotTick(options?: {
    dryRun?: boolean;
    forceSync?: boolean;
    triggeredBy?: "scheduled" | "manual" | "toggle" | "event";
  }): Promise<AutopilotCycleSummary> {
    const triggeredBy = options?.triggeredBy ?? "manual";
    const dryRun = options?.dryRun === true;
    if (this.tickInFlight) return this.skippedCycle(triggeredBy, dryRun, "tick_in_flight");
    this.tickInFlight = true;
    const startedAt = this.nowIso();
    try {
      const config = this.getAutopilotConfig();
      if (triggeredBy === "scheduled" && !config.enabled) {
        return this.skippedCycle(triggeredBy, dryRun, "autopilot_disabled", config.enabled, startedAt);
      }

      const notes: string[] = [];
      let synced = false;
      let analyzedLinks = 0;
      let submittedDecisions = 0;
      let dispatchedTasks = 0;
      let absorbedLinks = 0;
      const capacity = Math.max(1, config.maxConcurrentAutopilotRuns);
      let slots = Math.max(0, capacity - this.countActiveRuns());
      const evolution = this.evolution();
      if (evolution?.runAutopilotTick) {
        try {
          const tick = await evolution.runAutopilotTick({
            dryRun,
            forceSync: options?.forceSync === true,
            maxAnalyze: config.autoAnalyzeTopK,
            maxDispatch: slots,
            triggeredBy,
          });
          synced = tick.synced;
          analyzedLinks = tick.analyzedLinks;
          submittedDecisions = tick.submittedDecisions;
          dispatchedTasks = tick.dispatchedTasks;
          absorbedLinks = tick.absorbedLinks;
          for (const note of tick.notes ?? []) pushUnique(notes, note);
          if (tick.skippedReason) pushUnique(notes, `仓库演化节拍：${tick.skippedReason}`);
        } catch (err) {
          pushUnique(notes, `仓库演化节拍失败：${errorText(err)}`);
        }
      } else if (this.repoEvolution) {
        pushUnique(notes, "仓库演化服务未提供自动节拍");
      }

      if (!dryRun && config.autoDispatchEnabled) {
        slots = Math.max(0, capacity - this.countActiveRuns());
        if (slots > 0) {
          const dispatched = await this.dispatchReadyAutopilotTasks(config.loadBalanceStrategy, slots, notes);
          dispatchedTasks += dispatched;
        }
      } else if (dryRun) {
        pushUnique(notes, "演练模式未派发本地任务");
      } else if (!config.autoDispatchEnabled) {
        pushUnique(notes, "自动派发已关闭");
      }

      const completedAt = this.nowIso();
      const summary: AutopilotCycleSummary = {
        id: makeId("apc"),
        triggeredBy,
        dryRun,
        enabled: config.enabled,
        synced,
        analyzedLinks,
        submittedDecisions,
        dispatchedTasks,
        unlockedDownstreamTasks: 0,
        absorbedLinks,
        skippedReason: null,
        notes,
        startedAt,
        completedAt,
      };
      this.persistCycle(summary);
      return summary;
    } finally {
      this.tickInFlight = false;
    }
  }

  listMultiRepoWorkstreams(limit = 20): MultiRepoWorkstreamSummary[] {
    const safeLimit = clamp(Math.floor(limit) || 20, 1, 100);
    let epics: PlanningTaskWithSubtasks[] = [];
    try {
      epics = this.taskPlanning.listTasks({ type: "epic" });
    } catch {
      return [];
    }
    const streams: MultiRepoWorkstreamSummary[] = [];
    for (const epic of epics) {
      if (!isMultiRepoEpic(epic)) continue;
      const upstream = epic.subtasks.find((task) => task.metadata?.multiRepoRole === "upstream")
        ?? epic.subtasks.find((task) => !task.dependsOn.some((id) => epic.subtasks.some((other) => other.id === id)))
        ?? epic.subtasks[0]
        ?? null;
      const downstream = epic.subtasks.filter((task) => task.id !== upstream?.id);
      const total = epic.subtasks.length;
      const done = epic.subtasks.filter((task) => doneStatus(task.status)).length;
      streams.push({
        epicId: epic.id,
        title: epic.title,
        project: epic.project,
        status: epic.status,
        sourceRef: epic.sourceRef,
        createdAt: epic.createdAt,
        updatedAt: epic.updatedAt,
        upstreamTask: upstream ? this.workstreamBrief(upstream, taskRole(upstream, "upstream")) : null,
        downstreamTasks: downstream.map((task) => this.workstreamBrief(task, taskRole(task, "downstream"))),
        totalSubtasks: total,
        doneSubtasks: done,
        progressPct: total > 0 ? Math.round((done / total) * 100) : 0,
      });
      if (streams.length >= safeLimit) break;
    }
    return streams;
  }

  listRecentCycles(limit = 15): AutopilotCycleSummary[] {
    const safeLimit = clamp(Math.floor(limit) || 15, 1, 100);
    try {
      const rows = this.db
        .prepare(
          `SELECT summary_json
           FROM opc_autopilot_cycles
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(safeLimit) as Array<{ summary_json?: unknown }>;
      const cycles: AutopilotCycleSummary[] = [];
      for (const row of rows) {
        const cycle = this.parseCycle(row.summary_json);
        if (cycle) cycles.push(cycle);
      }
      return cycles;
    } catch {
      return [];
    }
  }

  dispose(): void {
    this.disposed = true;
    try {
      this.unsubRun?.();
    } catch {
      // 订阅清理失败不影响进程退出
    }
    try {
      this.unsubRelease?.();
    } catch {
      // 订阅清理失败不影响进程退出
    }
    this.unsubRun = null;
    this.unsubRelease = null;
  }

  private subscribe(): void {
    try {
      this.unsubRun = this.darkFactory.addRunStatusListener((run) => {
        if (this.disposed) return;
        if (run.status !== "completed" && run.status !== "pr_open") return;
        if (run.verification?.passed === false || !run.taskId) return;
        const taskId = run.taskId;
        const context = {
          branchName: run.branchName,
          repoPath: run.repoPath,
          worktreePath: run.worktreePath,
          summary: run.taskTitle,
        };
        queueMicrotask(() => {
          if (this.disposed) return;
          void this.unlockDependentTasksForCompleted(taskId, context).catch(() => {});
        });
      });
    } catch {
      this.unsubRun = null;
    }
    try {
      this.unsubRelease = this.kernel.events.subscribe("factory.release_completed", (event) => {
        if (this.disposed) return;
        const taskId = typeof event.payload?.taskId === "string" ? event.payload.taskId.trim() : "";
        if (!taskId) return;
        const status = event.payload?.status;
        if (typeof status === "string" && status && status !== "succeeded") return;
        const branchName = typeof event.payload?.sourceBranch === "string" ? event.payload.sourceBranch : null;
        const releaseId = typeof event.payload?.releaseId === "string" ? event.payload.releaseId : "";
        queueMicrotask(() => {
          if (this.disposed) return;
          void this.unlockDependentTasksForCompleted(taskId, {
            branchName,
            summary: releaseId ? `发布 ${releaseId} 完成` : "发布完成",
          }).catch(() => {});
        });
      });
    } catch {
      this.unsubRelease = null;
    }
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS opc_autopilot_config (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        automation_mode TEXT NOT NULL DEFAULT 'mailbox_review',
        auto_sync_interval_hours INTEGER NOT NULL DEFAULT 12,
        auto_analyze_top_k INTEGER NOT NULL DEFAULT 3,
        auto_dispatch_enabled INTEGER NOT NULL DEFAULT 1,
        auto_create_pr INTEGER NOT NULL DEFAULT 0,
        auto_multi_repo_unlock INTEGER NOT NULL DEFAULT 1,
        max_concurrent_autopilot_runs INTEGER NOT NULL DEFAULT 2,
        load_balance_strategy TEXT NOT NULL DEFAULT 'balanced',
        last_tick_at TEXT,
        last_sync_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS opc_autopilot_cycles (
        id TEXT PRIMARY KEY,
        triggered_by TEXT NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL,
        summary_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS opc_dispatch_balance_log (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        strategy TEXT NOT NULL,
        score REAL NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_opc_autopilot_cycles_created
        ON opc_autopilot_cycles (created_at);
      CREATE INDEX IF NOT EXISTS idx_opc_dispatch_balance_created
        ON opc_dispatch_balance_log (created_at);
      CREATE INDEX IF NOT EXISTS idx_opc_dispatch_balance_agent
        ON opc_dispatch_balance_log (agent_id, created_at);
    `);
    this.db
      .prepare("INSERT OR IGNORE INTO opc_autopilot_config (singleton, updated_at) VALUES (1, ?)")
      .run(this.nowIso());
  }

  private readConfigRow(): ConfigRow | null {
    try {
      const row = this.db.prepare("SELECT * FROM opc_autopilot_config WHERE singleton = 1").get() as
        | ConfigRow
        | undefined;
      return row ?? null;
    } catch {
      return null;
    }
  }

  private rereadConfigRow(): ConfigRow {
    this.ensureSchema();
    const row = this.readConfigRow();
    if (!row) throw new ApiError(500, "autopilot_config_missing", "自动演化配置初始化失败");
    return row;
  }

  private mapConfig(row: ConfigRow): AutopilotConfig {
    const automation = row.automation_mode;
    const strategy = row.load_balance_strategy;
    return {
      enabled: asBool(row.enabled, false),
      automationMode: automation === "auto_opportunity" || automation === "full_auto" || automation === "mailbox_review"
        ? automation
        : "mailbox_review",
      autoSyncIntervalHours: clamp(asInt(row.auto_sync_interval_hours, 12), 1, 168),
      autoAnalyzeTopK: clamp(asInt(row.auto_analyze_top_k, 3), 1, 20),
      autoDispatchEnabled: asBool(row.auto_dispatch_enabled, true),
      autoCreatePr: asBool(row.auto_create_pr, false),
      autoMultiRepoUnlock: asBool(row.auto_multi_repo_unlock, true),
      maxConcurrentAutopilotRuns: clamp(asInt(row.max_concurrent_autopilot_runs, 2), 1, 20),
      loadBalanceStrategy: isStrategy(strategy) ? strategy : "balanced",
      lastTickAt: asText(row.last_tick_at),
      lastSyncAt: asText(row.last_sync_at),
      updatedAt: asText(row.updated_at) ?? this.nowIso(),
    };
  }

  private writeConfig(next: AutopilotConfig): void {
    const apply = () => this.db.prepare(
      `UPDATE opc_autopilot_config SET
         enabled = ?,
         automation_mode = ?,
         auto_sync_interval_hours = ?,
         auto_analyze_top_k = ?,
         auto_dispatch_enabled = ?,
         auto_create_pr = ?,
         auto_multi_repo_unlock = ?,
         max_concurrent_autopilot_runs = ?,
         load_balance_strategy = ?,
         last_tick_at = ?,
         last_sync_at = ?,
         updated_at = ?
       WHERE singleton = 1`,
    ).run(
      next.enabled ? 1 : 0,
      next.automationMode,
      next.autoSyncIntervalHours,
      next.autoAnalyzeTopK,
      next.autoDispatchEnabled ? 1 : 0,
      next.autoCreatePr ? 1 : 0,
      next.autoMultiRepoUnlock ? 1 : 0,
      next.maxConcurrentAutopilotRuns,
      next.loadBalanceStrategy,
      next.lastTickAt,
      next.lastSyncAt,
      next.updatedAt,
    );
    if (writeChanges(apply()) === 0) {
      this.ensureSchema();
      apply();
    }
  }

  private async syncEvolutionConfig(next: AutopilotConfig): Promise<void> {
    const evolution = this.evolution();
    if (!evolution) return;
    try {
      await evolution.updateConfig({
        automationMode: next.automationMode,
        autopilotEnabled: next.enabled,
        autoSyncIntervalHours: next.autoSyncIntervalHours,
        autoAnalyzeTopK: next.autoAnalyzeTopK,
        autoDispatchEnabled: next.autoDispatchEnabled,
        autoCreatePr: next.autoCreatePr,
        autoMultiRepoUnlock: next.autoMultiRepoUnlock,
      });
    } catch {
      // PG 未就绪或演化配置尚未迁移时，不阻断总开关。
    }
  }

  private emitPolicy(actor: string, next: AutopilotConfig): void {
    try {
      this.kernel.events.emit({
        topic: "strategy.policy_updated",
        sourceDomain: "strategy",
        payload: {
          kind: "autopilot_config",
          actor,
          enabled: next.enabled,
          automationMode: next.automationMode,
          loadBalanceStrategy: next.loadBalanceStrategy,
          autoDispatchEnabled: next.autoDispatchEnabled,
          autoMultiRepoUnlock: next.autoMultiRepoUnlock,
        },
      });
    } catch {
      // 事件总线不可用时保留配置变更。
    }
  }

  private evolution(): EvolutionBridge | null {
    if (!this.repoEvolution) return null;
    return this.repoEvolution as unknown as EvolutionBridge;
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  private resolveCanonicalProject(
    rawProject: string,
    hints?: { repoPath?: string | null; verifyCommand?: string | null },
  ): ResolvedProject {
    try {
      return this.resolveCanonicalProjectInner(rawProject, hints);
    } catch {
      const raw = rawProject.trim() || basenameOf(hints?.repoPath ?? "") || "default";
      return {
        project: sliceText(raw, 120),
        assetId: null,
        mainlineId: null,
        repoPath: looksLikeLocalPath(hints?.repoPath) || this.lookupRepoPath(raw),
        verifyCommand: hints?.verifyCommand?.trim() ?? "",
      };
    }
  }

  private resolveCanonicalProjectInner(
    rawProject: string,
    hints?: { repoPath?: string | null; verifyCommand?: string | null },
  ): ResolvedProject {
    const hintedPath = looksLikeLocalPath(hints?.repoPath);
    const raw = rawProject.trim() || (hintedPath ? basenameOf(hintedPath) : "");
    const short = raw.split("/").filter(Boolean).pop()?.trim() ?? "";
    let asset: AssetRecord | null = null;
    let product: ProductRecord | null = null;
    let mainline: MainlineRecord | null = null;
    if (raw) {
      const resolution = this.kernel.registry.resolveCanonicalRef(raw);
      asset = resolution.asset;
      product = resolution.product;
      mainline = resolution.mainline;
      if (!asset) {
        asset = this.matchAsset(raw, short);
        if (asset) {
          product = this.kernel.registry.getProduct(asset.productId);
          mainline = product
            ? this.kernel.registry.getMainline(product.mainlineId)
            : this.kernel.registry.getMainline(asset.mainlineId);
        }
      }
    }
    const project = asset
      ? this.canonicalProjectName(asset, product, raw || short)
      : sliceText(raw || "default", 120);
    const repoPath = hintedPath
      || asset?.localRepoPath?.trim()
      || this.lookupRepoPath(raw)
      || this.lookupRepoPath(short)
      || this.lookupRepoPath(project)
      || this.lookupRepoPath(asset?.repoFullName)
      || this.lookupRepoPath(asset?.name)
      || null;
    let verifyCommand = hints?.verifyCommand?.trim() || asset?.verifyCommand?.trim() || "";
    if (!verifyCommand) {
      try {
        verifyCommand = this.darkFactory.hooks?.resolveVerifyCommand?.(project)?.trim()
          || this.darkFactory.hooks?.resolveVerifyCommand?.(raw)?.trim()
          || "";
      } catch {
        verifyCommand = "";
      }
    }
    return {
      project,
      assetId: asset?.id ?? null,
      mainlineId: mainline?.id ?? asset?.mainlineId ?? null,
      repoPath,
      verifyCommand,
    };
  }

  private matchAsset(raw: string, short: string): AssetRecord | null {
    const assets = this.kernel.registry.listAssets();
    const needle = raw.trim().toLowerCase();
    const shortNeedle = short.trim().toLowerCase();
    let best: { asset: AssetRecord; rank: number } | null = null;
    for (const asset of assets) {
      const repo = asset.repoFullName.trim().toLowerCase();
      const name = asset.name.trim().toLowerCase();
      const slug = asset.slug.trim().toLowerCase();
      const repoShort = repo.split("/").filter(Boolean).pop() ?? "";
      let rank = -1;
      if (repo && repo === needle) rank = 0;
      else if (name && name === needle) rank = 1;
      else if (slug && slug === needle) rank = 2;
      else if (
        shortNeedle
        && (name === shortNeedle || slug === shortNeedle || repo === shortNeedle || repoShort === shortNeedle)
      ) rank = 3;
      if (rank < 0) continue;
      if (!best || rank < best.rank) best = { asset, rank };
    }
    return best?.asset ?? null;
  }

  private canonicalProjectName(asset: AssetRecord, product: ProductRecord | null, raw: string): string {
    const forms = [
      raw.trim(),
      product?.name && asset.name ? `${product.name}/${asset.name}` : "",
      product?.slug && asset.slug ? `${product.slug}/${asset.slug}` : "",
      asset.slug,
      asset.name,
      asset.repoFullName,
    ].filter((value) => value.trim().length > 0);
    let known: string[] = [];
    try {
      known = this.taskPlanning.listProjects();
    } catch {
      known = [];
    }
    for (const form of forms) {
      const hit = known.find((project) => sameText(project, form));
      if (hit) return sliceText(hit, 120);
    }
    if (product?.name && asset.name) return sliceText(`${product.name}/${asset.name}`, 120);
    return sliceText(asset.name || asset.slug || raw || "default", 120);
  }

  private lookupRepoPath(project: string | null | undefined): string | null {
    const key = project?.trim() ?? "";
    if (!key) return null;
    try {
      const hooked = this.resolveRepoPath?.(key);
      if (hooked?.trim()) return hooked.trim();
    } catch {
      // 路径钩子失败时继续尝试暗工厂钩子
    }
    try {
      const factoryPath = this.darkFactory.hooks?.resolveRepoPath?.(key);
      if (factoryPath?.trim()) return factoryPath.trim();
    } catch {
      // 暗工厂路径钩子失败不阻断派发
    }
    return null;
  }

  private trySelectOptimal(input: {
    project: string;
    title: string;
    description: string;
    requiredCapabilities?: string[];
    isEmergencyBug: boolean;
    strategy: LoadBalanceStrategy;
  }): Map<string, AgentCandidateScore> | null {
    if (!input.project.trim() || !input.title.trim()) return null;
    try {
      const result = this.resources.selectOptimalAgent({
        project: input.project.trim().slice(0, 160),
        title: input.title.trim().slice(0, 300),
        description: input.description.slice(0, 12_000),
        requiredCapabilities: input.requiredCapabilities,
        isEmergencyBug: input.isEmergencyBug,
        strategy: input.strategy === "pinned" ? "balanced" : input.strategy,
      });
      return new Map(result.candidateScores.map((score) => [score.agentId, score]));
    } catch {
      return null;
    }
  }

  private readQuotaCatalog(): { floor: number; tools: QuotaTool[]; plans: ManualQuotaPlan[] } {
    try {
      const status = this.resources.schedulerStatus() as {
        reserveFloorPct?: number;
        tools?: Array<{
          tool?: string;
          name?: string;
          diagnostic?: string | null;
          windows?: Array<{ reportedRemaining?: number | null; resetsAt?: string | null }>;
        }>;
        manualPlans?: Array<{
          name?: string;
          reportedRemaining?: number | null;
          capacity?: number | null;
          unit?: string | null;
          resetsAt?: string | null;
        }>;
      };
      const tools = (status.tools ?? []).flatMap((tool) => {
        const name = tool.tool?.trim() || tool.name?.trim() || "";
        if (!name) return [];
        return [{
          tool: name,
          name: tool.name?.trim() || name,
          diagnostic: tool.diagnostic ?? null,
          windows: (tool.windows ?? []).map((window) => ({
            reportedRemaining: typeof window.reportedRemaining === "number" ? window.reportedRemaining : null,
            resetsAt: window.resetsAt ?? null,
          })),
        }];
      });
      const plans = (status.manualPlans ?? []).flatMap((plan) => {
        const name = plan.name?.trim() ?? "";
        if (!name) return [];
        return [{
          name,
          reportedRemaining: typeof plan.reportedRemaining === "number" ? plan.reportedRemaining : null,
          capacity: typeof plan.capacity === "number" ? plan.capacity : null,
          unit: plan.unit ?? null,
          resetsAt: plan.resetsAt ?? null,
        }];
      });
      return {
        floor: typeof status.reserveFloorPct === "number" ? status.reserveFloorPct : 10,
        tools,
        plans,
      };
    } catch {
      return { floor: 10, tools: [], plans: [] };
    }
  }

  private matchQuota(agent: AgentRecord, tools: QuotaTool[], plans: ManualQuotaPlan[], nowMs: number): QuotaSnap {
    const haystack = `${agent.name} ${agent.cliCommand}`.toLowerCase();
    let matched: QuotaTool | undefined;
    for (const alias of TOOL_ALIASES) {
      if (!alias.pattern.test(haystack)) continue;
      matched = tools.find((tool) => alias.canonical.some((cand) => {
        return tool.tool.toLowerCase() === cand || tool.name.toLowerCase().includes(cand);
      }));
      if (matched) break;
    }
    if (!matched) {
      matched = tools.find((tool) => tool.tool.length >= 3 && haystack.includes(tool.tool.toLowerCase()));
    }
    if (matched) {
      const windows = matched.windows.filter((window) => {
        if (typeof window.reportedRemaining !== "number") return false;
        if (!window.resetsAt) return true;
        const resets = Date.parse(window.resetsAt);
        return !Number.isFinite(resets) || resets > nowMs;
      });
      let remainingPct: number | null = null;
      let resetsAt: string | null = null;
      if (windows.length > 0) {
        const tightest = windows.reduce((best, current) => {
          return (current.reportedRemaining ?? 101) < (best.reportedRemaining ?? 101) ? current : best;
        });
        remainingPct = round2(tightest.reportedRemaining ?? 0);
        resetsAt = tightest.resetsAt;
        const urgent = windows
          .filter((window) => {
            if (!window.resetsAt || (window.reportedRemaining ?? 0) < 20) return false;
            const delta = Date.parse(window.resetsAt) - nowMs;
            return delta > 0 && delta <= 12 * 60 * 60 * 1000;
          })
          .sort((a, b) => Date.parse(a.resetsAt ?? "") - Date.parse(b.resetsAt ?? ""))[0];
        if (urgent?.resetsAt) resetsAt = urgent.resetsAt;
      }
      return {
        matchedTool: matched.tool,
        diagnostic: matched.diagnostic,
        remainingPct,
        resetsAt,
        urgencyBonus: this.urgencyBonus(resetsAt, remainingPct, nowMs),
      };
    }
    const plan = plans.find((item) => item.name.length >= 3 && haystack.includes(item.name.toLowerCase()));
    if (plan && plan.reportedRemaining !== null) {
      const active = !plan.resetsAt || Date.parse(plan.resetsAt) > nowMs;
      let remainingPct: number | null = null;
      if (active) {
        remainingPct = plan.unit === "%" || !plan.capacity
          ? round2(plan.reportedRemaining)
          : round2((plan.reportedRemaining / plan.capacity) * 100);
      }
      return {
        matchedTool: plan.name,
        diagnostic: null,
        remainingPct,
        resetsAt: active ? plan.resetsAt : null,
        urgencyBonus: this.urgencyBonus(active ? plan.resetsAt : null, remainingPct, nowMs),
      };
    }
    return { matchedTool: null, diagnostic: null, remainingPct: null, resetsAt: null, urgencyBonus: 0 };
  }

  private urgencyBonus(resetsAt: string | null, remainingPct: number | null, nowMs: number): number {
    if (!resetsAt || (remainingPct ?? 0) < 20) return 0;
    const delta = Date.parse(resetsAt) - nowMs;
    return delta > 0 && delta <= 12 * 60 * 60 * 1000 ? 25 : 0;
  }

  private penaltiesFor(strategy: LoadBalanceStrategy, active: number, recent: number): {
    activeLoadPenalty: number;
    fairnessPenalty: number;
  } {
    if (strategy === "least_loaded") {
      return { activeLoadPenalty: active * 40, fairnessPenalty: Math.min(50, recent * 12) };
    }
    if (strategy === "quota_first") {
      return { activeLoadPenalty: active * 15, fairnessPenalty: Math.min(15, recent * 3) };
    }
    return { activeLoadPenalty: active * 30, fairnessPenalty: Math.min(40, recent * 8) };
  }

  private scoreFor(strategy: LoadBalanceStrategy, parts: {
    capabilityScore: number;
    quotaHeadroomScore: number;
    urgencyBonus: number;
    remainingPct: number | null;
    activeLoadPenalty: number;
    fairnessPenalty: number;
  }): number {
    if (strategy === "least_loaded") {
      return round2(parts.capabilityScore * 0.5 + (parts.remainingPct ?? 50) * 0.1 - parts.activeLoadPenalty - parts.fairnessPenalty);
    }
    if (strategy === "quota_first") {
      return round2(
        parts.capabilityScore
        + (parts.remainingPct ?? 50) * 0.8
        + parts.urgencyBonus * 1.5
        - parts.activeLoadPenalty
        - parts.fairnessPenalty,
      );
    }
    return round2(
      parts.capabilityScore
      + parts.quotaHeadroomScore
      + parts.urgencyBonus
      - parts.activeLoadPenalty
      - parts.fairnessPenalty,
    );
  }

  private excludeReason(input: {
    agent: AgentRecord;
    diagnostic: string | null;
    matchedTool: string | null;
    remainingPct: number | null;
    floor: number;
    cooledDown: boolean;
    cooldownReason: string | null;
    emergency: boolean;
  }): string | null {
    if (input.agent.status === "disabled") return `Agent「${input.agent.name}」已被禁用`;
    if (input.diagnostic === "auth_expired" || input.diagnostic === "offline") {
      return `配额工具「${input.matchedTool ?? input.agent.name}」状态异常 (${input.diagnostic})`;
    }
    if (input.remainingPct !== null && input.remainingPct < input.floor) {
      return `配额余量 ${input.remainingPct}% 低于保留红线 ${input.floor}%`;
    }
    if (input.cooledDown && !input.emergency) {
      return input.cooldownReason ?? `Agent「${input.agent.name}」因连续失败正处于熔断冷却期`;
    }
    return null;
  }

  private compareAgents(a: AgentLoadPoolItem, b: AgentLoadPoolItem): number {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.lastScore !== a.lastScore) return b.lastScore - a.lastScore;
    if (a.activeRuns !== b.activeRuns) return a.activeRuns - b.activeRuns;
    if (a.recentDispatches24h !== b.recentDispatches24h) return a.recentDispatches24h - b.recentDispatches24h;
    const remainingDelta = (b.remainingPct ?? 50) - (a.remainingPct ?? 50);
    if (remainingDelta !== 0) return remainingDelta;
    return a.agentId.localeCompare(b.agentId);
  }

  private readCooldown(agentId: string, nowMs: number): {
    cooledDown: boolean;
    consecutiveFailures: number;
    cooldownUntil: string | null;
    reason: string | null;
  } {
    try {
      const status = this.darkFactory.getAgentCooldown(agentId, nowMs);
      return {
        cooledDown: status.cooledDown,
        consecutiveFailures: status.consecutiveFailures,
        cooldownUntil: status.cooldownUntil,
        reason: status.reason,
      };
    } catch {
      return { cooledDown: false, consecutiveFailures: 0, cooldownUntil: null, reason: null };
    }
  }

  private safeListRuns(): AgentRunRecord[] {
    try {
      return this.darkFactory.listRuns({ limit: 200 });
    } catch {
      return [];
    }
  }

  private countActiveRuns(): number {
    return this.safeListRuns().filter((run) => run.status === "running" || run.status === "queued").length;
  }

  private findActiveRun(taskId: string): AgentRunRecord | null {
    return this.safeListRuns().find((run) => run.taskId === taskId && (run.status === "queued" || run.status === "running")) ?? null;
  }

  private countRecentDispatches(runs: AgentRunRecord[], cutoffIso: string): Map<string, number> {
    const cutoffMs = Date.parse(cutoffIso);
    const seenRun = new Set<string>();
    const seenTask = new Set<string>();
    const counts = new Map<string, number>();
    const bump = (agentId: string, runId: string | null, taskId: string | null) => {
      if (!agentId) return;
      if (runId && seenRun.has(runId)) return;
      if (taskId && seenTask.has(taskId)) return;
      if (runId) seenRun.add(runId);
      if (taskId) seenTask.add(taskId);
      counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
    };
    for (const run of runs) {
      const created = Date.parse(run.createdAt);
      if (!Number.isFinite(created) || created < cutoffMs) continue;
      bump(run.agentId, run.id, run.taskId);
    }
    for (const log of this.loadBalanceLogs(cutoffIso)) {
      bump(log.agentId, log.runId, log.taskId);
    }
    return counts;
  }

  private loadBalanceLogs(cutoffIso: string): Array<{ agentId: string; runId: string | null; taskId: string | null }> {
    try {
      const rows = this.db.prepare(
        `SELECT task_id, run_id, agent_id, created_at
         FROM opc_dispatch_balance_log
         WHERE created_at >= ?`,
      ).all(cutoffIso) as Array<Record<string, unknown>>;
      return rows.flatMap((row) => {
        const agentId = typeof row.agent_id === "string" ? row.agent_id : "";
        if (!agentId) return [];
        return [{
          agentId,
          runId: typeof row.run_id === "string" && row.run_id.trim() ? row.run_id : null,
          taskId: typeof row.task_id === "string" && row.task_id.trim() ? row.task_id : null,
        }];
      });
    } catch {
      return [];
    }
  }

  private maxConcurrentAgents(): number {
    try {
      const value = Number(this.darkFactory.getOverview().maxConcurrentAgents);
      if (Number.isFinite(value) && value > 0) return Math.floor(value);
    } catch {
      // 总览读取失败时退回环境变量
    }
    const env = Number(process.env.OPC_MAX_CONCURRENT_AGENTS ?? 3);
    return Number.isFinite(env) && env > 0 ? Math.floor(env) : 3;
  }

  private normalizeSubmit(raw: unknown): NormalizedDispatchInput {
    const parsed = parseWith(submitSchema, raw);
    const mode: UnifiedDispatchMode = parsed.mode
      ?? (parsed.linkId ? "evolution_link"
        : parsed.primitiveId && parsed.itemId ? "consolidation"
          : parsed.downstreamRepos && parsed.downstreamRepos.length > 0 ? "multi_repo"
            : "single");
    return {
      mode,
      title: parsed.title?.trim() ?? "",
      description: parsed.description ?? "",
      project: parsed.project?.trim() ?? "",
      repoPath: parsed.repoPath?.trim() ?? "",
      verifyCommand: parsed.verifyCommand?.trim() ?? "",
      priority: parsed.priority ?? 5,
      tags: parsed.tags ?? [],
      requiredCapabilities: parsed.requiredCapabilities ?? [],
      referenceRepos: (parsed.referenceRepos ?? []).map((repo) => ({
        name: repo.name,
        repoPath: repo.repoPath,
        role: repo.role ?? "reference",
        branch: repo.branch ?? null,
        summary: repo.summary,
      })),
      upstreamProject: parsed.upstreamProject?.trim() || parsed.project?.trim() || "",
      upstreamRepoPath: parsed.upstreamRepoPath?.trim() || "",
      upstreamTitle: parsed.upstreamTitle?.trim() || "",
      upstreamDescription: parsed.upstreamDescription?.trim() || parsed.description || "",
      upstreamVerifyCommand: parsed.upstreamVerifyCommand?.trim() || "",
      downstreamRepos: (parsed.downstreamRepos ?? []).map((repo) => ({
        project: repo.project.trim(),
        repoPath: repo.repoPath?.trim() ?? "",
        title: repo.title?.trim() ?? "",
        description: repo.description?.trim() ?? "",
        verifyCommand: repo.verifyCommand?.trim() ?? "",
        requiredCapabilities: repo.requiredCapabilities ?? [],
      })),
      linkId: parsed.linkId?.trim() ?? "",
      primitiveId: parsed.primitiveId?.trim() ?? "",
      itemId: parsed.itemId?.trim() ?? "",
      strategy: parsed.strategy,
      pinnedAgentId: parsed.pinnedAgentId?.trim() ?? "",
      autoCreatePr: parsed.autoCreatePr,
      executionHost: parsed.executionHost,
      isEmergencyBug: parsed.isEmergencyBug === true,
      dispatchImmediately: parsed.dispatchImmediately !== false,
    };
  }

  private prepareDispatch(input: NormalizedDispatchInput): PreparedDispatch {
    const strategy = input.strategy ?? this.getAutopilotConfig().loadBalanceStrategy;
    const warnings: string[] = [];
    if (strategy === "pinned" && !input.pinnedAgentId) {
      pushUnique(warnings, "未指定 pinnedAgentId，指定策略将退回其余可用 Agent");
    }
    if (input.mode === "evolution_link") {
      if (!input.linkId) throw new ApiError(400, "unified_dispatch_input", "吸收边派发需要 linkId");
      if (!this.repoEvolution) pushUnique(warnings, "仓库演化服务未挂载，提交时会返回 503");
    } else if (input.mode === "consolidation") {
      if (!input.primitiveId || !input.itemId) {
        throw new ApiError(400, "unified_dispatch_input", "架构收敛派发需要 primitiveId 和 itemId");
      }
      if (!this.repoEvolution) pushUnique(warnings, "仓库演化服务未挂载，提交时会返回 503");
    } else if (input.mode === "multi_repo") {
      if (!input.upstreamProject) throw new ApiError(400, "unified_dispatch_input", "多仓协同需要上游项目");
      if (input.downstreamRepos.length === 0) throw new ApiError(400, "unified_dispatch_input", "多仓协同至少需要一个下游仓");
      if (input.downstreamRepos.some((repo) => !repo.description)) {
        throw new ApiError(400, "unified_dispatch_input", "每个下游仓都需要适配说明");
      }
    } else if (!input.title) {
      throw new ApiError(400, "unified_dispatch_input", "请填写任务标题");
    } else if (!input.project && !input.repoPath) {
      throw new ApiError(400, "unified_dispatch_input", "请填写目标项目或仓库路径");
    }

    const nodes = this.planNodes(input, strategy, warnings);
    const primary = nodes[0];
    const pool = primary
      ? this.getAgentPool({
        strategy,
        project: primary.project,
        title: primary.title,
        description: primary.description,
        requiredCapabilities: primary.requiredCapabilities,
        pinnedAgentId: input.pinnedAgentId || undefined,
        isEmergencyBug: input.isEmergencyBug,
      })
      : this.getAgentPool({ strategy, pinnedAgentId: input.pinnedAgentId || undefined, isEmergencyBug: input.isEmergencyBug });
    if (primary && !primary.recommendedAgentId) {
      const recommended = pool.agents.find((item) => item.eligible) ?? null;
      if (recommended) {
        primary.recommendedAgentId = recommended.agentId;
        primary.recommendedAgentName = recommended.agentName;
        primary.score = recommended.lastScore;
        primary.routingReason = this.routingReason(recommended, strategy);
      }
    }
    const chosenItem = pool.agents.find((item) => item.agentId === primary?.recommendedAgentId) ?? pool.agents.find((item) => item.eligible) ?? null;
    if (!chosenItem) pushUnique(warnings, "当前没有可用的 Coding Agent");
    return {
      mode: input.mode,
      strategy,
      resolvedProject: primary?.project ?? "",
      resolvedRepoPath: primary?.resolvedRepoPath ?? null,
      chosenAgent: chosenItem
        ? {
          id: chosenItem.agentId,
          name: chosenItem.agentName,
          score: chosenItem.lastScore,
          reason: this.routingReason(chosenItem, strategy),
        }
        : null,
      candidateScores: pool.agents,
      nodes,
      warnings,
    };
  }

  private planNodes(input: NormalizedDispatchInput, strategy: LoadBalanceStrategy, warnings: string[]): PreparedNode[] {
    if (input.mode === "multi_repo") {
      const upstream = this.resolveCanonicalProject(input.upstreamProject, {
        repoPath: input.upstreamRepoPath,
        verifyCommand: input.upstreamVerifyCommand,
      });
      this.warnResolution(warnings, input.upstreamProject, upstream, "上游");
      const upstreamTitle = input.upstreamTitle || input.title || `${upstream.project} 上游底座`;
      const nodes: PreparedNode[] = [
        this.decorateNode({
          role: "upstream",
          project: upstream.project,
          title: upstreamTitle,
          description: input.upstreamDescription || input.description,
          dependsOnIndices: [],
          resolved: upstream,
          requiredCapabilities: input.requiredCapabilities,
          strategy,
          pinnedAgentId: input.pinnedAgentId,
          isEmergencyBug: input.isEmergencyBug,
          warnings,
        }),
      ];
      for (const repo of input.downstreamRepos) {
        const resolved = this.resolveCanonicalProject(repo.project, {
          repoPath: repo.repoPath,
          verifyCommand: repo.verifyCommand,
        });
        this.warnResolution(warnings, repo.project, resolved, `下游 ${repo.project}`);
        nodes.push(this.decorateNode({
          role: "downstream",
          project: resolved.project,
          title: repo.title || `${resolved.project} 下游适配`,
          description: repo.description,
          dependsOnIndices: [0],
          resolved,
          requiredCapabilities: repo.requiredCapabilities.length > 0 ? repo.requiredCapabilities : input.requiredCapabilities,
          strategy,
          pinnedAgentId: input.pinnedAgentId,
          isEmergencyBug: input.isEmergencyBug,
          warnings,
        }));
      }
      return nodes;
    }

    if (input.mode === "evolution_link") {
      const rawProject = input.project || input.upstreamProject;
      const resolved = rawProject
        ? this.resolveCanonicalProject(rawProject, { repoPath: input.repoPath, verifyCommand: input.verifyCommand })
        : { project: "", assetId: null, mainlineId: null, repoPath: looksLikeLocalPath(input.repoPath), verifyCommand: input.verifyCommand };
      if (!resolved.project) pushUnique(warnings, "吸收边的目标项目将在落地时由仓库演化服务解析");
      if (rawProject) this.warnResolution(warnings, rawProject, resolved, "吸收边");
      return [this.decorateNode({
        role: "single",
        project: resolved.project || rawProject || "evolution-link",
        title: input.title || `吸收边 ${input.linkId}`,
        description: input.description,
        dependsOnIndices: [],
        resolved,
        requiredCapabilities: input.requiredCapabilities,
        strategy,
        pinnedAgentId: input.pinnedAgentId,
        isEmergencyBug: input.isEmergencyBug,
        warnings,
      })];
    }

    if (input.mode === "consolidation") {
      const rawProject = input.upstreamProject || input.project;
      const resolved = rawProject
        ? this.resolveCanonicalProject(rawProject, { repoPath: input.upstreamRepoPath || input.repoPath, verifyCommand: input.verifyCommand })
        : { project: "", assetId: null, mainlineId: null, repoPath: null, verifyCommand: input.verifyCommand };
      if (!resolved.project) pushUnique(warnings, "架构收敛的上游项目将在启动计划时解析");
      pushUnique(warnings, "下游适配任务由架构收敛计划生成，预览阶段只展示上游");
      return [this.decorateNode({
        role: "upstream",
        project: resolved.project || rawProject || "consolidation",
        title: input.upstreamTitle || input.title || "架构底座收敛",
        description: input.upstreamDescription || input.description,
        dependsOnIndices: [],
        resolved,
        requiredCapabilities: input.requiredCapabilities,
        strategy,
        pinnedAgentId: input.pinnedAgentId,
        isEmergencyBug: input.isEmergencyBug,
        warnings,
      })];
    }

    const rawProject = input.project || basenameOf(input.repoPath);
    const resolved = this.resolveCanonicalProject(rawProject, {
      repoPath: input.repoPath,
      verifyCommand: input.verifyCommand,
    });
    this.warnResolution(warnings, rawProject, resolved, "目标仓库");
    return [this.decorateNode({
      role: "single",
      project: resolved.project,
      title: input.title,
      description: input.description,
      dependsOnIndices: [],
      resolved,
      requiredCapabilities: input.requiredCapabilities,
      strategy,
      pinnedAgentId: input.pinnedAgentId,
      isEmergencyBug: input.isEmergencyBug,
      warnings,
    })];
  }

  private decorateNode(input: {
    role: PreparedNode["role"];
    project: string;
    title: string;
    description: string;
    dependsOnIndices: number[];
    resolved: ResolvedProject;
    requiredCapabilities: string[];
    strategy: LoadBalanceStrategy;
    pinnedAgentId: string;
    isEmergencyBug: boolean;
    warnings: string[];
  }): PreparedNode {
    const pool = this.getAgentPool({
      strategy: input.strategy,
      project: input.project,
      title: input.title,
      description: input.description,
      requiredCapabilities: input.requiredCapabilities,
      pinnedAgentId: input.pinnedAgentId || undefined,
      isEmergencyBug: input.isEmergencyBug,
    });
    const chosen = pool.agents.find((item) => item.eligible) ?? null;
    if (!input.resolved.repoPath) {
      pushUnique(input.warnings, `${input.role === "downstream" ? "下游" : "仓库"} ${input.project} 未解析到本地路径`);
    }
    if (!chosen) pushUnique(input.warnings, `${input.project} 当前没有可用的 Coding Agent`);
    return {
      role: input.role,
      project: input.project,
      title: sliceText(input.title, 300),
      description: input.description.slice(0, 10_000),
      dependsOnIndices: input.dependsOnIndices,
      resolvedRepoPath: input.resolved.repoPath,
      verifyCommand: input.resolved.verifyCommand,
      requiredCapabilities: input.requiredCapabilities,
      assetId: input.resolved.assetId,
      mainlineId: input.resolved.mainlineId,
      recommendedAgentId: chosen?.agentId ?? null,
      recommendedAgentName: chosen?.agentName ?? null,
      routingReason: chosen ? this.routingReason(chosen, input.strategy) : "无可用 Coding Agent",
      score: chosen?.lastScore ?? 0,
    };
  }

  private warnResolution(warnings: string[], raw: string, resolved: ResolvedProject, label: string): void {
    if (raw && resolved.project && !sameText(raw, resolved.project)) {
      pushUnique(warnings, `${label}已从「${raw}」规范为项目「${resolved.project}」`);
    }
  }

  private toPreview(prepared: PreparedDispatch): UnifiedDispatchPreviewResult {
    const plannedTasks: PlannedDispatchTaskPreview[] = prepared.nodes.map((node) => ({
      role: node.role,
      project: node.project,
      title: node.title,
      dependsOnIndices: node.dependsOnIndices,
      resolvedRepoPath: node.resolvedRepoPath,
      recommendedAgentId: node.recommendedAgentId,
      recommendedAgentName: node.recommendedAgentName,
      routingReason: node.routingReason,
    }));
    return {
      mode: prepared.mode,
      strategy: prepared.strategy,
      resolvedProject: prepared.resolvedProject,
      resolvedRepoPath: prepared.resolvedRepoPath,
      chosenAgent: prepared.chosenAgent,
      candidateScores: prepared.candidateScores,
      plannedTasks,
      warnings: prepared.warnings,
    };
  }

  private routingReason(item: AgentLoadPoolItem, strategy: LoadBalanceStrategy): string {
    const label = LOAD_BALANCE_STRATEGY_LABELS[strategy];
    return `${item.agentName} · ${label} · 得分 ${item.lastScore}`;
  }

  private async submitSingle(input: NormalizedDispatchInput, actor: string): Promise<UnifiedDispatchSubmitResult> {
    const prepared = this.prepareDispatch(input);
    const node = prepared.nodes[0];
    if (!node) throw new ApiError(400, "unified_dispatch_input", "没有可创建的任务");
    const task = this.taskPlanning.createTask({
      project: node.project,
      title: node.title,
      description: node.description,
      priority: input.priority,
      tags: mergeTags(["unified-dispatch"], input.tags),
      sourceRef: "unified-dispatch",
      verifyCommand: node.verifyCommand,
      mainlineId: node.mainlineId,
      assetId: node.assetId,
      metadata: this.taskMetadata(input, prepared.strategy, actor, {
        repoPath: node.resolvedRepoPath,
        mode: "single",
      }),
    });
    return this.finishCreated(prepared, [task], null, input, actor);
  }

  private async submitMulti(input: NormalizedDispatchInput, actor: string): Promise<UnifiedDispatchSubmitResult> {
    const prepared = this.prepareDispatch(input);
    const upstream = prepared.nodes[0];
    if (!upstream) throw new ApiError(400, "unified_dispatch_input", "多仓协同缺少上游任务");
    const created = this.taskPlanning.createEpicWithSubtasks({
      project: upstream.project,
      title: sliceText(input.title || upstream.title, 300),
      description: (input.description || upstream.description).slice(0, 10_000),
      priority: input.priority,
      tags: mergeTags(["unified-dispatch", "multi-repo"], input.tags),
      sourceRef: "unified-dispatch:multi-repo",
      verifyCommand: upstream.verifyCommand,
      mainlineId: upstream.mainlineId,
      assetId: upstream.assetId,
      metadata: this.taskMetadata(input, prepared.strategy, actor, { mode: "multi_repo", repoPath: upstream.resolvedRepoPath }),
      subtasks: prepared.nodes.map((node) => ({
        title: node.title,
        description: node.description,
        priority: input.priority,
        tags: mergeTags(["unified-dispatch", "multi-repo"], input.tags),
        verifyCommand: node.verifyCommand,
        mainlineId: node.mainlineId,
        assetId: node.assetId,
        dependsOnIndices: node.dependsOnIndices,
        metadata: {
          ...this.taskMetadata(input, prepared.strategy, actor, {
            mode: "multi_repo",
            repoPath: node.resolvedRepoPath,
          }),
          multiRepoRole: node.role === "downstream" ? "downstream" : "upstream",
          autoUnlockDownstream: true,
          upstreamProject: upstream.project,
          upstreamRepoPath: upstream.resolvedRepoPath,
          requiredCapabilities: node.requiredCapabilities,
        },
      })),
    });
    const subtasks: PlanningTask[] = [];
    for (let index = 0; index < created.subtasks.length; index += 1) {
      const sub = created.subtasks[index]!;
      const node = prepared.nodes[index];
      if (node && sub.project !== node.project) {
        subtasks.push(this.taskPlanning.updateTask(sub.id, { project: node.project }));
      } else {
        subtasks.push(sub);
      }
    }
    const tasks: PlanningTask[] = [this.taskPlanning.getTask(created.epic.id), ...subtasks];
    const actionable = subtasks;
    const upstreamTask = actionable[0];
    const downstreamIds = actionable.slice(1).map((task) => task.id);
    if (!input.dispatchImmediately || !upstreamTask) {
      return {
        mode: "multi_repo",
        epicId: created.epic.id,
        tasks,
        dispatchedRuns: [],
        deferredTaskIds: actionable.map((task) => task.id),
        summary: input.dispatchImmediately ? "多仓任务已创建，但没有可派发的上游子任务" : "多仓任务已创建，等待手动派发上游",
      };
    }
    try {
      const receipt = await this.dispatchExistingTask(upstreamTask.id, this.dispatchOptions(input, actor));
      return {
        mode: "multi_repo",
        epicId: created.epic.id,
        tasks,
        dispatchedRuns: [receipt],
        deferredTaskIds: downstreamIds,
        summary: `已创建多仓 Epic，上游已派发给 ${receipt.agentName}，${downstreamIds.length} 个下游等待解锁`,
      };
    } catch (err) {
      return {
        mode: "multi_repo",
        epicId: created.epic.id,
        tasks,
        dispatchedRuns: [],
        deferredTaskIds: actionable.map((task) => task.id),
        summary: `多仓任务已创建，但上游派发失败：${errorText(err)}`,
      };
    }
  }

  private async submitEvolution(input: NormalizedDispatchInput, actor: string): Promise<UnifiedDispatchSubmitResult> {
    this.prepareDispatch(input);
    const evolution = this.requireEvolution("仓库演化服务未挂载，无法把吸收边转为任务");
    if (!evolution.promoteLinkToTask) {
      throw new ApiError(503, "repo_evolution_unavailable", "仓库演化服务未提供吸收边转任务");
    }
    const resolved = input.project
      ? this.resolveCanonicalProject(input.project, { repoPath: input.repoPath, verifyCommand: input.verifyCommand })
      : null;
    const promoted = await evolution.promoteLinkToTask(input.linkId, {
      title: input.title || undefined,
      description: input.description || undefined,
      project: resolved?.project || input.project || undefined,
      verifyCommand: input.verifyCommand || resolved?.verifyCommand || undefined,
      priority: input.priority,
      dispatchImmediately: false,
      autoCreatePr: input.autoCreatePr,
    });
    const task = this.taskPlanning.getTask(promoted.taskId);
    if (!input.dispatchImmediately || promoted.runId) {
      const runs = promoted.runId
        ? [this.syntheticReceipt(task, promoted.runId, promoted.agentName ?? null, input.strategy ?? this.getAutopilotConfig().loadBalanceStrategy)]
        : [];
      return {
        mode: "evolution_link",
        epicId: task.parentId && task.type !== "epic" ? task.parentId : null,
        tasks: [task],
        dispatchedRuns: runs,
        deferredTaskIds: runs.length > 0 ? [] : [task.id],
        linkId: input.linkId,
        summary: runs.length > 0 ? `吸收边已转为任务并已有运行 ${promoted.runId}` : "吸收边已转为任务，等待手动派发",
      };
    }
    try {
      const receipt = await this.dispatchExistingTask(task.id, this.dispatchOptions(input, actor));
      return {
        mode: "evolution_link",
        epicId: task.parentId,
        tasks: [this.taskPlanning.getTask(task.id)],
        dispatchedRuns: [receipt],
        deferredTaskIds: [],
        linkId: input.linkId,
        summary: `吸收边已转为任务，并派发给 ${receipt.agentName}`,
      };
    } catch (err) {
      return {
        mode: "evolution_link",
        epicId: task.parentId,
        tasks: [task],
        dispatchedRuns: [],
        deferredTaskIds: [task.id],
        linkId: input.linkId,
        summary: `吸收边已转为任务，但负载均衡派发失败：${errorText(err)}`,
      };
    }
  }

  private async submitConsolidation(input: NormalizedDispatchInput, actor: string): Promise<UnifiedDispatchSubmitResult> {
    this.prepareDispatch(input);
    const evolution = this.requireEvolution("仓库演化服务未挂载，无法启动架构收敛");
    if (!evolution.launchConsolidationPlan) {
      throw new ApiError(503, "repo_evolution_unavailable", "仓库演化服务未提供架构收敛计划");
    }
    const upstream = input.upstreamProject
      ? this.resolveCanonicalProject(input.upstreamProject, {
        repoPath: input.upstreamRepoPath,
        verifyCommand: input.verifyCommand,
      })
      : null;
    const launched = await evolution.launchConsolidationPlan(input.primitiveId, {
      itemId: input.itemId,
      upstreamProject: upstream?.project || input.upstreamProject || undefined,
      upstreamRepoPath: upstream?.repoPath || input.upstreamRepoPath || undefined,
      dispatchImmediately: false,
      autoCreatePr: input.autoCreatePr,
    });
    const tasks = this.loadTasks([launched.epicId, launched.upstreamTaskId, ...launched.downstreamTaskIds]);
    const downstreamIds = launched.downstreamTaskIds;
    if (!input.dispatchImmediately || launched.dispatchedRunId) {
      const upstreamTask = tasks.find((task) => task.id === launched.upstreamTaskId) ?? null;
      const runs = launched.dispatchedRunId && upstreamTask
        ? [this.syntheticReceipt(upstreamTask, launched.dispatchedRunId, launched.dispatchedAgentName ?? null, input.strategy ?? this.getAutopilotConfig().loadBalanceStrategy)]
        : [];
      return {
        mode: "consolidation",
        epicId: launched.epicId,
        tasks,
        dispatchedRuns: runs,
        deferredTaskIds: runs.length > 0 ? downstreamIds : [launched.upstreamTaskId, ...downstreamIds],
        primitiveId: input.primitiveId,
        itemId: input.itemId,
        summary: runs.length > 0
          ? `架构收敛已启动，上游已有运行，${downstreamIds.length} 个下游等待解锁`
          : "架构收敛已启动，等待手动派发上游",
      };
    }
    try {
      const receipt = await this.dispatchExistingTask(launched.upstreamTaskId, this.dispatchOptions(input, actor));
      return {
        mode: "consolidation",
        epicId: launched.epicId,
        tasks: this.loadTasks([launched.epicId, launched.upstreamTaskId, ...downstreamIds]),
        dispatchedRuns: [receipt],
        deferredTaskIds: downstreamIds,
        primitiveId: input.primitiveId,
        itemId: input.itemId,
        summary: `架构收敛已启动，上游已派发给 ${receipt.agentName}，${downstreamIds.length} 个下游等待解锁`,
      };
    } catch (err) {
      return {
        mode: "consolidation",
        epicId: launched.epicId,
        tasks,
        dispatchedRuns: [],
        deferredTaskIds: [launched.upstreamTaskId, ...downstreamIds],
        primitiveId: input.primitiveId,
        itemId: input.itemId,
        summary: `架构收敛已启动，但上游派发失败：${errorText(err)}`,
      };
    }
  }

  private async finishCreated(
    prepared: PreparedDispatch,
    tasks: PlanningTask[],
    epicId: string | null,
    input: NormalizedDispatchInput,
    actor: string,
  ): Promise<UnifiedDispatchSubmitResult> {
    const task = tasks[0];
    if (!task) throw new ApiError(500, "unified_dispatch_empty", "任务创建后没有返回记录");
    if (!input.dispatchImmediately) {
      return {
        mode: prepared.mode,
        epicId,
        tasks,
        dispatchedRuns: [],
        deferredTaskIds: [task.id],
        summary: "任务已创建，等待手动派发",
      };
    }
    try {
      const receipt = await this.dispatchExistingTask(task.id, this.dispatchOptions(input, actor));
      return {
        mode: prepared.mode,
        epicId,
        tasks: [this.taskPlanning.getTask(task.id)],
        dispatchedRuns: [receipt],
        deferredTaskIds: [],
        summary: `已创建任务并派发给 ${receipt.agentName}`,
      };
    } catch (err) {
      return {
        mode: prepared.mode,
        epicId,
        tasks,
        dispatchedRuns: [],
        deferredTaskIds: [task.id],
        summary: `任务已创建，但派发失败：${errorText(err)}`,
      };
    }
  }

  private dispatchOptions(input: NormalizedDispatchInput, actor: string) {
    return {
      strategy: input.strategy,
      pinnedAgentId: input.pinnedAgentId || undefined,
      autoCreatePr: input.autoCreatePr,
      executionHost: input.executionHost,
      isEmergencyBug: input.isEmergencyBug,
      referenceRepos: input.referenceRepos,
      requiredCapabilities: input.requiredCapabilities,
      triggeredBy: actor || "unified_dispatch",
    };
  }

  private taskMetadata(
    input: NormalizedDispatchInput,
    strategy: LoadBalanceStrategy,
    actor: string,
    extra: { mode: UnifiedDispatchMode; repoPath: string | null },
  ): Record<string, unknown> {
    return {
      originTrack: "opc_dispatched",
      referenceRepos: input.referenceRepos,
      loadBalanceStrategy: strategy,
      unifiedDispatchMode: extra.mode,
      repoPath: extra.repoPath,
      actor,
      autoCreatePr: input.autoCreatePr ?? false,
      executionHost: input.executionHost ?? null,
      isEmergencyBug: input.isEmergencyBug,
      requiredCapabilities: input.requiredCapabilities,
    };
  }

  private requireEvolution(message: string): EvolutionBridge {
    const evolution = this.evolution();
    if (!evolution) throw new ApiError(503, "repo_evolution_unavailable", message);
    return evolution;
  }

  private loadTasks(ids: string[]): PlanningTask[] {
    const tasks: PlanningTask[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      try {
        tasks.push(this.taskPlanning.getTask(id));
      } catch {
        // 演化服务返回的任务可能尚未可见
      }
    }
    return tasks;
  }

  private rememberDispatch(
    task: PlanningTask,
    run: AgentRunRecord,
    extra: { strategy: LoadBalanceStrategy; score: number; reason: string; referenceRepos: ReferenceRepoContext[]; triggeredBy: string },
  ): void {
    const keepStatus = task.status === "done" || task.status === "published" || task.status === "archived" || task.status === "review" || task.status === "pr_open";
    try {
      this.taskPlanning.updateTask(task.id, {
        status: keepStatus ? task.status : "in_progress",
        assigneeType: "agent",
        assigneeId: run.agentId,
        assigneeName: run.agentName,
        latestRunId: run.id,
        metadata: {
          ...task.metadata,
          originTrack: task.metadata.originTrack ?? "opc_dispatched",
          referenceRepos: extra.referenceRepos,
          loadBalanceStrategy: extra.strategy,
          lastDispatchRunId: run.id,
          lastDispatchAgentId: run.agentId,
          lastDispatchTriggeredBy: extra.triggeredBy,
        },
      });
    } catch {
      // 运行已经入库，任务板回写失败不回滚暗工厂。
    }
    try {
      this.db.prepare(
        `INSERT INTO opc_dispatch_balance_log
           (id, task_id, run_id, agent_id, agent_name, strategy, score, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        makeId("dbl"),
        task.id,
        run.id,
        run.agentId,
        run.agentName,
        extra.strategy,
        round2(extra.score),
        sliceText(extra.reason, 1000),
        this.nowIso(),
      );
    } catch {
      // 审计日志失败不回滚已成功的派发
    }
  }

  private dispatchReason(
    strategy: LoadBalanceStrategy,
    candidate: AgentLoadPoolItem,
    attempt: number,
    triggeredBy?: string,
  ): string {
    const failover = attempt > 0 ? `，第 ${attempt + 1} 次故障转移` : "";
    const actor = triggeredBy ? `[${triggeredBy}] ` : "";
    return `${actor}${LOAD_BALANCE_STRATEGY_LABELS[strategy]} 得分 ${candidate.lastScore}${failover}`;
  }

  private toReceipt(
    task: PlanningTask,
    run: AgentRunRecord,
    strategy: LoadBalanceStrategy,
    score: number,
    reason: string,
  ): DispatchedRunReceipt {
    return {
      taskId: task.id,
      taskTitle: task.title,
      project: run.project || task.project,
      runId: run.id,
      agentId: run.agentId,
      agentName: run.agentName,
      status: run.status,
      reason: reason || `${LOAD_BALANCE_STRATEGY_LABELS[strategy]} 得分 ${score}`,
      strategy,
    };
  }

  private receiptFromExisting(
    task: PlanningTask,
    run: AgentRunRecord,
    strategy: LoadBalanceStrategy | undefined,
    triggeredBy?: string,
  ): DispatchedRunReceipt {
    const resolvedStrategy = strategy ?? this.getAutopilotConfig().loadBalanceStrategy;
    this.rememberAssignment(task, run);
    return this.toReceipt(task, run, resolvedStrategy, 0, `${triggeredBy ? `[${triggeredBy}] ` : ""}任务已有进行中的运行 ${run.id}`);
  }

  private rememberAssignment(task: PlanningTask, run: AgentRunRecord): void {
    if (task.latestRunId === run.id && task.assigneeId === run.agentId && task.status === "in_progress") return;
    const keepStatus = task.status === "done" || task.status === "published" || task.status === "archived" || task.status === "review" || task.status === "pr_open";
    try {
      this.taskPlanning.updateTask(task.id, {
        status: keepStatus ? task.status : "in_progress",
        assigneeType: "agent",
        assigneeId: run.agentId,
        assigneeName: run.agentName,
        latestRunId: run.id,
      });
    } catch {
      // 已有运行时回写失败不影响回执
    }
  }

  private syntheticReceipt(
    task: PlanningTask,
    runId: string,
    agentName: string | null,
    strategy: LoadBalanceStrategy,
  ): DispatchedRunReceipt {
    return {
      taskId: task.id,
      taskTitle: task.title,
      project: task.project,
      runId,
      agentId: task.assigneeId ?? "",
      agentName: agentName || task.assigneeName || "Coding Agent",
      status: task.status,
      reason: "演化服务已完成派发",
      strategy,
    };
  }

  private upstreamReference(
    completedTaskId: string,
    context?: { branchName?: string | null; repoPath?: string | null; worktreePath?: string | null; summary?: string },
  ): ReferenceRepoContext | null {
    let completed: PlanningTask | null = null;
    try {
      completed = this.taskPlanning.getTask(completedTaskId);
    } catch {
      completed = null;
    }
    const hinted = typeof completed?.metadata.repoPath === "string" ? completed.metadata.repoPath : null;
    const resolved = completed
      ? this.resolveCanonicalProject(completed.project, { repoPath: hinted, verifyCommand: completed.verifyCommand })
      : null;
    const repoPath = context?.worktreePath?.trim()
      || context?.repoPath?.trim()
      || resolved?.repoPath
      || "";
    if (!repoPath) return null;
    const repo: ReferenceRepoContext = {
      role: "upstream",
      name: completed?.project || completedTaskId,
      repoPath,
      branch: context?.branchName ?? null,
    };
    if (context?.summary?.trim()) repo.summary = context.summary.trim().slice(0, 1000);
    return repo;
  }

  private async dispatchReadyAutopilotTasks(
    strategy: LoadBalanceStrategy,
    slots: number,
    notes: string[],
  ): Promise<number> {
    let tasks: PlanningTaskWithSubtasks[] = [];
    try {
      tasks = this.taskPlanning.listTasks({ status: "todo", includeSubtasks: true });
    } catch (err) {
      pushUnique(notes, `读取待派发任务失败：${errorText(err)}`);
      return 0;
    }
    const ready = tasks
      .filter((task) => task.type !== "epic")
      .filter((task) => task.tags.some((tag) => tag === "repo-evolution" || tag === "multi-repo"))
      .filter((task) => !this.findActiveRun(task.id))
      .filter((task) => {
        try {
          return this.taskPlanning.areDependenciesMet(task.id).met;
        } catch {
          return false;
        }
      })
      .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
    let dispatched = 0;
    for (const task of ready) {
      if (dispatched >= slots) break;
      try {
        await this.dispatchExistingTask(task.id, { strategy, triggeredBy: "autopilot_tick" });
        dispatched += 1;
      } catch (err) {
        pushUnique(notes, `任务 ${task.id} 派发失败：${errorText(err)}`);
      }
    }
    return dispatched;
  }

  private skippedCycle(
    triggeredBy: AutopilotCycleSummary["triggeredBy"],
    dryRun: boolean,
    skippedReason: string,
    enabled = false,
    startedAt = this.nowIso(),
  ): AutopilotCycleSummary {
    const completedAt = this.nowIso();
    return {
      id: makeId("apc"),
      triggeredBy,
      dryRun,
      enabled,
      synced: false,
      analyzedLinks: 0,
      submittedDecisions: 0,
      dispatchedTasks: 0,
      unlockedDownstreamTasks: 0,
      absorbedLinks: 0,
      skippedReason,
      notes: [],
      startedAt,
      completedAt,
    };
  }

  private persistCycle(summary: AutopilotCycleSummary): void {
    try {
      this.db.prepare(
        `INSERT INTO opc_autopilot_cycles
           (id, triggered_by, dry_run, enabled, summary_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        summary.id,
        summary.triggeredBy,
        summary.dryRun ? 1 : 0,
        summary.enabled ? 1 : 0,
        JSON.stringify(summary),
        summary.completedAt,
      );
      const config = this.getAutopilotConfig();
      this.writeConfig({
        ...config,
        lastTickAt: summary.completedAt,
        lastSyncAt: summary.synced ? summary.completedAt : config.lastSyncAt,
        updatedAt: summary.completedAt,
      });
    } catch (err) {
      summary.notes.push(`节拍结果写入失败：${errorText(err)}`);
    }
  }

  private parseCycle(raw: unknown): AutopilotCycleSummary | null {
    try {
      const value = typeof raw === "string" ? JSON.parse(raw) as unknown : raw;
      if (!value || typeof value !== "object") return null;
      const row = value as Partial<AutopilotCycleSummary>;
      if (typeof row.id !== "string" || typeof row.startedAt !== "string" || typeof row.completedAt !== "string") return null;
      const triggered = row.triggeredBy;
      return {
        id: row.id,
        triggeredBy: triggered === "scheduled" || triggered === "toggle" || triggered === "event" ? triggered : "manual",
        dryRun: row.dryRun === true,
        enabled: row.enabled === true,
        synced: row.synced === true,
        analyzedLinks: asInt(row.analyzedLinks, 0),
        submittedDecisions: asInt(row.submittedDecisions, 0),
        dispatchedTasks: asInt(row.dispatchedTasks, 0),
        unlockedDownstreamTasks: asInt(row.unlockedDownstreamTasks, 0),
        absorbedLinks: asInt(row.absorbedLinks, 0),
        skippedReason: typeof row.skippedReason === "string" ? row.skippedReason : null,
        notes: Array.isArray(row.notes) ? row.notes.filter((note): note is string => typeof note === "string") : [],
        startedAt: row.startedAt,
        completedAt: row.completedAt,
      };
    } catch {
      return null;
    }
  }

  private workstreamBrief(task: PlanningTask, role: MultiRepoWorkstreamTaskBrief["role"]): MultiRepoWorkstreamTaskBrief {
    return {
      id: task.id,
      project: task.project,
      title: task.title,
      status: task.status,
      dependsOn: task.dependsOn,
      assigneeName: task.assigneeName,
      latestRunId: task.latestRunId,
      prUrl: task.prUrl,
      role,
    };
  }
}

interface ConfigRow {
  enabled?: unknown;
  automation_mode?: unknown;
  auto_sync_interval_hours?: unknown;
  auto_analyze_top_k?: unknown;
  auto_dispatch_enabled?: unknown;
  auto_create_pr?: unknown;
  auto_multi_repo_unlock?: unknown;
  max_concurrent_autopilot_runs?: unknown;
  load_balance_strategy?: unknown;
  last_tick_at?: unknown;
  last_sync_at?: unknown;
  updated_at?: unknown;
}

export function registerUnifiedDispatchRoutes(
  app: Hono,
  service: UnifiedDispatchService,
  user: (c: Context) => { id: string; name: string },
  submitToken?: string,
): void {
  const { permits } = submitAuth(submitToken);
  const guard = (c: Context): string => {
    c.header("Cache-Control", "no-store");
    if (permits(c)) return "submit-token";
    const principal = user(c);
    return principal.name || principal.id || "founder";
  };
  const readJson = async (c: Context): Promise<unknown> => {
    try {
      return await c.req.json();
    } catch {
      return {};
    }
  };

  app.get("/api/opc/autopilot", async (c) => {
    guard(c);
    return c.json(await service.getAutopilotStatus());
  });
  app.patch("/api/opc/autopilot", async (c) => {
    const actor = guard(c);
    const patch = parseWith(updateConfigSchema, await readJson(c));
    return c.json(await service.updateAutopilotConfig(patch, actor));
  });
  app.post("/api/opc/autopilot/toggle", async (c) => {
    const actor = guard(c);
    const body = parseWith(toggleSchema, await readJson(c));
    return c.json(await service.toggleAutopilot(body.enabled, actor));
  });
  app.post("/api/opc/autopilot/tick", async (c) => {
    guard(c);
    const body = parseWith(tickSchema, await readJson(c));
    return c.json(await service.runAutopilotTick({
      dryRun: body.dryRun,
      forceSync: body.forceSync,
      triggeredBy: body.triggeredBy ?? "manual",
    }));
  });
  app.get("/api/opc/dispatch/pool", (c) => {
    guard(c);
    const strategyRaw = c.req.query("strategy");
    let strategy: LoadBalanceStrategy | undefined;
    if (strategyRaw) {
      if (!isStrategy(strategyRaw)) throw new ApiError(400, "unified_dispatch_input", "不支持的负载均衡策略");
      strategy = strategyRaw;
    }
    const capabilities = (c.req.query("requiredCapabilities") ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const emergency = c.req.query("isEmergencyBug");
    return c.json(service.getAgentPool({
      strategy,
      project: c.req.query("project") || undefined,
      title: c.req.query("title") || undefined,
      description: c.req.query("description") || undefined,
      pinnedAgentId: c.req.query("pinnedAgentId") || undefined,
      requiredCapabilities: capabilities.length > 0 ? capabilities : undefined,
      isEmergencyBug: emergency === "1" || emergency === "true",
    }));
  });
  app.post("/api/opc/dispatch/preview", async (c) => {
    guard(c);
    return c.json(await service.previewDispatch(await readJson(c)));
  });
  app.post("/api/opc/dispatch/submit", async (c) => {
    const actor = guard(c);
    return c.json(await service.submitDispatch(await readJson(c), actor));
  });
  app.get("/api/opc/dispatch/workstreams", (c) => {
    guard(c);
    const limit = Number(c.req.query("limit") ?? 20);
    return c.json({ workstreams: service.listMultiRepoWorkstreams(Number.isFinite(limit) ? limit : 20) });
  });
}
