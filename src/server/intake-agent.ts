import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AgentExecutionHost } from "../dark-factory-types.ts";
import {
  FORMATION_MODES,
  PIPELINE_STAGES,
  TASK_COMPLEXITIES,
  TASK_RISK_TIERS,
  mapTaskStatusToPipelineStage,
  type FormationMode,
  type IntakeConfirmInput,
  type IntakeJobCreatedTask,
  type IntakeJobView,
  type IntakeJobsListView,
  type IntakeProposal,
  type IntakeProviderKind,
  type IntakeSendInput,
  type IntakeSessionView,
  type IntakeSubmitInput,
  type IntakeSubmitMode,
  type IntakeTurn,
  type PipelineStage,
  type TaskComplexity,
  type TaskRiskTier,
} from "../execution-pipeline-types.ts";
import type { LoadBalanceStrategy } from "../unified-dispatch-types.ts";
import { buildEnrichedPath, resolveExecutableInPath } from "./herdr-direct-dispatch.ts";
import { ApiError } from "./logic.ts";
import { StageHomeClient, type HomeTask } from "./stage-home-client.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

const AGENT_HOME_PROMPT_LIMIT = 3400;
const LOCAL_PROMPT_LIMIT = 12_000;
const REPLY_LIMIT = 8000;
const AGENT_HOME_TIMEOUT_MS = 18_000;
const AGENT_HOME_SERVICE_TIMEOUT_MS = 22_000;
const AGENT_HOME_JOB_TIMEOUT_MS = 75_000;
const LOCAL_TIMEOUT_MS = 20_000;
const LOCAL_SERVICE_TIMEOUT_MS = 25_000;
const LOCAL_JOB_TIMEOUT_MS = 45_000;
const STALE_JOB_MS = 180_000;
const MAX_CONCURRENT_INTAKE_JOBS = 4;
const AGENT_HOME_FALLBACK_REASON = "Agent Home 暂不可用，已自动切本地 PM CLI 接管";
const CLI_ORDER = ["claude", "agy", "codex", "grok"] as const;
const SCRUB_CLI_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ORCA_AGENT_SESSION_ID",
  "ORCA_AGENT_SESSION_SPAWN_TOKEN",
  "ORCA_STRUCTURED_SESSION",
  "AWS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "PIP_CERT",
  "REQUESTS_CA_BUNDLE",
  "SSL_CERT_FILE",
  "npm_config_cafile",
] as const;
const TODO_ANALYSIS_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    summary: { type: "string" },
    todos: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          project: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "integer", minimum: 1, maximum: 10 },
          complexity: { type: "string", enum: ["simple", "medium", "complex"] },
          riskTier: { type: "string", enum: ["trivial", "low", "medium", "high"] },
          formation: { type: "string", enum: ["auto", "solo", "decompose", "race", "relay", "pair", "audit"] },
          verifyCommand: { type: "string" },
          targetHost: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["project", "title", "description"],
      },
    },
  },
  required: ["summary", "todos"],
});
const HOME_FAILURE = new Set([
  "failed",
  "error",
  "cancelled",
  "canceled",
  "expired",
  "rejected",
  "waiting_approval",
  "blocked",
]);
const EXECUTION_HOSTS = ["subprocess", "herdr"] as const;
const LOAD_STRATEGIES = ["balanced", "least_loaded", "quota_first", "pinned"] as const;
const ACTION_VERB = /实现|修复|添加|新增|重构|优化|写|接入|支持|删除|调整|implement|fix|add|build|refactor|update/i;
const VERIFY_COMMAND = /\b(npm test|npm run [\w:-]+|pnpm(?:\s+[\w:-]+)?|yarn test|bun test|npx tsc(?:\s+--[\w-]+)*|pytest|cargo test|go test)\b/;
const GITHUB_REPO = /https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/g;

export interface IntakeContextPacket {
  projects: Array<{ name: string; repoPath: string | null; protectedRepo?: boolean; summary?: string }>;
  activeTasks: Array<{ id: string; project: string; title: string; stage: string }>;
  pendingEvolutionCount: number;
  gtmSummaryNote?: string;
  availableAgents: string[];
  fleetNodes: string[];
}

export interface IntakeProviderReply {
  reply: string;
  proposal: IntakeProposal | null;
  botName: string;
}

export interface IntakeAnalyzedTodo {
  project: string;
  title: string;
  description: string;
  priority: number;
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
  formation: FormationMode;
  verifyCommand?: string;
  targetHost?: string;
  tags?: string[];
}

export interface IntakeTodoAnalysisResult {
  summary: string;
  todos: IntakeAnalyzedTodo[];
  botName: string;
}

export interface IntakeProvider {
  kind: IntakeProviderKind;
  isAvailable(): Promise<boolean>;
  converse(input: {
    history: IntakeTurn[];
    text: string;
    context: IntakeContextPacket;
    projectHint?: string;
  }): Promise<IntakeProviderReply>;
  analyzeForTodos?(input: {
    text: string;
    context: IntakeContextPacket;
    projectHint?: string;
    executorId?: string | null;
    timeoutMs?: number;
  }): Promise<IntakeTodoAnalysisResult>;
}

export interface LocalPmCliExecRequest {
  command: string;
  args: string[];
  cwd: string;
  input?: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

export interface LocalPmCliExecResult {
  stdout: string;
  stderr?: string;
  code?: number;
}

export type LocalPmCliExecFn = (request: LocalPmCliExecRequest) => Promise<LocalPmCliExecResult>;

export interface LocalPmCliIntakeOptions {
  execFn?: LocalPmCliExecFn;
  whichFn?: (command: string) => Promise<string | null> | string | null;
  timeoutMs?: number;
  cwd?: string;
  getDefaultExecutorId?: () => string | null;
}

export interface AgentHomeIntakeOptions {
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface IntakeAgentDeps {
  db: DatabaseSync;
  board: TaskPlanningStore;
  maxConcurrentIntakeJobs?: number;
  homeClient?: StageHomeClient;
  providers?: Partial<Record<IntakeProviderKind, IntakeProvider>>;
  getDefaultExecutorId?: () => string | null;
  loadContext?: () => Promise<IntakeContextPacket> | IntakeContextPacket;
  onConfirmTask?: (input: {
    proposal: IntakeProposal;
    turnId: string;
    autoStart: boolean;
    executionHost?: AgentExecutionHost;
    strategy?: LoadBalanceStrategy;
  }) => Promise<{ taskId: string; stage: PipelineStage }>;
  onAdmitTodo?: (input: {
    todo: IntakeAnalyzedTodo;
    jobId: string;
    index: number;
  }) => Promise<IntakeJobCreatedTask>;
}

type ConverseInput = {
  history: IntakeTurn[];
  text: string;
  context: IntakeContextPacket;
  projectHint?: string;
};

type ProjectHit = { project: string; repoPath: string | null; protectedRepo: boolean };

type TurnRow = {
  id: string;
  owner_id: string;
  session_key: string;
  text: string;
  reply: string;
  status: string;
  provider_used: string;
  bot_name: string;
  fallback_reason: string | null;
  error: string;
  proposal_json: string | null;
  task_id: string | null;
  stage_after_confirm: string | null;
  created_at: string;
};

const providerKindSchema = z.enum(["agent_home", "local_pm_cli"]);
const complexitySchema = z.enum(TASK_COMPLEXITIES);
const riskSchema = z.enum(TASK_RISK_TIERS);
const formationSchema = z.enum(FORMATION_MODES);
const stageSchema = z.enum(PIPELINE_STAGES);
const sendSchema = z.object({
  sessionKey: z.string().trim().max(120).optional(),
  id: z.uuid(),
  text: z.string().trim().min(1).max(2000),
  preferredProvider: providerKindSchema.optional(),
  projectHint: z.string().trim().max(200).optional(),
});
const proposalOverrideSchema = z.object({
  project: z.string().trim().min(1).max(120).optional(),
  repoPath: z.string().trim().max(500).nullable().optional(),
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().min(1).max(5000).optional(),
  verifyCommand: z.string().max(2000).optional(),
  complexity: complexitySchema.optional(),
  riskTier: riskSchema.optional(),
  formation: formationSchema.optional(),
  targetHost: z.string().trim().max(120).optional(),
  executorId: z.string().trim().max(120).nullable().optional(),
  herdrFlow: z
    .object({
      mode: formationSchema.optional(),
      isolation: z.enum(["auto", "shared", "worktree"]).optional(),
      closeout: z.enum(["auto", "auto_merge", "auto_push", "open_pr", "plan_only"]).optional(),
      host: z.string().trim().max(120).optional(),
      verify: z.string().max(1000).optional(),
      paths: z.string().max(1000).optional(),
      cwd: z.string().max(500).optional(),
      skipAudit: z.boolean().optional(),
      maxFixRounds: z.number().int().min(1).max(20).optional(),
    })
    .nullable()
    .optional(),
  referenceRepos: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  skipAudit: z.boolean().optional(),
  reasoning: z.string().trim().max(2000).optional(),
});
const confirmSchema = z.object({
  sessionKey: z.string().trim().max(120).optional(),
  turnId: z.uuid(),
  overrides: proposalOverrideSchema.optional(),
  autoStart: z.boolean().optional(),
  executionHost: z.enum(EXECUTION_HOSTS).optional(),
  strategy: z.enum(LOAD_STRATEGIES).optional(),
});
const submitModeSchema = z.enum(["agent_home", "local_cli", "direct"]);
const submitSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  projectHint: z.string().trim().max(200).optional(),
  mode: submitModeSchema.optional(),
  executorId: z.string().trim().max(120).nullable().optional(),
  priority: z.number().int().min(1).max(10).optional(),
});
const defaultBotSchema = z.object({
  bot: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  session: z
    .object({
      status: z.string().optional(),
      activeWriterRunId: z.string().nullable().optional(),
    })
    .optional(),
});
const botStatusListSchema = z.object({
  bots: z.array(
    z.object({
      bot: z.object({ id: z.string().min(1), name: z.string().min(1), hidden: z.boolean().optional() }),
      control: z.object({ paused: z.boolean().optional(), disabled: z.boolean().optional() }).optional(),
    }),
  ),
});

const AGENT_HOME_ANALYZE_INSTRUCTIONS = [
  "你是 OPC 统一执行工作台的需求分析与模式解析助手。",
  "只做任务分析、归属项目识别、合理拆解（1-5 条可执行 Todo）和执行模式解析（priority/complexity/riskTier/formation/verifyCommand）。",
  "严禁调用工具、严禁修改代码、严禁直接派工执行。",
  "必须只返回一个 JSON 对象（可放在 ```json 代码块中）：",
  '{"summary":"一句简短分析结论","todos":[{"project":"项目名","title":"清晰的待办标题","description":"具体改动范围与验收标准","priority":7,"complexity":"simple|medium|complex","riskTier":"trivial|low|medium|high","formation":"auto|solo|decompose|race|relay|pair|audit","verifyCommand":"","tags":["intake"]}]}',
  "规则：简单明确的需求输出 1 条 Todo；复杂需求可拆 2-5 条独立交付 Todo；project 优先使用下方已知项目名。",
].join("\n");

const LOCAL_ANALYZE_INSTRUCTIONS = [
  "你是 OPC 统一执行工作台的本地无头需求拆解助手（只读 Plan 模式）。",
  "禁止修改任何文件，禁止跑测试或构建命令；只做快速需求分析与模式解析，直接返回 JSON。",
  "必须只返回一个 JSON 对象：",
  '{"summary":"一句简短分析结论","todos":[{"project":"项目名","title":"清晰的待办标题","description":"具体改动范围与验收标准","priority":7,"complexity":"simple|medium|complex","riskTier":"trivial|low|medium|high","formation":"auto|solo|decompose|race|relay|pair|audit","verifyCommand":"","tags":["intake"]}]}',
  "规则：简单需求输出 1 条 Todo；较大需求最多拆 5 条；project 优先使用已知项目名。",
].join("\n");

const AGENT_HOME_INSTRUCTIONS = [
  "你是 OPC 统一对话入口的 Super Bot。只整理需求，不调用工具、不执行、不派工。",
  "信息不足时只追问一个简短问题，并返回 {\"reply\":\"问题\",\"proposal\":null}。",
  "信息足够时只返回一个 JSON 对象，可以放在 ```json 代码块里：",
  "{\"reply\":\"简短答复\",\"proposal\":{\"project\":\"项目\",\"title\":\"标题\",\"description\":\"范围与验收\",\"verifyCommand\":\"\",\"complexity\":\"simple|medium|complex\",\"riskTier\":\"trivial|low|medium|high\",\"formation\":\"auto|solo|decompose|race|relay|pair|audit\",\"targetHost\":\"\",\"referenceRepos\":[]}}",
  "complexity 只能是 simple、medium、complex。riskTier 只能是 trivial、low、medium、high。formation 只能是 auto、solo、decompose、race、relay、pair、audit。",
  "项目名使用已知项目；只有一个已知项目时可以直接使用。不要编造未提供的仓库路径。",
].join("\n");

const LOCAL_INSTRUCTIONS = [
  "你是本地 PM Agent。可以只读查看当前工作区源码，禁止修改文件、禁止写操作、禁止派工。",
  "需要核对实现时直接阅读相关源文件，再给出答复。",
  "信息不足时只追问一个简短问题，并返回 {\"reply\":\"问题\",\"proposal\":null}。",
  "信息足够时只返回一个 JSON 对象，可以放在 ```json 代码块里：",
  "{\"reply\":\"简短答复\",\"proposal\":{\"project\":\"项目\",\"title\":\"标题\",\"description\":\"范围与验收\",\"verifyCommand\":\"\",\"complexity\":\"simple|medium|complex\",\"riskTier\":\"trivial|low|medium|high\",\"formation\":\"auto|solo|decompose|race|relay|pair|audit\",\"targetHost\":\"\",\"referenceRepos\":[]}}",
  "complexity 只能是 simple、medium、complex。riskTier 只能是 trivial、low、medium、high。formation 只能是 auto、solo、decompose、race、relay、pair、audit。",
].join("\n");

function clip(value: string, max: number): string {
  const text = value.trim();
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, max);
  return text.slice(0, max - 1) + "…";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, "intake_input", message);
  return parsed.data;
}

function requireOwner(owner: string): string {
  const id = owner.trim();
  if (!id) throw new ApiError(401, "intake_owner", "请打开本机用户会话。");
  return id;
}

function sessionKeyOf(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "global";
  if (trimmed.length > 120) throw new ApiError(400, "intake_input", "会话标识过长。");
  return trimmed;
}

function changed(result: { changes?: number | bigint } | undefined): number {
  const count = Number(result?.changes ?? 0);
  return Number.isFinite(count) ? count : 0;
}

function basenameOf(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) ?? "";
}

function emptyPacket(): IntakeContextPacket {
  return {
    projects: [],
    activeTasks: [],
    pendingEvolutionCount: 0,
    availableAgents: [],
    fleetNodes: [],
  };
}

export function sanitizeIntakeContext(raw: Partial<IntakeContextPacket> | null | undefined): IntakeContextPacket {
  const projects = Array.isArray(raw?.projects) ? raw.projects : [];
  const tasks = Array.isArray(raw?.activeTasks) ? raw.activeTasks : [];
  const agents = Array.isArray(raw?.availableAgents) ? raw.availableAgents : [];
  const fleet = Array.isArray(raw?.fleetNodes) ? raw.fleetNodes : [];
  const packet: IntakeContextPacket = {
    projects: projects
      .map((project) => {
        const name = String(project?.name ?? "").trim();
        const repo = project?.repoPath == null ? null : String(project.repoPath).trim() || null;
        const item: IntakeContextPacket["projects"][number] = { name, repoPath: repo };
        if (project?.protectedRepo) item.protectedRepo = true;
        if (typeof project?.summary === "string" && project.summary.trim()) item.summary = clip(project.summary, 160);
        return item;
      })
      .filter((project) => project.name)
      .slice(0, 40),
    activeTasks: tasks
      .map((task) => ({
        id: String(task?.id ?? "").trim(),
        project: String(task?.project ?? "").trim(),
        title: String(task?.title ?? "").trim(),
        stage: String(task?.stage ?? "").trim() || "todo",
      }))
      .filter((task) => task.id && task.title)
      .slice(0, 30),
    pendingEvolutionCount: Number.isFinite(raw?.pendingEvolutionCount)
      ? Math.max(0, Math.floor(Number(raw?.pendingEvolutionCount)))
      : 0,
    availableAgents: agents.map((agent) => String(agent).trim()).filter(Boolean).slice(0, 40),
    fleetNodes: fleet.map((node) => String(node).trim()).filter(Boolean).slice(0, 40),
  };
  if (typeof raw?.gtmSummaryNote === "string" && raw.gtmSummaryNote.trim()) {
    packet.gtmSummaryNote = clip(raw.gtmSummaryNote, 240);
  }
  return packet;
}

function nameAppears(text: string, name: string): boolean {
  if (name.length < 2) return false;
  if (/^[\x00-\x7F]+$/.test(name)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`, "i").test(text);
  }
  return text.includes(name);
}

function knownProject(name: string, context: IntakeContextPacket) {
  const trimmed = name.trim();
  return context.projects.find(
    (project) => project.name === trimmed || (project.repoPath ? basenameOf(project.repoPath) === trimmed : false),
  );
}

function matchNamesInText(text: string, context: IntakeContextPacket) {
  const hits = context.projects.filter(
    (project) => nameAppears(text, project.name) || (project.repoPath ? nameAppears(text, basenameOf(project.repoPath)) : false),
  );
  if (!hits.length) return { ambiguous: false as const, hit: undefined };
  const longest = Math.max(...hits.map((hit) => Math.max(hit.name.length, hit.repoPath ? basenameOf(hit.repoPath).length : 0)));
  const top = hits.filter((hit) => Math.max(hit.name.length, hit.repoPath ? basenameOf(hit.repoPath).length : 0) === longest);
  const unique = [...new Map(top.map((hit) => [hit.name, hit])).values()];
  if (unique.length > 1) return { ambiguous: true as const, hit: undefined };
  return { ambiguous: false as const, hit: unique[0] };
}

function resolveUnambiguousProject(text: string, context: IntakeContextPacket, projectHint?: string): ProjectHit | { ambiguous: true } {
  const hint = projectHint?.trim();
  if (hint) {
    const hinted = knownProject(hint, context);
    if (hinted) return { project: hinted.name, repoPath: hinted.repoPath, protectedRepo: Boolean(hinted.protectedRepo) };
  }
  const matched = matchNamesInText(text, context);
  if (matched.ambiguous) return { ambiguous: true };
  if (matched.hit) return { project: matched.hit.name, repoPath: matched.hit.repoPath, protectedRepo: Boolean(matched.hit.protectedRepo) };
  if (context.projects.length === 1) {
    const only = context.projects[0];
    return { project: only.name, repoPath: only.repoPath, protectedRepo: Boolean(only.protectedRepo) };
  }
  if (context.projects.length === 0) return { project: hint || "default", repoPath: null, protectedRepo: false };
  return { ambiguous: true };
}

function isVague(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 8) return true;
  if (/^(你好|在吗|hi|hello|help|帮助)[!！.。\s]*$/i.test(trimmed)) return true;
  if (trimmed.length < 40 && /[?？]$/.test(trimmed) && !ACTION_VERB.test(trimmed)) return true;
  return false;
}

function isSpecific(text: string): boolean {
  const trimmed = text.trim();
  if (ACTION_VERB.test(trimmed)) return true;
  return trimmed.length >= 20 && !(trimmed.length < 40 && /[?？]$/.test(trimmed));
}

function inferComplexity(text: string): TaskComplexity {
  if (/重构|架构|多模块|跨仓|迁移/.test(text) || text.length > 280) return "complex";
  if (/文案|拼写|typo|注释|rename|简单/i.test(text) && text.length < 160) return "simple";
  return "medium";
}

function normalizeComplexity(raw: unknown, fallback: TaskComplexity): TaskComplexity {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "simple" || value === "简单") return "simple";
  if (value === "medium" || value === "中" || value === "中等") return "medium";
  if (value === "complex" || value === "复杂") return "complex";
  return (TASK_COMPLEXITIES as readonly string[]).includes(value) ? (value as TaskComplexity) : fallback;
}

function riskFromComplexity(complexity: TaskComplexity, text: string): TaskRiskTier {
  if (/typo|拼写|注释/i.test(text) && complexity === "simple") return "trivial";
  if (complexity === "simple") return "low";
  if (complexity === "complex") return "high";
  return "medium";
}

function inferRisk(text: string, complexity: TaskComplexity): TaskRiskTier {
  if (/删库|权限|支付|密钥|auth|生产|force push|高风险/i.test(text)) return "high";
  return riskFromComplexity(complexity, text);
}

function normalizeRisk(raw: unknown, fallback: TaskRiskTier): TaskRiskTier {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "trivial" || value === "极简") return "trivial";
  if (value === "low" || value === "低" || value === "低风险") return "low";
  if (value === "medium" || value === "中" || value === "中等" || value === "中风险") return "medium";
  if (value === "high" || value === "高" || value === "高风险") return "high";
  return (TASK_RISK_TIERS as readonly string[]).includes(value) ? (value as TaskRiskTier) : fallback;
}

function inferFormation(text: string): FormationMode {
  if (/赛马|\brace\b/i.test(text)) return "race";
  if (/拆解|分片|decompose/i.test(text)) return "decompose";
  if (/接力|\brelay\b/i.test(text)) return "relay";
  if (/结对|\bpair\b/i.test(text)) return "pair";
  if (/审计|\baudit\b/i.test(text)) return "audit";
  if (/单兵|\bsolo\b/i.test(text)) return "solo";
  return "auto";
}

function normalizeFormation(raw: unknown): FormationMode {
  const value = String(raw ?? "").trim().toLowerCase();
  if ((FORMATION_MODES as readonly string[]).includes(value)) return value as FormationMode;
  if (/赛马/.test(value)) return "race";
  if (/拆解|分片/.test(value)) return "decompose";
  if (/接力/.test(value)) return "relay";
  if (/结对/.test(value)) return "pair";
  if (/审计/.test(value)) return "audit";
  if (/单兵/.test(value)) return "solo";
  if (/自动/.test(value)) return "auto";
  return "auto";
}

function extractVerify(text: string): string | undefined {
  const found = VERIFY_COMMAND.exec(text);
  const command = found?.[0]?.trim();
  return command ? command.slice(0, 2000) : undefined;
}

function extractRepos(text: string): string[] {
  return [...new Set(text.match(GITHUB_REPO) ?? [])].slice(0, 20);
}

function matchFleet(text: string, context: IntakeContextPacket): string | undefined {
  const hits = context.fleetNodes.filter((node) => nameAppears(text, node));
  return hits.length === 1 ? hits[0] : undefined;
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? "";
  return line.replace(/[。！？!?.,;:，；：\s]+$/g, "").slice(0, 80);
}

function clarifyingQuestion(text: string, context: IntakeContextPacket): string {
  const trimmed = text.trim();
  if (/^(你好|在吗|hi|hello)/i.test(trimmed)) return "你好。直接说想改什么、在哪个项目、怎么验收。";
  const names = context.projects.slice(0, 6).map((project) => project.name);
  const matched = matchNamesInText(trimmed, context);
  if (names.length > 1 && !matched.hit && !matched.ambiguous) {
    return `请补充目标和验收方式，并指定项目：${names.join("、")}${context.projects.length > 6 ? " 等" : ""}。`;
  }
  if (matched.ambiguous || (names.length > 1 && !matched.hit)) {
    return `这件事可以做。请指定项目：${names.join("、")}${context.projects.length > 6 ? " 等" : ""}。`;
  }
  return "请用一两句说明要改什么、验收命令，以及所属项目。";
}

function normalizeStoredProposal(raw: unknown): IntakeProposal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const project = typeof record.project === "string" ? record.project.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  if (!project || !title || !description) return null;
  const proposal: IntakeProposal = {
    project: project.slice(0, 120),
    title: title.slice(0, 300),
    description: description.slice(0, 5000),
    complexity: normalizeComplexity(record.complexity, "medium"),
    riskTier: normalizeRisk(record.riskTier, "medium"),
    formation: normalizeFormation(record.formation),
  };
  if (typeof record.repoPath === "string") proposal.repoPath = record.repoPath.slice(0, 500);
  else if (record.repoPath === null) proposal.repoPath = null;
  if (typeof record.verifyCommand === "string" && record.verifyCommand.trim()) proposal.verifyCommand = record.verifyCommand.slice(0, 2000);
  if (typeof record.targetHost === "string" && record.targetHost.trim()) proposal.targetHost = record.targetHost.trim().slice(0, 120);
  if (Array.isArray(record.referenceRepos)) {
    const repos = record.referenceRepos.map((item) => String(item).trim()).filter(Boolean).slice(0, 20);
    if (repos.length) proposal.referenceRepos = repos;
  }
  if (typeof record.skipAudit === "boolean") proposal.skipAudit = record.skipAudit;
  if (typeof record.reasoning === "string" && record.reasoning.trim()) proposal.reasoning = clip(record.reasoning, 2000);
  return proposal;
}

function normalizeModelProposal(
  raw: unknown,
  userText: string,
  context: IntakeContextPacket,
  projectHint: string | undefined,
): IntakeProposal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const explicitProject = typeof record.project === "string" ? record.project.trim() : "";
  let project = explicitProject;
  let repoPath = typeof record.repoPath === "string" ? record.repoPath.trim() : null;
  if (!project) {
    const resolved = resolveUnambiguousProject(userText, context, projectHint);
    if (!("project" in resolved)) return null;
    project = resolved.project;
    repoPath = repoPath || resolved.repoPath;
  } else if (!repoPath) {
    repoPath = knownProject(project, context)?.repoPath ?? null;
  }
  const titleSource = typeof record.title === "string" && record.title.trim() ? record.title : firstLine(userText);
  const title = (titleSource.trim() || "新任务").slice(0, 300);
  const descriptionSource = typeof record.description === "string" && record.description.trim() ? record.description : userText;
  const description = descriptionSource.trim().slice(0, 5000);
  if (!project || !title || !description) return null;
  const complexity = normalizeComplexity(record.complexity, inferComplexity(userText));
  const proposal: IntakeProposal = {
    project: project.slice(0, 120),
    title,
    description,
    complexity,
    riskTier: normalizeRisk(record.riskTier, inferRisk(userText, complexity)),
    formation: normalizeFormation(record.formation ?? inferFormation(userText)),
  };
  if (repoPath) proposal.repoPath = repoPath.slice(0, 500);
  const verify = typeof record.verifyCommand === "string" && record.verifyCommand.trim()
    ? record.verifyCommand.trim().slice(0, 2000)
    : extractVerify(userText);
  if (verify) proposal.verifyCommand = verify;
  const target = typeof record.targetHost === "string" && record.targetHost.trim()
    ? record.targetHost.trim().slice(0, 120)
    : matchFleet(userText, context);
  if (target) proposal.targetHost = target;
  const repos = Array.isArray(record.referenceRepos)
    ? record.referenceRepos.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
    : extractRepos(`${userText}\n${description}`);
  if (repos.length) proposal.referenceRepos = repos;
  if (typeof record.skipAudit === "boolean") proposal.skipAudit = record.skipAudit;
  else if (/跳过审计/.test(userText)) proposal.skipAudit = true;
  if (typeof record.reasoning === "string" && record.reasoning.trim()) proposal.reasoning = clip(record.reasoning, 2000);
  return proposal;
}

function labeledField(text: string, labels: string[]): string {
  const pattern = new RegExp(`(?:^|\\n)\\s*(?:${labels.join("|")})\\s*[:：]\\s*(.+)$`, "im");
  return pattern.exec(text)?.[1]?.trim() ?? "";
}

function hasExplicitMarkers(text: string): boolean {
  const hasProject = /(^|\n)\s*(project|项目)\s*[:：]/i.test(text);
  const hasTitle = /(^|\n)\s*(title|标题)\s*[:：]/i.test(text);
  const hasDescription = /(^|\n)\s*(description|描述)\s*[:：]/i.test(text);
  const hasVerify = /(^|\n)\s*(verifyCommand|验收命令|验证命令)\s*[:：]/i.test(text) || VERIFY_COMMAND.test(text);
  return (hasProject && hasTitle && hasDescription) || hasVerify;
}

function proposalFromMarkedText(
  text: string,
  userText: string,
  context: IntakeContextPacket,
  projectHint: string | undefined,
): IntakeProposal | null {
  const verifyField = labeledField(text, ["verifyCommand", "验收命令", "验证命令"]);
  return normalizeModelProposal(
    {
      project: labeledField(text, ["project", "项目"]),
      title: labeledField(text, ["title", "标题"]),
      description: labeledField(text, ["description", "描述"]),
      verifyCommand: verifyField || extractVerify(text),
      complexity: labeledField(text, ["complexity", "复杂度"]),
      riskTier: labeledField(text, ["riskTier", "风险"]),
      formation: labeledField(text, ["formation", "队形"]),
      targetHost: labeledField(text, ["targetHost", "目标主机"]),
    },
    userText,
    context,
    projectHint,
  );
}

function extractJsonCandidate(raw: string): unknown {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced?.[1] ?? raw).trim();
  try {
    return JSON.parse(body);
  } catch {
    /* The body may be prose with a JSON object inside. */
  }
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function ensureQuestion(reply: string, userText: string, context: IntakeContextPacket): string {
  const question = clarifyingQuestion(userText, context);
  if (!reply.trim()) return question;
  if (/[?？]/.test(reply)) return reply;
  return `${reply}\n${question}`;
}

export function interpretIntakeModelText(
  raw: string,
  userText: string,
  context: IntakeContextPacket,
  projectHint: string | undefined,
  botName: string,
): IntakeProviderReply {
  const trimmed = raw.trim();
  const parsed = trimmed ? extractJsonCandidate(trimmed) : undefined;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const replyText = typeof record.reply === "string" ? record.reply.trim() : "";
    const hasProposalKey = Object.prototype.hasOwnProperty.call(record, "proposal");
    const looksLikeProposal = typeof record.title === "string" || typeof record.description === "string" || typeof record.project === "string";
    if (hasProposalKey && (record.proposal === null || record.proposal === undefined)) {
      return {
        reply: clip(replyText || clarifyingQuestion(userText, context), REPLY_LIMIT),
        proposal: null,
        botName,
      };
    }
    if (hasProposalKey && record.proposal && typeof record.proposal === "object") {
      const proposal = normalizeModelProposal(record.proposal, userText, context, projectHint);
      const reply = proposal
        ? replyText || `已整理草案「${proposal.title}」，确认前可以改。`
        : ensureQuestion(replyText, userText, context);
      return { reply: clip(reply, REPLY_LIMIT), proposal, botName };
    }
    if (typeof record.reply === "string" && !looksLikeProposal) {
      return { reply: clip(replyText || clarifyingQuestion(userText, context), REPLY_LIMIT), proposal: null, botName };
    }
    if (looksLikeProposal) {
      const proposal = normalizeModelProposal(record, userText, context, projectHint);
      const reply = proposal
        ? replyText || `已整理草案「${proposal.title}」，确认前可以改。`
        : ensureQuestion(replyText, userText, context);
      return { reply: clip(reply, REPLY_LIMIT), proposal, botName };
    }
  }
  if (trimmed && hasExplicitMarkers(trimmed)) {
    const proposal = proposalFromMarkedText(trimmed, userText, context, projectHint);
    const reply = proposal ? trimmed : ensureQuestion(trimmed, userText, context);
    return { reply: clip(reply, REPLY_LIMIT), proposal, botName };
  }
  if (trimmed) return { reply: clip(trimmed, REPLY_LIMIT), proposal: null, botName };
  return heuristicIntakeReply(userText, context, projectHint);
}

function heuristicIntakeReply(userText: string, context: IntakeContextPacket, projectHint?: string): IntakeProviderReply {
  const text = userText.trim();
  if (isVague(text) || !isSpecific(text)) {
    return { reply: clarifyingQuestion(text, context), proposal: null, botName: "本地 PM" };
  }
  const resolved = resolveUnambiguousProject(text, context, projectHint);
  if (!("project" in resolved)) {
    return { reply: clarifyingQuestion(text, context), proposal: null, botName: "本地 PM" };
  }
  const complexity = inferComplexity(text);
  const proposal: IntakeProposal = {
    project: resolved.project,
    title: firstLine(text) || "新任务",
    description: text.slice(0, 5000),
    complexity,
    riskTier: inferRisk(text, complexity),
    formation: inferFormation(text),
    reasoning: "本地启发式整理，确认前可在卡片上修改。",
  };
  if (resolved.repoPath) proposal.repoPath = resolved.repoPath;
  const verify = extractVerify(text);
  if (verify) proposal.verifyCommand = verify;
  const host = matchFleet(text, context);
  if (host) proposal.targetHost = host;
  const repos = extractRepos(text);
  if (repos.length) proposal.referenceRepos = repos;
  if (/跳过审计/.test(text)) proposal.skipAudit = true;
  return {
    reply: `已按你的描述整理草案「${proposal.title}」。确认前可以改项目、复杂度、风险和队形。`,
    proposal,
    botName: "本地 PM",
  };
}

function resolveBestProject(text: string, context: IntakeContextPacket, projectHint?: string): ProjectHit {
  const hint = projectHint?.trim();
  if (hint) {
    const hinted = knownProject(hint, context);
    if (hinted) return { project: hinted.name, repoPath: hinted.repoPath, protectedRepo: Boolean(hinted.protectedRepo) };
    return { project: hint.slice(0, 120), repoPath: null, protectedRepo: false };
  }
  const hits = context.projects.filter((project) => {
    if (nameAppears(text, project.name)) return true;
    const slashLeaf = project.name.split("/").filter(Boolean).at(-1);
    if (slashLeaf && slashLeaf !== project.name && nameAppears(text, slashLeaf)) return true;
    if (project.repoPath && nameAppears(text, basenameOf(project.repoPath))) return true;
    return false;
  });
  if (hits.length > 0) {
    // Prefer canonical shorter project names (e.g., "opc-os" over "agent-chatroom (OPC OS)") when sharing a repoPath
    const sorted = [...hits].sort((a, b) => {
      const aRepo = a.repoPath ? 1 : 0;
      const bRepo = b.repoPath ? 1 : 0;
      if (aRepo !== bRepo) return bRepo - aRepo;
      const aParen = a.name.includes("(") ? 1 : 0;
      const bParen = b.name.includes("(") ? 1 : 0;
      if (aParen !== bParen) return aParen - bParen;
      return a.name.length - b.name.length;
    });
    const best = sorted[0];
    return { project: best.name, repoPath: best.repoPath, protectedRepo: Boolean(best.protectedRepo) };
  }
  if (context.projects.length === 1) {
    const only = context.projects[0];
    return { project: only.name, repoPath: only.repoPath, protectedRepo: Boolean(only.protectedRepo) };
  }
  return { project: "default", repoPath: null, protectedRepo: false };
}

function inferPriority(text: string, complexity: TaskComplexity, explicit?: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1 && explicit <= 10) {
    return explicit;
  }
  if (/\bP0\b|紧急|阻塞|线上故障|崩溃|严重/i.test(text)) return 10;
  if (/\bP1\b|尽快|高优|重要/i.test(text)) return 9;
  if (complexity === "complex") return 8;
  if (complexity === "simple") return 5;
  return 7;
}

function normalizeAnalyzedTodoItem(
  raw: unknown,
  userText: string,
  context: IntakeContextPacket,
  projectHint?: string,
  priorityOverride?: number,
): IntakeAnalyzedTodo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const explicitProject = typeof record.project === "string" ? record.project.trim() : "";
  const resolved = explicitProject
    ? (() => {
        const matched = knownProject(explicitProject, context);
        return matched
          ? { project: matched.name, repoPath: matched.repoPath, protectedRepo: Boolean(matched.protectedRepo) }
          : { project: explicitProject.slice(0, 120), repoPath: null, protectedRepo: false };
      })()
    : resolveBestProject(userText, context, projectHint);
  const titleRaw = typeof record.title === "string" && record.title.trim() ? record.title.trim() : firstLine(userText) || "新任务";
  const descRaw = typeof record.description === "string" && record.description.trim() ? record.description.trim() : userText.trim();
  const complexity = normalizeComplexity(record.complexity, inferComplexity(`${titleRaw}\n${descRaw}`));
  const riskTier = normalizeRisk(record.riskTier, inferRisk(`${titleRaw}\n${descRaw}`, complexity));
  const formation = normalizeFormation(record.formation ?? inferFormation(`${titleRaw}\n${descRaw}`));
  const rawPrio = typeof record.priority === "number" ? Math.round(record.priority) : Number(record.priority);
  const parsedPrio = Number.isInteger(rawPrio) && rawPrio >= 1 && rawPrio <= 10 ? rawPrio : undefined;
  const priority = priorityOverride ?? parsedPrio ?? inferPriority(userText, complexity);
  const verifyCommand =
    typeof record.verifyCommand === "string" && record.verifyCommand.trim()
      ? record.verifyCommand.trim().slice(0, 2000)
      : extractVerify(`${userText}\n${descRaw}`);
  const targetHost =
    typeof record.targetHost === "string" && record.targetHost.trim()
      ? record.targetHost.trim().slice(0, 120)
      : matchFleet(userText, context);
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 10)
    : undefined;
  return {
    project: resolved.project || "default",
    title: titleRaw.slice(0, 300),
    description: descRaw.slice(0, 5000),
    priority,
    complexity,
    riskTier,
    formation,
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(targetHost ? { targetHost } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
  };
}

export function heuristicAnalyzedTodos(
  userText: string,
  context: IntakeContextPacket,
  projectHint?: string,
  priorityOverride?: number,
  botName = "本地解析",
): IntakeTodoAnalysisResult {
  const resolved = resolveBestProject(userText, context, projectHint);
  const complexity = inferComplexity(userText);
  const todo: IntakeAnalyzedTodo = {
    project: resolved.project || "default",
    title: firstLine(userText) || "新任务",
    description: userText.trim().slice(0, 5000),
    priority: inferPriority(userText, complexity, priorityOverride),
    complexity,
    riskTier: inferRisk(userText, complexity),
    formation: inferFormation(userText),
    ...(extractVerify(userText) ? { verifyCommand: extractVerify(userText) } : {}),
    ...(matchFleet(userText, context) ? { targetHost: matchFleet(userText, context) } : {}),
    tags: ["intake"],
  };
  return {
    summary: `已自动解析归属「${todo.project}」并加入 Todo 列表`,
    todos: [todo],
    botName,
  };
}

export function interpretAnalyzedTodos(
  raw: string,
  userText: string,
  context: IntakeContextPacket,
  projectHint: string | undefined,
  botName: string,
  priorityOverride?: number,
): IntakeTodoAnalysisResult {
  const trimmed = raw.trim();
  const parsed = trimmed ? extractJsonCandidate(trimmed) : undefined;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const summary =
      (typeof record.summary === "string" && record.summary.trim()) ||
      (typeof record.reply === "string" && record.reply.trim()) ||
      "";
    const rawList = Array.isArray(record.todos)
      ? record.todos
      : record.proposal && typeof record.proposal === "object"
        ? [record.proposal]
        : typeof record.title === "string" || typeof record.description === "string"
          ? [record]
          : [];
    const todos = rawList
      .slice(0, 8)
      .map((item) => normalizeAnalyzedTodoItem(item, userText, context, projectHint, priorityOverride))
      .filter((item): item is IntakeAnalyzedTodo => item !== null);
    if (todos.length > 0) {
      return {
        summary: clip(summary || `已解析 ${todos.length} 条可执行待办并写入 Todo 列表`, 400),
        todos,
        botName,
      };
    }
  }
  const single = interpretIntakeModelText(trimmed, userText, context, projectHint, botName);
  if (single.proposal) {
    const todo = normalizeAnalyzedTodoItem(single.proposal, userText, context, projectHint, priorityOverride);
    if (todo) {
      return {
        summary: clip(single.reply || `已解析「${todo.title}」并写入 Todo 列表`, 400),
        todos: [todo],
        botName,
      };
    }
  }
  return heuristicAnalyzedTodos(userText, context, projectHint, priorityOverride, botName);
}

function takeLines(prefix: string, lines: string[], budget: number, overflowNote: (hidden: number) => string): string {
  if (!lines.length || budget < 12) return "";
  const kept: string[] = [];
  for (const line of lines) {
    const hidden = lines.length - (kept.length + 1);
    const note = hidden > 0 ? `\n${overflowNote(hidden)}` : "";
    const addition = `${kept.length ? "\n" : ""}${line}`;
    const size = prefix.length + kept.join("\n").length + (kept.length ? 1 : 0) + addition.length + note.length;
    if (size > budget) break;
    kept.push(line);
  }
  const hidden = lines.length - kept.length;
  if (!kept.length) {
    const note = `\n${overflowNote(lines.length)}`;
    return note.length <= budget ? note : "";
  }
  const note = hidden > 0 ? `\n${overflowNote(hidden)}` : "";
  return prefix + kept.join("\n") + note;
}

function composePrompt(instructions: string, input: ConverseInput, limit: number, extraHeader = ""): string {
  const header = extraHeader ? `${instructions}\n${extraHeader}` : instructions;
  const user = input.text.trim();
  let ending = `\n本轮用户：${user}`;
  if (header.length + ending.length > limit) {
    const room = Math.max(40, limit - header.length - 6);
    ending = `\n本轮用户：${clip(user, room)}`;
  }
  let budget = limit - header.length - ending.length;
  const projectLines = input.context.projects.map((project) => {
    const path = project.repoPath ? ` @ ${project.repoPath}` : "";
    const shield = project.protectedRepo ? " [受保护]" : "";
    const summary = project.summary ? ` ${clip(project.summary, 80)}` : "";
    return `- ${project.name}${path}${shield}${summary}`;
  });
  const projectBlock = takeLines("\n已知项目：\n", projectLines, budget, (hidden) => `其余 ${hidden} 个项目已省略。`);
  budget -= projectBlock.length;
  const meta = [
    `待演化 ${input.context.pendingEvolutionCount}`,
    `GTM ${input.context.gtmSummaryNote || "无"}`,
    `Coding Agents ${input.context.availableAgents.slice(0, 12).join("、") || "无"}`,
    `舰队节点 ${input.context.fleetNodes.slice(0, 12).join("、") || "无"}`,
    input.projectHint?.trim() ? `项目提示 ${input.projectHint.trim()}` : "",
  ].filter(Boolean).join("；");
  let metaBlock = "";
  if (meta && budget > 16) {
    const candidate = `\n现场：${meta}`;
    metaBlock = candidate.length <= budget ? candidate : `\n现场：${clip(meta, Math.max(0, budget - 4))}`;
    budget -= metaBlock.length;
  }
  const taskLines = input.context.activeTasks.slice(0, 12).map(
    (task) => `- ${task.id} ${task.project} [${task.stage}] ${clip(task.title, 80)}`,
  );
  const taskBlock = takeLines("\n进行中任务：\n", taskLines, budget, (hidden) => `其余 ${hidden} 项进行中任务已省略。`);
  budget -= taskBlock.length;
  const historyLines = input.history.slice(-8).map((turn) => {
    const draft = turn.proposal ? ` 草案：${turn.proposal.project}/${turn.proposal.title}` : "";
    return `用户：${clip(turn.text, 180)}\nBot：${clip(turn.reply, 180)}${draft}`;
  });
  const historyBlock = takeLines("\n对话历史：\n", historyLines, budget, (hidden) => `更早 ${hidden} 轮已省略。`);
  const prompt = `${header}${projectBlock}${metaBlock}${taskBlock}${historyBlock}${ending}`;
  return prompt.length > limit ? prompt.slice(0, limit) : prompt;
}

function intakeIdempotencyKey(input: ConverseInput): string {
  const hash = createHash("sha256")
    .update(input.history.map((turn) => turn.id).join("\n") + "\n" + input.text + "\n" + (input.projectHint ?? ""))
    .digest("hex")
    .slice(0, 32);
  return `opc-intake/${hash}`;
}

function reportOf(task: HomeTask): string {
  const delivery = task.delivery;
  if (delivery && (delivery.taskId !== task.id || delivery.attempt !== task.attempt || delivery.executionStatus !== "completed")) {
    throw new Error("Agent Home 回执与本轮不匹配。");
  }
  return (delivery?.report || task.result || "").trim();
}

export class AgentHomeIntakeProvider implements IntakeProvider {
  readonly kind = "agent_home" as const;
  private clientInstance: StageHomeClient | null = null;
  private clientError: unknown;

  constructor(
    private readonly injected?: StageHomeClient,
    private readonly options: AgentHomeIntakeOptions = {},
  ) {}

  private client(): StageHomeClient {
    if (this.injected) return this.injected;
    if (this.clientInstance) return this.clientInstance;
    if (this.clientError) throw this.clientError;
    try {
      this.clientInstance = new StageHomeClient();
      return this.clientInstance;
    } catch (error) {
      this.clientError = error;
      throw error;
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      const bot = await this.client().call("/api/bot-work/default", defaultBotSchema);
      return Boolean(bot.bot.id);
    } catch {
      return false;
    }
  }

  async converse(input: ConverseInput): Promise<IntakeProviderReply> {
    const home = this.client();
    const bot = (await home.call("/api/bot-work/default", defaultBotSchema)).bot;
    const prompt = composePrompt(AGENT_HOME_INSTRUCTIONS, input, AGENT_HOME_PROMPT_LIMIT);
    const timeoutMs = this.options.timeoutMs ?? AGENT_HOME_TIMEOUT_MS;
    const pollMs = Math.max(50, this.options.pollMs ?? 800);
    const now = this.options.now ?? Date.now;
    const wait = this.options.sleep ?? sleep;
    const deadline = now() + timeoutMs;
    let task = await home.send(bot.id, prompt, intakeIdempotencyKey(input));
    for (;;) {
      if (task.status === "completed") {
        const report = reportOf(task);
        if (!report) throw new Error("Agent Home 已结束但没有答复。");
        return interpretIntakeModelText(report, input.text, input.context, input.projectHint, bot.name || "Agent Home");
      }
      if (HOME_FAILURE.has(task.status)) {
        throw new Error(task.failureReason || `Agent Home 未完成（${task.status}）。`);
      }
      if (now() >= deadline) throw new Error("Agent Home 本轮超时。");
      await wait(Math.max(50, Math.min(pollMs, deadline - now())));
      task = await home.read(task.id);
    }
  }
  private async pickAnalysisBot(home: StageHomeClient): Promise<{ id: string; name: string }> {
    const def = await home.call("/api/bot-work/default", defaultBotSchema);
    const busy = def.session?.status === "running" || Boolean(def.session?.activeWriterRunId);
    if (busy) {
      try {
        const list = await home.call("/api/bot-work/status", botStatusListSchema);
        const rdBot = list.bots.find(
          (row) =>
            !row.bot.hidden &&
            !row.control?.paused &&
            !row.control?.disabled &&
            row.bot.id !== def.bot.id &&
            /产研|研发|工程/.test(row.bot.name),
        );
        if (rdBot) return { id: rdBot.bot.id, name: rdBot.bot.name };
      } catch {
        // fall back to default bot
      }
    }
    return { id: def.bot.id, name: def.bot.name };
  }

  async analyzeForTodos(input: {
    text: string;
    context: IntakeContextPacket;
    projectHint?: string;
    timeoutMs?: number;
  }): Promise<IntakeTodoAnalysisResult> {
    const home = this.client();
    const bot = await this.pickAnalysisBot(home);
    const prompt = composePrompt(
      AGENT_HOME_ANALYZE_INSTRUCTIONS,
      { history: [], text: input.text, context: input.context, projectHint: input.projectHint },
      AGENT_HOME_PROMPT_LIMIT,
    );
    const timeoutMs = input.timeoutMs ?? this.options.timeoutMs ?? AGENT_HOME_JOB_TIMEOUT_MS;
    const pollMs = Math.max(50, this.options.pollMs ?? 800);
    const now = this.options.now ?? Date.now;
    const wait = this.options.sleep ?? sleep;
    const deadline = now() + timeoutMs;
    const key = `opc-intake-job/${createHash("sha256").update(`${bot.id}\n${input.text}\n${input.projectHint ?? ""}\n${Math.floor(now() / 60_000)}`).digest("hex").slice(0, 28)}`;
    let task = await home.send(bot.id, prompt, key);
    for (;;) {
      if (task.status === "completed") {
        const report = reportOf(task);
        if (!report) throw new Error("Agent Home 已结束但没有返回分析内容。");
        return interpretAnalyzedTodos(report, input.text, input.context, input.projectHint, bot.name || "Agent Home");
      }
      if (HOME_FAILURE.has(task.status)) {
        throw new Error(task.failureReason || `Agent Home 分析未完成（${task.status}）。`);
      }
      if (now() >= deadline) throw new Error("Agent Home 分析超时。");
      await wait(Math.max(50, Math.min(pollMs, deadline - now())));
      task = await home.read(task.id);
    }
  }
}

function buildSanitizedCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildEnrichedPath(process.env.PATH ?? ""),
    HFLOW_WORKER: "1",
    NO_COLOR: "1",
  };
  for (const key of SCRUB_CLI_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // fall back to direct kill
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
}

function cliKind(command: string): (typeof CLI_ORDER)[number] | "other" {
  const base = basenameOf(command).toLowerCase();
  if (base.includes("claude")) return "claude";
  if (base.includes("codex")) return "codex";
  if (base.includes("agy")) return "agy";
  if (base.includes("grok")) return "grok";
  return "other";
}

function argsFor(kind: string, prompt: string, opts?: { cwd?: string; jsonSchema?: string }): { args: string[]; input?: string } {
  if (kind === "claude") {
    return {
      args: [
        "--print",
        "--output-format",
        "json",
        "--permission-mode",
        "plan",
        "--effort",
        "low",
        "--no-session-persistence",
        ...(opts?.jsonSchema ? ["--json-schema", opts.jsonSchema] : []),
        prompt,
      ],
    };
  }
  if (kind === "codex") {
    return { args: ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "-"], input: prompt };
  }
  if (kind === "agy") {
    return {
      args: [
        "--dangerously-skip-permissions",
        ...(opts?.cwd ? ["--settings", JSON.stringify({ trustedWorkspaces: [opts.cwd] })] : []),
        "--mode",
        "plan",
        "--effort",
        "low",
        "--output-format",
        "json",
        "--disable-slash-commands",
        "--print-timeout",
        "25s",
        ...(opts?.jsonSchema ? ["--json-schema", opts.jsonSchema] : []),
        "--print",
        prompt,
      ],
    };
  }
  return { args: ["--permission-mode", "plan", "-p", prompt] };
}

function extractCliText(command: string, stdout: string): string {
  const raw = stdout.trim();
  if (!raw) return "";
  const kind = cliKind(command);
  if (kind === "claude" || kind === "agy") {
    try {
      const parsed = JSON.parse(raw) as { structured_output?: unknown; result?: unknown; response?: unknown };
      if (parsed.structured_output && typeof parsed.structured_output === "object") {
        return JSON.stringify(parsed.structured_output);
      }
      if (typeof parsed.result === "string" && parsed.result.trim()) return parsed.result.trim();
      if (typeof parsed.response === "string" && parsed.response.trim()) return parsed.response.trim();
    } catch {
      /* CLI may print plain text or NDJSON. */
    }
  }
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1 && lines.every((line) => line.startsWith("{") || line.startsWith("["))) {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const record = JSON.parse(lines[index]) as Record<string, unknown>;
        const message = record.message;
        const content = message && typeof message === "object" ? (message as { content?: unknown }).content : undefined;
        const candidate = content ?? record.text ?? record.result;
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
        if (Array.isArray(candidate)) {
          const joined = candidate
            .map((part) => (typeof part === "string" ? part : part && typeof part === "object" ? String((part as { text?: unknown }).text ?? "") : ""))
            .filter(Boolean)
            .join("\n")
            .trim();
          if (joined) return joined;
        }
      } catch {
        /* Skip a non-JSON event line. */
      }
    }
  }
  return raw;
}

async function defaultWhich(command: string): Promise<string | null> {
  if (command === "agy") {
    const explicit = process.env.OPC_AGY_BIN?.trim();
    if (explicit && existsSync(explicit)) return explicit;
  }
  const enriched = resolveExecutableInPath(command, buildEnrichedPath(process.env.PATH ?? ""));
  if (enriched) return enriched;
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/which", [command], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, 2000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      const path = output.trim().split("\n")[0]?.trim();
      finish(code === 0 && path ? path : null);
    });
  });
}

function defaultExec(request: LocalPmCliExecRequest): Promise<LocalPmCliExecResult> {
  return new Promise((resolve) => {
    const child = spawn(request.command, request.args, {
      cwd: request.cwd,
      env: request.env ?? buildSanitizedCliEnv(),
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(124);
    }, request.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 4 * 1024 * 1024) {
        stdout = stdout.slice(0, 4 * 1024 * 1024);
        killProcessTree(child);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8000);
    });
    child.stdin.on("error", () => undefined);
    child.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? 127 : 1));
    child.once("close", (code) => finish(code ?? 1));
    if (request.input != null) child.stdin.end(request.input);
    else child.stdin.end();
  });
}

function resolveCwd(context: IntakeContextPacket, projectHint: string | undefined, override?: string): string {
  if (override && existsSync(override)) return override;
  const hint = projectHint?.trim();
  if (hint) {
    const hinted = knownProject(hint, context);
    if (hinted?.repoPath && existsSync(hinted.repoPath)) return hinted.repoPath;
    if (existsSync(hint)) return hint;
  }
  if (context.projects.length === 1 && context.projects[0]?.repoPath && existsSync(context.projects[0].repoPath)) {
    return context.projects[0].repoPath;
  }
  return process.cwd();
}

export class LocalPmCliIntakeProvider implements IntakeProvider {
  readonly kind = "local_pm_cli" as const;

  constructor(private readonly options: LocalPmCliIntakeOptions = {}) {}

  private async availableCommands(): Promise<Array<{ name: (typeof CLI_ORDER)[number]; command: string }>> {
    if (this.options.execFn && !this.options.whichFn) {
      return CLI_ORDER.map((name) => ({ name, command: name }));
    }
    const which = this.options.whichFn ?? defaultWhich;
    const found: Array<{ name: (typeof CLI_ORDER)[number]; command: string }> = [];
    for (const name of CLI_ORDER) {
      const hit = await which(name);
      if (!hit) continue;
      found.push({ name, command: this.options.execFn ? name : hit });
    }
    return found;
  }

  async isAvailable(): Promise<boolean> {
    if (this.options.whichFn) {
      for (const name of CLI_ORDER) {
        if (await this.options.whichFn(name)) return true;
      }
      return false;
    }
    if (this.options.execFn) return true;
    return (await this.availableCommands()).length > 0;
  }

  private prioritizeCommand(
    commands: Array<{ name: (typeof CLI_ORDER)[number]; command: string }>,
    preferredExecutorId?: string | null,
  ): Array<{ name: (typeof CLI_ORDER)[number]; command: string }> {
    const raw = preferredExecutorId?.trim() || "";
    const effective = raw && raw !== "auto" ? raw : (this.options.getDefaultExecutorId?.() ?? "").trim();
    const requested = effective.replace(/^agent:/, "").trim().toLowerCase();
    if (!requested || requested === "auto") return commands;
    const picked = commands.find((c) => c.name === requested);
    return picked ? [picked, ...commands.filter((c) => c.name !== picked.name)] : commands;
  }

  async converse(input: ConverseInput): Promise<IntakeProviderReply> {
    const cwd = resolveCwd(input.context, input.projectHint, this.options.cwd);
    const prompt = composePrompt(LOCAL_INSTRUCTIONS, input, LOCAL_PROMPT_LIMIT, `当前工作目录（只读）：${cwd}`);
    try {
      const commands = this.prioritizeCommand(await this.availableCommands());
      const exec = this.options.execFn ?? defaultExec;
      for (const candidate of commands) {
        try {
          const spec = argsFor(candidate.name, prompt, { cwd });
          const result = await exec({
            command: candidate.command,
            args: spec.args,
            cwd,
            input: spec.input,
            timeoutMs: this.options.timeoutMs ?? LOCAL_TIMEOUT_MS,
            env: buildSanitizedCliEnv(),
          });
          const text = extractCliText(candidate.command, result.stdout || "");
          if (!text.trim()) continue;
          return interpretIntakeModelText(text, input.text, input.context, input.projectHint, `本地 PM · ${candidate.name}`);
        } catch {
          /* Try the next installed CLI, then the heuristic. */
        }
      }
    } catch {
      /* A probe failure still leaves the heuristic available. */
    }
    return heuristicIntakeReply(input.text, input.context, input.projectHint);
  }

  async analyzeForTodos(input: {
    text: string;
    context: IntakeContextPacket;
    projectHint?: string;
    executorId?: string | null;
    timeoutMs?: number;
  }): Promise<IntakeTodoAnalysisResult> {
    const resolvedProj = resolveBestProject(input.text, input.context, input.projectHint);
    const cwd = resolveCwd(input.context, input.projectHint || resolvedProj.project, this.options.cwd);
    const prompt = composePrompt(
      LOCAL_ANALYZE_INSTRUCTIONS,
      { history: [], text: input.text, context: input.context, projectHint: input.projectHint || resolvedProj.project },
      LOCAL_PROMPT_LIMIT,
      `当前工作目录（只读）：${cwd}`,
    );
    try {
      const commands = this.prioritizeCommand(await this.availableCommands(), input.executorId);
      const exec = this.options.execFn ?? defaultExec;
      const perCliTimeout = Math.min(input.timeoutMs ?? LOCAL_JOB_TIMEOUT_MS, 28_000);
      for (const candidate of commands) {
        try {
          const spec = argsFor(candidate.name, prompt, { cwd, jsonSchema: TODO_ANALYSIS_JSON_SCHEMA });
          const result = await exec({
            command: candidate.command,
            args: spec.args,
            cwd,
            input: spec.input,
            timeoutMs: this.options.timeoutMs ?? perCliTimeout,
            env: buildSanitizedCliEnv(),
          });
          if (result.code && result.code !== 0 && !result.stdout.trim()) continue;
          const text = extractCliText(candidate.command, result.stdout || "");
          if (!text.trim()) continue;
          return interpretAnalyzedTodos(text, input.text, input.context, input.projectHint, `本地 CLI · ${candidate.name}`);
        } catch {
          /* Try the next installed CLI, then the heuristic. */
        }
      }
    } catch {
      /* Fall back cleanly to heuristic analysis. */
    }
    return heuristicAnalyzedTodos(input.text, input.context, input.projectHint, undefined, "本地解析");
  }
}

function applyOverrides(
  base: IntakeProposal,
  overrides: z.infer<typeof proposalOverrideSchema> | undefined,
  context: IntakeContextPacket,
): IntakeProposal {
  const next: IntakeProposal = {
    ...base,
    referenceRepos: base.referenceRepos ? [...base.referenceRepos] : undefined,
  };
  if (!overrides) return next;
  if (overrides.project) {
    next.project = overrides.project.trim().slice(0, 120);
    if (overrides.repoPath === undefined) {
      const matched = context.projects.find((project) => project.name === next.project);
      if (matched) next.repoPath = matched.repoPath;
    }
  }
  if (overrides.repoPath !== undefined) next.repoPath = overrides.repoPath;
  if (overrides.title) next.title = overrides.title.trim().slice(0, 300);
  if (overrides.description) next.description = overrides.description.trim().slice(0, 5000);
  if (overrides.verifyCommand !== undefined) next.verifyCommand = overrides.verifyCommand.slice(0, 2000);
  if (overrides.complexity) next.complexity = overrides.complexity;
  if (overrides.riskTier) next.riskTier = overrides.riskTier;
  if (overrides.formation) next.formation = overrides.formation;
  if (overrides.targetHost !== undefined) next.targetHost = overrides.targetHost.trim().slice(0, 120);
  if (overrides.executorId !== undefined) next.executorId = overrides.executorId ? overrides.executorId.trim().slice(0, 120) : null;
  if (overrides.herdrFlow !== undefined) next.herdrFlow = overrides.herdrFlow;
  if (overrides.referenceRepos) next.referenceRepos = overrides.referenceRepos.map((repo) => repo.trim()).filter(Boolean).slice(0, 20);
  if (overrides.skipAudit !== undefined) next.skipAudit = overrides.skipAudit;
  if (overrides.reasoning !== undefined) next.reasoning = overrides.reasoning.trim().slice(0, 2000);
  return next;
}

function createTaskPayload(
  proposal: IntakeProposal,
  turnId: string,
  autoStart: boolean,
  executionHost: AgentExecutionHost | undefined,
  strategy: LoadBalanceStrategy | undefined,
  context: IntakeContextPacket,
) {
  const matched = context.projects.find((project) => project.name === proposal.project);
  return {
    project: proposal.project.slice(0, 120) || "default",
    title: proposal.title.slice(0, 300),
    description: proposal.description.slice(0, 10_000),
    verifyCommand: (proposal.verifyCommand ?? "").slice(0, 2000),
    sourceRef: `intake:${turnId}`.slice(0, 300),
    metadata: {
      pipeline: {
        originSource: "intake_chat",
        complexity: proposal.complexity,
        riskTier: proposal.riskTier,
        formation: proposal.formation,
        targetHost: proposal.targetHost?.trim() || "auto",
        autoAdvanceEligible: Boolean(autoStart),
        protectedRepo: Boolean(matched?.protectedRepo ?? knownProject(proposal.project, context)?.protectedRepo),
      },
      intake: {
        turnId,
        skipAudit: Boolean(proposal.skipAudit),
        repoPath: proposal.repoPath ?? matched?.repoPath ?? null,
        referenceRepos: proposal.referenceRepos ?? [],
        reasoning: proposal.reasoning ?? "",
        executionHost: executionHost ?? null,
        strategy: strategy ?? null,
      },
    },
  };
}

const TURN_COLUMNS = `id, owner_id, session_key, text, reply, status, provider_used, bot_name, fallback_reason, error, proposal_json, task_id, stage_after_confirm, created_at`;

function rowToTurn(row: TurnRow): IntakeTurn {
  let proposal: IntakeProposal | null = null;
  if (row.proposal_json) {
    try {
      proposal = normalizeStoredProposal(JSON.parse(row.proposal_json));
    } catch {
      proposal = null;
    }
  }
  const stage = stageSchema.safeParse(row.stage_after_confirm);
  const providerUsed: IntakeProviderKind = row.provider_used === "local_pm_cli" ? "local_pm_cli" : "agent_home";
  const status: IntakeTurn["status"] = row.status === "failed" || row.status === "pending" ? row.status : "answered";
  return {
    id: row.id,
    text: row.text,
    reply: row.reply,
    status,
    providerUsed,
    botName: row.bot_name,
    fallbackReason: row.fallback_reason,
    error: row.error ?? "",
    proposal,
    taskId: row.task_id,
    stageAfterConfirm: stage.success ? stage.data : null,
    createdAt: row.created_at,
  };
}

type IntakeJobRow = {
  id: string;
  owner_id: string;
  mode: string;
  status: string;
  text: string;
  project_hint: string;
  executor_id: string;
  provider_used: string;
  bot_name: string;
  fallback_reason: string | null;
  summary: string;
  error: string;
  created_tasks_json: string;
  dismissed: number | bigint;
  created_at: string;
  updated_at: string;
};

function parseJobTasks(raw: string): IntakeJobCreatedTask[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is IntakeJobCreatedTask =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as IntakeJobCreatedTask).taskId === "string" &&
        typeof (item as IntakeJobCreatedTask).title === "string",
    );
  } catch {
    return [];
  }
}

function rowToJob(row: IntakeJobRow): IntakeJobView {
  const mode: IntakeSubmitMode =
    row.mode === "direct" ? "direct" : row.mode === "local_cli" ? "local_cli" : "agent_home";
  const status: IntakeJobView["status"] =
    row.status === "analyzing" || row.status === "failed" ? row.status : "done";
  const providerUsed: IntakeJobView["providerUsed"] =
    row.provider_used === "direct"
      ? "direct"
      : row.provider_used === "local_pm_cli"
        ? "local_pm_cli"
        : "agent_home";
  return {
    id: row.id,
    mode,
    status,
    text: row.text,
    projectHint: row.project_hint.trim() || null,
    executorId: row.executor_id.trim() || null,
    providerUsed,
    botName: row.bot_name,
    fallbackReason: row.fallback_reason,
    summary: row.summary,
    error: row.error,
    createdTasks: parseJobTasks(row.created_tasks_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class IntakeAgentService {
  private readonly homeProvider: IntakeProvider;
  private readonly localProvider: IntakeProvider;
  private readonly inflightJobs = new Map<string, Promise<void>>();
  private readonly analyzeQueue: Array<() => void> = [];
  private readonly maxConcurrentIntakeJobs: number;
  private activeAnalyzeJobs = 0;

  constructor(private readonly deps: IntakeAgentDeps) {
    const limit = deps.maxConcurrentIntakeJobs ?? MAX_CONCURRENT_INTAKE_JOBS;
    this.maxConcurrentIntakeJobs = Number.isInteger(limit) && limit > 0 ? limit : MAX_CONCURRENT_INTAKE_JOBS;
    this.ensureSchema();
    this.homeProvider = deps.providers?.agent_home ?? new AgentHomeIntakeProvider(deps.homeClient);
    this.localProvider =
      deps.providers?.local_pm_cli ?? new LocalPmCliIntakeProvider({ getDefaultExecutorId: deps.getDefaultExecutorId });
  }

  private ensureSchema() {
    this.deps.db.exec(`CREATE TABLE IF NOT EXISTS opc_intake_turns(
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      text TEXT NOT NULL,
      reply TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      provider_used TEXT NOT NULL,
      bot_name TEXT NOT NULL DEFAULT '',
      fallback_reason TEXT,
      error TEXT NOT NULL DEFAULT '',
      proposal_json TEXT,
      task_id TEXT,
      stage_after_confirm TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS opc_intake_turns_by_session ON opc_intake_turns(owner_id, session_key, created_at);
    CREATE TABLE IF NOT EXISTS opc_intake_sessions(
      owner_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      preferred_provider TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(owner_id, session_key)
    );
    CREATE TABLE IF NOT EXISTS opc_intake_jobs(
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      text TEXT NOT NULL,
      project_hint TEXT NOT NULL DEFAULT '',
      executor_id TEXT NOT NULL DEFAULT '',
      provider_used TEXT NOT NULL DEFAULT '',
      bot_name TEXT NOT NULL DEFAULT '',
      fallback_reason TEXT,
      summary TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_tasks_json TEXT NOT NULL DEFAULT '[]',
      dismissed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS opc_intake_jobs_by_owner ON opc_intake_jobs(owner_id, created_at);`);
  }

  private findTurn(id: string): TurnRow | undefined {
    return this.deps.db.prepare(`SELECT ${TURN_COLUMNS} FROM opc_intake_turns WHERE id=?`).get(id) as TurnRow | undefined;
  }

  private readTurns(owner: string, sessionKey: string): IntakeTurn[] {
    const rows = this.deps.db.prepare(
      `SELECT ${TURN_COLUMNS} FROM opc_intake_turns WHERE owner_id=? AND session_key=? ORDER BY created_at ASC, id ASC`,
    ).all(owner, sessionKey) as TurnRow[];
    return rows.map(rowToTurn);
  }

  private readPreferred(owner: string, sessionKey: string): IntakeProviderKind {
    const row = this.deps.db.prepare(
      "SELECT preferred_provider FROM opc_intake_sessions WHERE owner_id=? AND session_key=?",
    ).get(owner, sessionKey) as { preferred_provider?: string } | undefined;
    return row?.preferred_provider === "local_pm_cli" ? "local_pm_cli" : "agent_home";
  }

  private upsertPreferred(owner: string, sessionKey: string, provider: IntakeProviderKind) {
    this.deps.db.prepare(
      `INSERT INTO opc_intake_sessions(owner_id, session_key, preferred_provider, updated_at)
       VALUES(?,?,?,?)
       ON CONFLICT(owner_id, session_key) DO UPDATE SET
         preferred_provider=excluded.preferred_provider,
         updated_at=excluded.updated_at`,
    ).run(owner, sessionKey, provider, new Date().toISOString());
  }

  private async readContext(): Promise<IntakeContextPacket> {
    try {
      if (this.deps.loadContext) return sanitizeIntakeContext(await this.deps.loadContext());
      return sanitizeIntakeContext(this.loadContextFromBoard());
    } catch {
      return emptyPacket();
    }
  }

  private loadContextFromBoard(): IntakeContextPacket {
    const packet = emptyPacket();
    const byName = new Map<string, IntakeContextPacket["projects"][number]>();
    const addProject = (name: string, repoPath: string | null) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const existing = byName.get(trimmed);
      if (existing) {
        if (!existing.repoPath && repoPath) existing.repoPath = repoPath;
        return;
      }
      byName.set(trimmed, { name: trimmed, repoPath });
    };
    try {
      for (const name of this.deps.board.listProjects()) addProject(name, null);
    } catch {
      /* The board table may not exist in a narrow intake database. */
    }
    try {
      const hasProjects = this.deps.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get();
      if (hasProjects) {
        const rows = this.deps.db.prepare("SELECT name FROM projects").all() as Array<{ name?: unknown }>;
        for (const row of rows) addProject(String(row.name ?? ""), null);
      }
    } catch {
      /* Catalog tables are optional. */
    }
    try {
      const hasAssets = this.deps.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='opc_kernel_assets'").get();
      if (hasAssets) {
        const rows = this.deps.db.prepare("SELECT name, local_repo_path FROM opc_kernel_assets").all() as Array<{
          name?: unknown;
          local_repo_path?: unknown;
        }>;
        for (const row of rows) {
          const path = String(row.local_repo_path ?? "").trim();
          addProject(String(row.name ?? ""), path || null);
        }
      }
    } catch {
      /* Kernel assets are optional. */
    }
    packet.projects = [...byName.values()].slice(0, 40);
    try {
      const inactive = new Set(["done", "published", "archived"]);
      packet.activeTasks = this.deps.board.listTasks({ includeSubtasks: true })
        .filter((task) => !inactive.has(task.status))
        .slice(0, 30)
        .map((task) => ({
          id: task.id,
          project: task.project,
          title: task.title,
          stage: mapTaskStatusToPipelineStage(task.status, task.metadata),
        }));
    } catch {
      packet.activeTasks = [];
    }
    try {
      packet.availableAgents = this.deps.board.listAgents()
        .filter((agent) => agent.status !== "disabled")
        .map((agent) => agent.name || agent.id)
        .filter(Boolean)
        .slice(0, 40);
    } catch {
      packet.availableAgents = [];
    }
    return packet;
  }

  private async converseLocal(input: ConverseInput): Promise<IntakeProviderReply> {
    try {
      const reply = await withTimeout(
        this.localProvider.converse(input),
        LOCAL_SERVICE_TIMEOUT_MS,
        "本地 PM CLI 本轮超时。",
      );
      if (reply.reply.trim()) {
        return { ...reply, proposal: reply.proposal ? normalizeStoredProposal(reply.proposal) : null };
      }
    } catch {
      /* The heuristic keeps the turn answerable. */
    }
    return heuristicIntakeReply(input.text, input.context, input.projectHint);
  }

  private insertAnsweredTurn(row: {
    id: string;
    owner: string;
    sessionKey: string;
    text: string;
    reply: string;
    providerUsed: IntakeProviderKind;
    botName: string;
    fallbackReason: string | null;
    proposal: IntakeProposal | null;
    createdAt: string;
  }) {
    let committed = false;
    this.deps.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.findTurn(row.id);
      if (existing) {
        this.deps.db.exec("COMMIT");
        committed = true;
        if (existing.owner_id !== row.owner) throw new ApiError(409, "intake_conflict", "消息编号已使用。");
        if (existing.text !== row.text) throw new ApiError(409, "intake_conflict", "这条消息编号已用于其他内容。");
        return;
      }
      this.deps.db.prepare(
        `INSERT INTO opc_intake_turns(${TURN_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        row.id,
        row.owner,
        row.sessionKey,
        row.text,
        row.reply,
        "answered",
        row.providerUsed,
        row.botName,
        row.fallbackReason,
        "",
        row.proposal ? JSON.stringify(row.proposal) : null,
        null,
        null,
        row.createdAt,
      );
      this.deps.db.exec("COMMIT");
      committed = true;
    } catch (error) {
      if (!committed) {
        try {
          this.deps.db.exec("ROLLBACK");
        } catch {
          /* The transaction was already closed. */
        }
      }
      if (error instanceof ApiError) throw error;
      const again = this.findTurn(row.id);
      if (again && again.owner_id === row.owner && again.text === row.text) return;
      if (again) {
        throw new ApiError(
          409,
          "intake_conflict",
          again.owner_id !== row.owner ? "消息编号已使用。" : "这条消息编号已用于其他内容。",
        );
      }
      throw error;
    }
  }

  async getSession(owner: string, sessionKey = "global"): Promise<IntakeSessionView> {
    const id = requireOwner(owner);
    const key = sessionKeyOf(sessionKey);
    const [agentHomeAvailable, localPmCliAvailable, context] = await Promise.all([
      this.homeProvider.isAvailable().catch(() => false),
      this.localProvider.isAvailable().catch(() => false),
      this.readContext(),
    ]);
    const preferredProvider = this.readPreferred(id, key);
    const activeProvider: IntakeProviderKind = preferredProvider === "local_pm_cli"
      ? "local_pm_cli"
      : agentHomeAvailable
        ? "agent_home"
        : "local_pm_cli";
    return {
      sessionKey: key,
      activeProvider,
      preferredProvider,
      agentHomeAvailable,
      localPmCliAvailable,
      knownProjectsCount: context.projects.length,
      turns: this.readTurns(id, key),
    };
  }

  async sendMessage(owner: string, raw: IntakeSendInput | unknown): Promise<IntakeSessionView> {
    const id = requireOwner(owner);
    const parsed = parseInput(sendSchema, raw, "请核对消息编号与内容。每条消息最多 2000 个字符。");
    const key = sessionKeyOf(parsed.sessionKey);
    const existing = this.findTurn(parsed.id);
    if (existing) {
      if (existing.owner_id !== id) throw new ApiError(409, "intake_conflict", "消息编号已使用。");
      if (existing.text !== parsed.text) throw new ApiError(409, "intake_conflict", "这条消息编号已用于其他内容。");
      return this.getSession(id, existing.session_key);
    }
    const preferred = parsed.preferredProvider ?? this.readPreferred(id, key);
    this.upsertPreferred(id, key, preferred);
    const converseInput: ConverseInput = {
      history: this.readTurns(id, key),
      text: parsed.text,
      context: await this.readContext(),
      projectHint: parsed.projectHint?.trim() || undefined,
    };
    let providerUsed: IntakeProviderKind = preferred;
    let fallbackReason: string | null = null;
    let reply: IntakeProviderReply;
    try {
      if (preferred === "local_pm_cli") {
        reply = await this.converseLocal(converseInput);
      } else {
        const available = await this.homeProvider.isAvailable();
        if (!available) throw new Error("Agent Home 暂不可用。");
        reply = await withTimeout(
          this.homeProvider.converse(converseInput),
          AGENT_HOME_SERVICE_TIMEOUT_MS,
          "Agent Home 本轮超时。",
        );
        providerUsed = "agent_home";
        if (!reply.reply.trim()) throw new Error("Agent Home 已结束但没有答复。");
        reply = { ...reply, proposal: reply.proposal ? normalizeStoredProposal(reply.proposal) : null };
      }
    } catch {
      reply = await this.converseLocal(converseInput);
      providerUsed = "local_pm_cli";
      fallbackReason = AGENT_HOME_FALLBACK_REASON;
    }
    if (!reply.reply.trim()) {
      reply = {
        reply: "我先记下这句。请补充要改什么、所属项目和验收方式。",
        proposal: null,
        botName: providerUsed === "agent_home" ? "Agent Home" : "本地 PM",
      };
    }
    const lastTurnMs = converseInput.history.length > 0
      ? Date.parse(converseInput.history[converseInput.history.length - 1].createdAt)
      : 0;
    const createdAt = new Date(Math.max(Date.now(), Number.isFinite(lastTurnMs) ? lastTurnMs + 1 : 0)).toISOString();
    this.insertAnsweredTurn({
      id: parsed.id,
      owner: id,
      sessionKey: key,
      text: parsed.text,
      reply: clip(reply.reply, REPLY_LIMIT),
      providerUsed,
      botName: clip(reply.botName || (providerUsed === "agent_home" ? "Agent Home" : "本地 PM"), 120),
      fallbackReason,
      proposal: reply.proposal ? normalizeStoredProposal(reply.proposal) : null,
      createdAt,
    });
    return this.getSession(id, key);
  }

  async confirmProposal(owner: string, raw: IntakeConfirmInput | unknown): Promise<IntakeSessionView> {
    const id = requireOwner(owner);
    const parsed = parseInput(confirmSchema, raw, "请核对草案：项目、复杂度、风险、队形和验收命令需使用规定取值。");
    const key = parsed.sessionKey !== undefined ? sessionKeyOf(parsed.sessionKey) : undefined;
    const row = this.findTurn(parsed.turnId);
    if (!row || row.owner_id !== id || (key && row.session_key !== key)) {
      throw new ApiError(404, "intake_turn", "没有找到这轮对话。");
    }
    if (row.task_id) return this.getSession(id, row.session_key);
    let stored: unknown = null;
    if (row.proposal_json) {
      try {
        stored = JSON.parse(row.proposal_json);
      } catch {
        stored = null;
      }
    }
    const base = row.status === "answered" ? normalizeStoredProposal(stored) : null;
    if (!base) throw new ApiError(409, "intake_conflict", "请先确认一轮已给出草案的答复。");
    const context = await this.readContext();
    const merged = applyOverrides(base, parsed.overrides, context);
    const autoStart = parsed.autoStart === true;
    const fresh = this.findTurn(parsed.turnId);
    if (fresh?.task_id) return this.getSession(id, row.session_key);
    let taskId: string;
    let stage: PipelineStage;
    if (this.deps.onConfirmTask) {
      const created = await this.deps.onConfirmTask({
        proposal: merged,
        turnId: row.id,
        autoStart,
        executionHost: parsed.executionHost,
        strategy: parsed.strategy,
      });
      taskId = created.taskId;
      stage = stageSchema.safeParse(created.stage).success ? created.stage : "todo";
    } else {
      const task = this.deps.board.createTask(
        createTaskPayload(merged, row.id, autoStart, parsed.executionHost, parsed.strategy, context),
      );
      taskId = task.id;
      stage = mapTaskStatusToPipelineStage(task.status, task.metadata);
    }
    const updated = this.deps.db.prepare(
      "UPDATE opc_intake_turns SET task_id=?, stage_after_confirm=?, proposal_json=? WHERE id=? AND owner_id=? AND task_id IS NULL",
    ).run(taskId, stage, JSON.stringify(merged), row.id, id) as { changes?: number | bigint };
    if (changed(updated) === 0) return this.getSession(id, row.session_key);
    return this.getSession(id, row.session_key);
  }

  async resetSession(owner: string, sessionKey = "global"): Promise<IntakeSessionView> {
    const id = requireOwner(owner);
    const key = sessionKeyOf(sessionKey);
    this.deps.db.prepare("DELETE FROM opc_intake_turns WHERE owner_id=? AND session_key=?").run(id, key);
    return this.getSession(id, key);
  }

  private findJob(jobId: string): IntakeJobRow | undefined {
    return this.deps.db.prepare("SELECT * FROM opc_intake_jobs WHERE id = ?").get(jobId) as IntakeJobRow | undefined;
  }

  private async admitAnalyzedTodo(
    todo: IntakeAnalyzedTodo,
    jobId: string,
    index: number,
    context: IntakeContextPacket,
  ): Promise<IntakeJobCreatedTask> {
    if (this.deps.onAdmitTodo) {
      return this.deps.onAdmitTodo({ todo, jobId, index });
    }
    const matched = knownProject(todo.project, context);
    const task = this.deps.board.createTask({
      project: todo.project,
      title: todo.title,
      description: todo.description,
      priority: todo.priority,
      verifyCommand: todo.verifyCommand ?? "",
      tags: todo.tags ?? ["intake"],
      sourceRef: `intake:${jobId}:${index}`,
      metadata: {
        pipeline: {
          originSource: "intake_chat",
          complexity: todo.complexity,
          riskTier: todo.riskTier,
          formation: todo.formation,
          targetHost: todo.targetHost ?? "auto",
          autoAdvanceEligible: false,
          protectedRepo: Boolean(matched?.protectedRepo),
        },
      },
    });
    return {
      taskId: task.id,
      project: task.project,
      title: task.title,
      stage: mapTaskStatusToPipelineStage(task.status, task.metadata),
      priority: task.priority,
      formation: todo.formation,
    };
  }

  private async analyzeWithProvider(
    provider: IntakeProvider,
    input: { text: string; context: IntakeContextPacket; projectHint?: string; executorId?: string | null; timeoutMs: number },
  ): Promise<IntakeTodoAnalysisResult> {
    if (provider.analyzeForTodos) {
      return withTimeout(provider.analyzeForTodos(input), input.timeoutMs, "分析超时。");
    }
    const replied = await withTimeout(
      provider.converse({
        history: [],
        text: input.text,
        context: input.context,
        projectHint: input.projectHint,
      }),
      input.timeoutMs,
      "分析超时。",
    );
    if (replied.proposal) {
      const normalized = normalizeAnalyzedTodoItem(replied.proposal, input.text, input.context, input.projectHint);
      if (normalized) {
        return {
          summary: clip(replied.reply || `已解析「${normalized.title}」并加入 Todo 列表`, 400),
          todos: [normalized],
          botName: replied.botName || "Agent Home",
        };
      }
    }
    return interpretAnalyzedTodos(replied.reply, input.text, input.context, input.projectHint, replied.botName || "Agent Home");
  }

  async submitToTodo(owner: string, raw: IntakeSubmitInput | unknown): Promise<{ job: IntakeJobView }> {
    const ownerId = requireOwner(owner);
    const parsed = parseInput(submitSchema, raw, "请输入需求内容（1-4000 字符）。");
    const mode: IntakeSubmitMode = parsed.mode ?? "agent_home";
    const jobId = `ijob_${randomUUID()}`;
    const now = new Date().toISOString();
    const projectHint = parsed.projectHint?.trim() ?? "";
    const executorId = parsed.executorId?.trim() ?? "";

    if (mode === "direct") {
      const context = await this.readContext();
      const analysis = heuristicAnalyzedTodos(parsed.text, context, projectHint || undefined, parsed.priority, "直接入队");
      const created: IntakeJobCreatedTask[] = [];
      for (let i = 0; i < analysis.todos.length; i += 1) {
        created.push(await this.admitAnalyzedTodo(analysis.todos[i], jobId, i, context));
      }
      this.deps.db.prepare(
        `INSERT INTO opc_intake_jobs(
          id, owner_id, mode, status, text, project_hint, executor_id,
          provider_used, bot_name, fallback_reason, summary, error,
          created_tasks_json, dismissed, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
      ).run(
        jobId,
        ownerId,
        "direct",
        "done",
        parsed.text,
        projectHint,
        "",
        "direct",
        "直接入队",
        null,
        `已直接添加到 Todo 列表（${created[0]?.project ?? "default"}）`,
        "",
        JSON.stringify(created),
        now,
        now,
      );
      return { job: rowToJob(this.findJob(jobId)!) };
    }

    const initialProvider = mode === "local_cli" ? "local_pm_cli" : "agent_home";
    const initialBot = mode === "local_cli" ? "本地 CLI 无头分析" : "Agent Home";
    this.deps.db.prepare(
      `INSERT INTO opc_intake_jobs(
        id, owner_id, mode, status, text, project_hint, executor_id,
        provider_used, bot_name, fallback_reason, summary, error,
        created_tasks_json, dismissed, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run(
      jobId,
      ownerId,
      mode,
      "analyzing",
      parsed.text,
      projectHint,
      executorId,
      initialProvider,
      initialBot,
      null,
      mode === "local_cli" ? "正在用本地订阅 CLI（无头只读）拆解任务并解析模式…" : "正在交由 Agent Home 分析任务并解析执行模式…",
      "",
      "[]",
      now,
      now,
    );

    const params = {
      jobId,
      mode,
      text: parsed.text,
      projectHint: projectHint || undefined,
      executorId: executorId || null,
      priority: parsed.priority,
    };
    const jobPromise = new Promise<void>((resolve, reject) => {
      this.analyzeQueue.push(() => this.runAnalyzeJob(params).then(resolve, reject));
    }).finally(() => {
      this.inflightJobs.delete(jobId);
      this.activeAnalyzeJobs -= 1;
      this.drainAnalyzeQueue();
    });
    this.inflightJobs.set(jobId, jobPromise);
    void jobPromise.catch(() => {});
    this.drainAnalyzeQueue();

    return { job: rowToJob(this.findJob(jobId)!) };
  }

  private drainAnalyzeQueue(): void {
    while (this.activeAnalyzeJobs < this.maxConcurrentIntakeJobs) {
      const start = this.analyzeQueue.shift();
      if (!start) break;
      this.activeAnalyzeJobs += 1;
      start();
    }
  }

  private async runAnalyzeJob(params: {
    jobId: string;
    mode: "agent_home" | "local_cli";
    text: string;
    projectHint?: string;
    executorId?: string | null;
    priority?: number;
  }): Promise<void> {
    try {
      const context = await this.readContext();
      let analysis: IntakeTodoAnalysisResult;
      let providerUsed: IntakeProviderKind = params.mode === "local_cli" ? "local_pm_cli" : "agent_home";
      let fallbackReason: string | null = null;

      if (params.mode === "agent_home") {
        try {
          const available = await this.homeProvider.isAvailable();
          if (!available) throw new Error("Agent Home 暂不可用。");
          analysis = await this.analyzeWithProvider(this.homeProvider, {
            text: params.text,
            context,
            projectHint: params.projectHint,
            timeoutMs: AGENT_HOME_JOB_TIMEOUT_MS,
          });
          providerUsed = "agent_home";
        } catch (err) {
          const reason = err instanceof Error ? err.message : "Agent Home 不可用";
          fallbackReason = `Agent Home 未响应（${clip(reason, 80)}），已自动切本地无头 CLI 分析`;
          providerUsed = "local_pm_cli";
          try {
            analysis = await this.analyzeWithProvider(this.localProvider, {
              text: params.text,
              context,
              projectHint: params.projectHint,
              executorId: params.executorId,
              timeoutMs: LOCAL_JOB_TIMEOUT_MS,
            });
          } catch {
            analysis = heuristicAnalyzedTodos(params.text, context, params.projectHint, params.priority, "本地解析");
          }
        }
      } else {
        try {
          analysis = await this.analyzeWithProvider(this.localProvider, {
            text: params.text,
            context,
            projectHint: params.projectHint,
            executorId: params.executorId,
            timeoutMs: LOCAL_JOB_TIMEOUT_MS,
          });
        } catch {
          analysis = heuristicAnalyzedTodos(params.text, context, params.projectHint, params.priority, "本地解析");
        }
      }

      const todos = analysis.todos.length > 0
        ? analysis.todos.slice(0, 8)
        : heuristicAnalyzedTodos(params.text, context, params.projectHint, params.priority).todos;
      const created: IntakeJobCreatedTask[] = [];
      for (let i = 0; i < todos.length; i += 1) {
        const todo = params.priority ? { ...todos[i], priority: params.priority } : todos[i];
        created.push(await this.admitAnalyzedTodo(todo, params.jobId, i, context));
      }
      const doneAt = new Date().toISOString();
      this.deps.db.prepare(
        `UPDATE opc_intake_jobs
         SET status = 'done', provider_used = ?, bot_name = ?, fallback_reason = ?, summary = ?, error = '', created_tasks_json = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        providerUsed,
        clip(analysis.botName || (providerUsed === "agent_home" ? "Agent Home" : "本地 CLI"), 120),
        fallbackReason,
        clip(analysis.summary || `已分析入队 ${created.length} 条待办到 Todo`, 400),
        JSON.stringify(created),
        doneAt,
        params.jobId,
      );
    } catch (err) {
      const failedAt = new Date().toISOString();
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.db.prepare(
        `UPDATE opc_intake_jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`,
      ).run(clip(msg || "任务分析失败", 400), failedAt, params.jobId);
    }
  }

  async waitForJob(jobId: string): Promise<IntakeJobView | null> {
    const pending = this.inflightJobs.get(jobId);
    if (pending) await pending;
    const row = this.findJob(jobId);
    return row ? rowToJob(row) : null;
  }

  async listJobs(owner: string): Promise<IntakeJobsListView> {
    const ownerId = requireOwner(owner);
    const [agentHomeAvailable, localPmCliAvailable] = await Promise.all([
      this.homeProvider.isAvailable().catch(() => false),
      this.localProvider.isAvailable().catch(() => false),
    ]);
    const rows = this.deps.db.prepare(
      `SELECT * FROM opc_intake_jobs WHERE owner_id = ? AND dismissed = 0 ORDER BY created_at DESC, id DESC LIMIT 8`,
    ).all(ownerId) as IntakeJobRow[];
    const nowMs = Date.now();
    const jobs: IntakeJobView[] = [];
    for (const row of rows) {
      if (row.status === "analyzing" && !this.inflightJobs.has(row.id)) {
        const ageMs = nowMs - Date.parse(row.updated_at || row.created_at);
        if (!Number.isFinite(ageMs) || ageMs > STALE_JOB_MS) {
          const updatedAt = new Date().toISOString();
          this.deps.db.prepare(
            `UPDATE opc_intake_jobs SET status = 'failed', error = '服务重启导致分析中断，请重新提交。', updated_at = ? WHERE id = ?`,
          ).run(updatedAt, row.id);
          jobs.push(rowToJob({ ...row, status: "failed", error: "服务重启导致分析中断，请重新提交。", updated_at: updatedAt }));
          continue;
        }
      }
      jobs.push(rowToJob(row));
    }
    return { agentHomeAvailable, localPmCliAvailable, jobs };
  }

  dismissJob(owner: string, jobId: string): { ok: true } {
    const ownerId = requireOwner(owner);
    this.deps.db.prepare(
      `UPDATE opc_intake_jobs SET dismissed = 1, updated_at = ? WHERE id = ? AND owner_id = ?`,
    ).run(new Date().toISOString(), jobId.trim(), ownerId);
    return { ok: true };
  }

  /**
   * Ask Agent Home Bot (or headless Local CLI fallback) to revise an existing
   * task's project/repo binding, concise title, denoised summary/description,
   * and verification command.
   */
  async reviseTask(input: {
    task: {
      id: string;
      project: string;
      title: string;
      description?: string | null;
      verifyCommand?: string | null;
      priority?: number;
    };
    instruction?: string;
    targetProject?: string | null;
    targetRepoPath?: string | null;
    targetRepoDescription?: string | null;
    mode?: "agent_home" | "local_cli";
  }): Promise<{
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
  }> {
    const context = await this.readContext();
    const rawTitle = input.task.title.trim();
    const rawDesc = (input.task.description ?? "").trim();
    const userInstruction = (input.instruction ?? "").trim();
    const targetProject = input.targetProject?.trim() || "";
    const targetRepoPath = input.targetRepoPath?.trim() || "";
    const targetRepoDesc = input.targetRepoDescription?.trim() || "";

    // Strip multi-item daily-review sibling checklist noise when building a cleaner summary
    const cleanChecklistNoise = (title: string, desc: string): string => {
      if (!desc) return "";
      const lines = desc.split(/\r?\n/);
      const checklistRe = /^\s*[-*]\s+\[[ xX]\]\s+/;
      if (lines.filter((l) => checklistRe.test(l)).length < 2) return desc;
      const needle = title.replace(/[`*_#：:]/g, "").trim().slice(0, 14).toLowerCase();
      const kept = lines.filter((l) => !checklistRe.test(l) || (needle.length >= 4 && l.toLowerCase().includes(needle)));
      return kept.join("\n").trim();
    };
    const cleanedDesc = cleanChecklistNoise(rawTitle, rawDesc);

    const promptLines = [
      "请订正以下已有 OPC OS 任务的目标项目、清晰标题、聚焦的任务摘要与可执行验收命令，只输出 1 条最精准的订正结果（todos 数组长度为 1）。",
      `当前任务 ID：${input.task.id}`,
      `当前所属项目：${input.task.project || "default"}`,
      `原标题：${rawTitle}`,
      cleanedDesc ? `原说明：\n${clip(cleanedDesc, 1600)}` : "原说明：（空或原为同批日报清单噪声，请根据标题与目标仓库补写清晰可执行摘要）",
      input.task.verifyCommand?.trim() ? `原验收命令：${input.task.verifyCommand.trim()}` : "",
      targetProject || targetRepoPath
        ? `用户指定目标仓库：${targetProject || basename(targetRepoPath)}${targetRepoPath ? `（${targetRepoPath}）` : ""}${targetRepoDesc ? ` — ${targetRepoDesc}` : ""}。请把 project 设为此仓库，并结合该仓库职责重写任务摘要与验收方式。`
        : "若当前项目/目录明显归属错误，请从已知项目列表中选择最匹配的自有开源仓库作为 project（仅在确实属于 OPC OS 自身或无特定匹配仓库时归到 opc-os）。",
      userInstruction ? `用户订正要求：${userInstruction}` : "要求：去掉 Markdown 粗体/列表噪声，给出简洁标题（<=60字）、3-5 行结构化中文任务摘要（目标、改动范围、预期结果）和具体验收命令。",
    ].filter(Boolean);

    const promptText = promptLines.join("\n\n");
    const projectHint = targetProject || (targetRepoPath ? basename(targetRepoPath) : undefined);
    const primaryKind: IntakeProviderKind = input.mode === "local_cli" ? "local_pm_cli" : "agent_home";
    const primary = primaryKind === "agent_home" ? this.homeProvider : this.localProvider;
    const secondaryKind: IntakeProviderKind = primaryKind === "agent_home" ? "local_pm_cli" : "agent_home";
    const secondary = secondaryKind === "agent_home" ? this.homeProvider : this.localProvider;

    let providerUsed: "agent_home" | "local_pm_cli" | "heuristic" = primaryKind;
    let fallbackReason: string | null = null;
    let analysis: IntakeTodoAnalysisResult | null = null;

    try {
      const available = await primary.isAvailable().catch(() => false);
      if (!available) throw new Error(`${primaryKind === "agent_home" ? "Agent Home" : "本地 CLI"} 当前不可用`);
      analysis = await this.analyzeWithProvider(primary, {
        text: promptText,
        context,
        projectHint,
        timeoutMs: 55_000,
      });
    } catch (primaryErr) {
      const reason = primaryErr instanceof Error ? primaryErr.message : "主分析通道失败";
      try {
        const secAvailable = await secondary.isAvailable().catch(() => false);
        if (!secAvailable) throw new Error(`${secondaryKind === "agent_home" ? "Agent Home" : "本地 CLI"} 当前不可用`);
        providerUsed = secondaryKind;
        fallbackReason = `${primaryKind === "agent_home" ? "Agent Home" : "本地 CLI"} 不可用（${clip(reason, 80)}），已降级至${secondaryKind === "agent_home" ? " Agent Home" : "本地无头 CLI"}`;
        analysis = await this.analyzeWithProvider(secondary, {
          text: promptText,
          context,
          projectHint,
          timeoutMs: 55_000,
        });
      } catch (secErr) {
        providerUsed = "heuristic";
        const secReason = secErr instanceof Error ? secErr.message : "备用通道失败";
        fallbackReason = `Bot 与本地 CLI 暂不可用（${clip(reason, 60)} / ${clip(secReason, 60)}），已使用规则订正`;
      }
    }

    const best = analysis?.todos?.[0];
    const cleanTitle = (best?.title?.trim() || rawTitle.replace(/^\*\*|\*\*$/g, "").replace(/\*\*/g, "").trim()).slice(0, 160);
    const nextProject = targetProject || best?.project?.trim() || input.task.project || "default";
    const matchedCtx = knownProject(nextProject, context);
    const nextRepoPath = targetRepoPath || matchedCtx?.repoPath || null;
    const nextDescription =
      best?.description?.trim() ||
      [
        userInstruction ? `订正说明：${userInstruction}` : "",
        cleanedDesc || cleanTitle,
        nextRepoPath ? `目标工作目录：${nextRepoPath}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    const nextVerify = best?.verifyCommand?.trim() || input.task.verifyCommand?.trim() || "";
    const nextPriority = best?.priority ?? input.task.priority ?? 6;
    const nextComplexity: TaskComplexity = best?.complexity ?? "medium";
    const nextRiskTier: TaskRiskTier = best?.riskTier ?? "medium";
    const nextFormation: FormationMode = best?.formation ?? "auto";
    const botName = analysis?.botName || (providerUsed === "heuristic" ? "规则订正" : "Agent Home");
    const summary =
      analysis?.summary?.trim() ||
      `已按目标仓库 ${nextProject} 重新生成任务摘要${userInstruction ? "并应用你的订正要求" : ""}`;

    return {
      project: nextProject,
      repoPath: nextRepoPath,
      title: cleanTitle,
      description: nextDescription,
      verifyCommand: nextVerify,
      priority: nextPriority,
      complexity: nextComplexity,
      riskTier: nextRiskTier,
      formation: nextFormation,
      providerUsed,
      botName,
      fallbackReason,
      summary,
    };
  }
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new ApiError(400, "intake_input", "请求体不是合法 JSON。");
  }
}

async function readOptionalJson(c: Context): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ApiError(400, "intake_input", "请求体必须是 JSON 对象。");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "intake_input", "请求体不是合法 JSON。");
  }
}

export function registerIntakeRoutes(
  app: Hono,
  service: IntakeAgentService,
  requireUser: (c: Context) => { id: string; name?: string },
) {
  const ownerOf = (c: Context) => {
    let principal: { id: string; name?: string };
    try {
      principal = requireUser(c);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(401, "intake_owner", "请打开本机用户会话。");
    }
    const id = principal?.id?.trim?.() ?? "";
    if (!id) throw new ApiError(401, "intake_owner", "请打开本机用户会话。");
    return id;
  };
  const respond = async (c: Context, body: Promise<IntakeSessionView>) => {
    c.header("Cache-Control", "no-store");
    return c.json(await body);
  };
  app.get("/api/opc/intake/session", (c) => respond(c, service.getSession(ownerOf(c), c.req.query("sessionKey") ?? "global")));
  app.post("/api/opc/intake/messages", async (c) => respond(c, service.sendMessage(ownerOf(c), await readJson(c))));
  app.post("/api/opc/intake/confirm", async (c) => respond(c, service.confirmProposal(ownerOf(c), await readJson(c))));
  app.post("/api/opc/intake/reset", async (c) => {
    const body = await readOptionalJson(c);
    const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey : c.req.query("sessionKey") ?? "global";
    return respond(c, service.resetSession(ownerOf(c), sessionKey));
  });
  app.get("/api/opc/intake/jobs", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await service.listJobs(ownerOf(c)));
  });
  app.post("/api/opc/intake/submit", async (c) => {
    c.header("Cache-Control", "no-store");
    const result = await service.submitToTodo(ownerOf(c), await readJson(c));
    return c.json(result, result.job.status === "analyzing" ? 202 : 201);
  });
  app.post("/api/opc/intake/jobs/:id/dismiss", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(service.dismissJob(ownerOf(c), c.req.param("id")));
  });
}
