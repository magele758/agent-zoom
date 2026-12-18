/**
 * Direct Herdr & Agent-Home Bot Task Dispatcher + Local Coding-Agent Scanner.
 *
 * Keeps task dispatch minimal: scan installed coding-agents on this computer +
 * active Agent Home bots, accept optional herdr-flow parameters, and launch/send
 * the task straight into Herdr at the project's working directory (or to a Bot).
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context, Hono } from "hono";
import {
  DEFAULT_MACHINE_CONCURRENCY_LIMIT,
  DIRECT_CALLBACK_EVENTS,
  FORMATION_MODES,
  HERDR_CLOSEOUT_MODES,
  HERDR_ISOLATION_MODES,
  extractTaskPipelineMetadata,
  isArchivedTaskStatus,
  isCompletedFinishStatus,
  directVerifyCommand,
  herdrWorkspaceKey,
  type CloseoutState,
  type DeliveryCloseoutMode,
  type DirectCallbackEvent,
  type DirectCallbackEventRecord,
  type DirectDispatchDeliveryInfo,
  type DirectHerdrDispatchRecord,
  type EffectiveDeliveryPolicy,
  type FormationMode,
  type HerdrCloseoutMode,
  type HerdrFlowDispatchParams,
  type HerdrIsolationMode,
  type HerdrWorkspacePresence,
  type HflowExecutionSnapshot,
  type PastHerdrWorkspace,
  type PipelineExecutorOption,
  type TaskRepoResolution,
} from "../execution-pipeline-types.ts";
import type {
  HflowDeliverySummary,
  HflowModelStackSnapshot,
  UiVerifyFindingView,
  UiVerifyGateState,
  UiVerifyGateSummary,
} from "../hflow-v3-fusion-types.ts";
import type { PlanningTask } from "../task-planning-types.ts";
import { closeHerdrTerminalAndTab, type CloseHerdrTabResult } from "./herdr-tab-cleanup.ts";
import { resolveProjectHerdrSpace } from "./herdr-space-router.ts";
import { readHerdrWorkspaces } from "./herdr-workspaces.ts";
import type { HflowV3LedgerService } from "./hflow-v3-ledger.ts";
import {
  KNOWN_CODING_AGENTS,
  buildCodingAgentLaunch,
  detectWorkspaceTrustPrompt,
  findCodingAgentAdapter,
  type CodingAgentLaunchMode,
  type CodingAgentLaunchOptions,
  type CodingAgentSpec,
} from "./coding-agent-adapters.ts";
import { ApiError } from "./logic.ts";
import {
  buildPpengCapabilityPromptBlock,
  checkPpengCapabilityGate,
  isPpengAgentCoreTarget,
  isPpengDegradedVerdict,
  ppengTaskTarget,
  readPpengGateCloseoutTarget,
  type EvaluatePpengGateOptions,
  type PpengGateEvaluator,
} from "./ppeng-eval-gate.ts";
import { StageHomeClient } from "./stage-home-client.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

export {
  KNOWN_CODING_AGENTS,
  buildCodingAgentLaunch,
  detectWorkspaceTrustPrompt,
  findCodingAgentAdapter,
  type CodingAgentLaunchMode,
  type CodingAgentLaunchOptions,
  type CodingAgentSpec,
};

const execFileAsync = promisify(execFile);

const EXECUTOR_CACHE_MS = 60_000;
const BOT_SCAN_TIMEOUT_MS = 2_000;
const HC_TIMEOUT_MS = 10_000;
const TERMINAL_RE = /^(?:[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export type DirectExecFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

export interface ExecutorScanResult {
  executors: PipelineExecutorOption[];
  defaultExecutorId: string | null;
  herdrMachines: string[];
  scannedAt: string;
}

export interface DirectDispatchRepoPolicy {
  protectedRepo: boolean;
  autoPush: boolean;
  defaultHost: string;
}

export interface DirectDispatchDeps {
  taskPlanning: TaskPlanningStore;
  resolveRepoPath?: (project: string) => string | null;
  resolveTaskRepo?: (task: PlanningTask, explicitCwd?: string | null) => TaskRepoResolution | null;
  getRepoPolicy?: (project: string) => DirectDispatchRepoPolicy;
  getDeliveryPolicy?: (project: string, taskCloseout?: HerdrCloseoutMode | null) => EffectiveDeliveryPolicy;
  getDefaultExecutorId?: () => string | null;
  getConcurrencyLimit?: (machine: string) => number;
  homeClient?: StageHomeClient | null;
  ledger?: HflowV3LedgerService;
  execFn?: DirectExecFn;
  evaluatePpengGate?: PpengGateEvaluator;
  whichFn?: (command: string) => string | null;
  hcBin?: string;
  hflowBin?: string;
  herdrAppBin?: string;
  callbackBaseUrl?: string;
  tabCleanupGraceMs?: number;
  resolveAssetVerifyCommand?: (project: string) => string | null;
  checkAdmission?: (
    project: string,
    opts?: { isEmergencyBug?: boolean },
  ) => { allowed: boolean; code?: string; reason?: string };
  ledgerSpendUsd?: (project: string) => { ledgerUsd: number; capUsd: number };
  onBudgetExceeded?: (info: { project: string; title: string; ledgerUsd: number; capUsd: number }) => void;
  onTaskFinished?: (taskId: string, task: PlanningTask) => Promise<void> | void;
  onLifecycleEvent?: (
    event: "task_pr_open" | "task_failed" | "task_awaiting_closeout",
    taskId: string,
    task: PlanningTask,
  ) => Promise<void> | void;
}

export interface DirectCallbackPayload {
  event: DirectCallbackEvent;
  source?: DirectCallbackEventRecord["source"];
  phase?: string | null;
  summary?: string | null;
  commitSha?: string | null;
  branch?: string | null;
  prUrl?: string | null;
  runId?: string | null;
  verifyPassed?: boolean | null;
  auditVerdict?: string | null;
  capabilityEvalVerdict?: string | null;
  evalVerdict?: string | null;
  exitCode?: number | null;
}

type CapabilityDispatchRecord = DirectHerdrDispatchRecord & { capabilityEvalVerdict?: string };
const CAPABILITY_EVAL_DEGRADED = "capability_eval_degraded";

export interface DirectCallbackResult {
  ok: true;
  taskId: string;
  event: DirectCallbackEvent;
  stage: "working" | "finish";
  status: PlanningTask["status"];
  delivery: DirectDispatchDeliveryInfo;
  autoFinished: boolean;
}

export interface DirectDispatchOptions {
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  cwd?: string | null;
  bypassQueue?: boolean;
  newWorkspace?: boolean;
  expectedWorkspace?: string;
  queueOnly?: boolean;
  shouldAbort?: () => boolean;
}

interface DirectDispatchResult {
  task: PlanningTask;
  dispatch: DirectHerdrDispatchRecord;
  queued?: true;
}

interface DispatchQueueResult {
  launchedTaskIds: string[];
  remainingQueued: number;
}

export interface ApplyCloseoutOptions {
  push?: boolean;
  skipVerify?: boolean;
  approveDeliver?: boolean;
  resumeDeliveryId?: string | null;
  triggeredBy?: "user" | "auto_fallback";
}

export interface ApplyCloseoutResult {
  ok: true;
  task: PlanningTask;
  stage: "finish" | "working";
  delivery: DirectDispatchDeliveryInfo;
  usedRunId: string | null;
  verified: boolean;
}

export interface LiveDirectStatusView {
  taskId: string;
  channel: "herdr_coding_agent" | "agent_home_bot";
  status: DirectHerdrDispatchRecord["status"];
  rawState: string;
  executorName: string;
  repoPath: string;
  herdrTerminal: string | null;
  herdrSpaceName: string | null;
  botTaskId: string | null;
  screen: string;
  delivery: DirectDispatchDeliveryInfo | null;
  deliveryPolicy: EffectiveDeliveryPolicy | null;
  autoFinished?: boolean;
  updatedAt: string;
}

export interface ReconcileSweepResult {
  checked: number;
  autoFinished: string[];
  awaitingCloseout: string[];
  prOpened: string[];
  errors: Array<{ taskId: string; message: string }>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function isHealthyExecutor(e: PipelineExecutorOption): boolean {
  return e.available && e.healthStatus !== "blocked" && !e.degraded;
}

function isNonBlockedExecutor(e: PipelineExecutorOption): boolean {
  return e.available && e.healthStatus !== "blocked";
}

function parseJsonFromOutput(text: string): Record<string, unknown> | null {
  const cleaned = cleanAnsi(text).trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return asRecord(parsed);
  } catch {
    // Fall through to scan for embedded JSON object
  }
  const lines = cleaned.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      const rec = asRecord(parsed);
      if (rec) return rec;
    } catch {
      const slice = lines.slice(i).join("\n");
      const lastBrace = slice.lastIndexOf("}");
      if (lastBrace > 0) {
        try {
          const parsed = JSON.parse(slice.slice(0, lastBrace + 1));
          const rec = asRecord(parsed);
          if (rec) return rec;
        } catch {
          // continue searching backwards
        }
      }
    }
  }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      return asRecord(parsed);
    } catch {
      // not valid JSON
    }
  }
  return null;
}

function parseHflowJsonOutput(stdout?: string, stderr?: string): Record<string, unknown> | null {
  return parseJsonFromOutput(stdout ?? "") ?? parseJsonFromOutput(stderr ?? "");
}

const UI_VERIFY_GATE_STATES = new Set<UiVerifyGateState>([
  "off",
  "pass",
  "blocked",
  "missing",
  "stale",
  "waived",
  "inconclusive",
]);

function normalizeUiVerifySummary(raw: unknown): UiVerifyGateSummary | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const hasRelevantKey =
    "state" in rec ||
    "status" in rec ||
    "blocked" in rec ||
    "verdictId" in rec ||
    "verdict_id" in rec ||
    "p0Count" in rec ||
    "p0_count" in rec ||
    "findings" in rec ||
    "waiveReason" in rec ||
    "waive_reason" in rec;
  if (!hasRelevantKey) return null;

  const strOrNull = (val: unknown): string | null =>
    typeof val === "string" && val.trim() ? val.trim() : null;
  const numOrNull = (val: unknown): number | null =>
    typeof val === "number" && Number.isFinite(val) ? val : null;

  const rawFindings = Array.isArray(rec.findings) ? rec.findings : [];
  const findings: UiVerifyFindingView[] = [];
  for (const item of rawFindings) {
    const f = asRecord(item);
    if (!f) continue;
    const sevRaw = typeof f.severity === "string" ? f.severity.trim().toLowerCase() : "info";
    const severity: UiVerifyFindingView["severity"] =
      sevRaw === "p0" ? "p0" : sevRaw === "p1" ? "p1" : "info";
    const summary = strOrNull(f.summary) ?? strOrNull(f.message) ?? strOrNull(f.title) ?? "";
    if (!summary) continue;
    findings.push({
      severity,
      category: strOrNull(f.category),
      summary,
      timestampSec: numOrNull(f.timestampSec ?? f.timestamp_sec ?? f.timestamp),
      fixSuggestion: strOrNull(f.fixSuggestion ?? f.fix_suggestion),
    });
  }

  const rawState = strOrNull(rec.state ?? rec.status)?.toLowerCase() ?? "";
  let state: UiVerifyGateState;
  if (UI_VERIFY_GATE_STATES.has(rawState as UiVerifyGateState)) {
    state = rawState as UiVerifyGateState;
  } else if (rawState === "fail" || rawState === "failed") {
    state = "blocked";
  } else if (rec.blocked === true) {
    state = "blocked";
  } else if (rec.blocked === false) {
    state = "pass";
  } else {
    state = "inconclusive";
  }

  const blocked =
    typeof rec.blocked === "boolean"
      ? rec.blocked
      : state === "blocked" || state === "missing" || state === "stale" || state === "inconclusive";

  const p0Count =
    numOrNull(rec.p0Count ?? rec.p0_count) ?? findings.filter((f) => f.severity === "p0").length;
  const p1Count =
    numOrNull(rec.p1Count ?? rec.p1_count) ?? findings.filter((f) => f.severity === "p1").length;
  const videoPath = strOrNull(rec.videoPath ?? rec.video_path);
  const videoAvailable =
    typeof rec.videoAvailable === "boolean"
      ? rec.videoAvailable
      : typeof rec.video_available === "boolean"
        ? rec.video_available
        : Boolean(videoPath);

  return {
    state,
    blocked,
    verdictId: strOrNull(rec.verdictId ?? rec.verdict_id),
    subjectSha: strOrNull(rec.subjectSha ?? rec.subject_sha),
    p0Count,
    p1Count,
    videoPath,
    videoAvailable,
    durationMs: numOrNull(rec.durationMs ?? rec.duration_ms),
    manifestId: strOrNull(rec.manifestId ?? rec.manifest_id),
    waivedBy: strOrNull(rec.waivedBy ?? rec.waived_by),
    waiveReason: strOrNull(rec.waiveReason ?? rec.waive_reason),
    reason: strOrNull(rec.reason ?? rec.summary ?? rec.message),
    findings,
  };
}

export function buildEnrichedPath(basePath = process.env.PATH ?? ""): string {
  const home = homedir();
  const extraDirs: string[] = [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".opencode", "bin"),
    join(home, ".cargo", "bin"),
  ];
  // Discover all nvm node bins newest-first (launchd does not source ~/.zshrc)
  const nvmDir = join(home, ".nvm", "versions", "node");
  try {
    if (existsSync(nvmDir)) {
      const versions = readdirSync(nvmDir)
        .filter((v) => v.startsWith("v"))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const ver of versions) {
        extraDirs.push(join(nvmDir, ver, "bin"));
      }
    }
  } catch {
    // ignore nvm scan errors
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const dir of [...extraDirs, ...basePath.split(":"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    const trimmed = dir.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    parts.push(trimmed);
  }
  return parts.join(":");
}

export function resolveExecutableInPath(command: string, enrichedPath = buildEnrichedPath()): string | null {
  if (!command || command.includes("/") || command.includes("\0")) return null;
  for (const dir of enrichedPath.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try next directory
    }
  }
  return null;
}

function resolveHerdrBinary(envVar: string | undefined, fallbackName: string, appFallback: string | null, enrichedPath: string): string {
  if (envVar?.trim()) return envVar.trim();
  const found = resolveExecutableInPath(fallbackName, enrichedPath);
  if (found) return found;
  if (appFallback) {
    try {
      accessSync(appFallback, constants.X_OK);
      return appFallback;
    } catch {
      // fall through
    }
  }
  return fallbackName;
}

export function sanitizeHerdrFlowParams(raw: unknown): HerdrFlowDispatchParams {
  const rec = asRecord(raw);
  if (!rec) return {};
  const out: HerdrFlowDispatchParams = {};
  if (typeof rec.mode === "string" && (FORMATION_MODES as readonly string[]).includes(rec.mode.trim())) {
    const mode = rec.mode.trim() as FormationMode;
    if (mode !== "auto") out.mode = mode;
  }
  if (typeof rec.isolation === "string" && (HERDR_ISOLATION_MODES as readonly string[]).includes(rec.isolation.trim())) {
    const iso = rec.isolation.trim() as HerdrIsolationMode;
    if (iso !== "auto") out.isolation = iso;
  }
  if (typeof rec.closeout === "string" && (HERDR_CLOSEOUT_MODES as readonly string[]).includes(rec.closeout.trim())) {
    const closeout = rec.closeout.trim() as HerdrCloseoutMode;
    if (closeout !== "auto") out.closeout = closeout;
  }
  if (typeof rec.host === "string") {
    const host = rec.host.trim();
    if (host && host !== "auto" && host.length <= 120) out.host = host;
  }
  if (typeof rec.verify === "string") {
    const verify = rec.verify.trim();
    if (verify) out.verify = verify.slice(0, 1000);
  }
  if (typeof rec.paths === "string") {
    const paths = rec.paths.trim();
    if (paths) out.paths = paths.slice(0, 1000);
  }
  if (typeof rec.cwd === "string") {
    const cwd = rec.cwd.trim();
    if (cwd) out.cwd = cwd.slice(0, 500);
  }
  if (typeof rec.skipAudit === "boolean" && rec.skipAudit) {
    out.skipAudit = true;
  }
  if (typeof rec.maxFixRounds === "number" && Number.isInteger(rec.maxFixRounds) && rec.maxFixRounds >= 1 && rec.maxFixRounds <= 20) {
    out.maxFixRounds = rec.maxFixRounds;
  }
  return out;
}

export function normalizeDispatchMachine(host?: string | null): string {
  const alias = host?.trim() ?? "";
  return !alias || /^(auto|local)$/i.test(alias) ? "local" : alias;
}

function matchRemoteMachine(host: string, herdrMachines: string[]): string | undefined {
  if (host === "local") return undefined;
  return herdrMachines.find((machine) => machine.toLowerCase() === host.toLowerCase());
}

export function resolveDispatchMachine(
  herdrFlow: HerdrFlowDispatchParams,
  _executor: PipelineExecutorOption,
  herdrMachines: string[],
): string {
  const host = normalizeDispatchMachine(herdrFlow.host);
  return matchRemoteMachine(host, herdrMachines) ?? host;
}

export function listScheduledDirectDispatches(taskPlanning: TaskPlanningStore) {
  return taskPlanning.listTasks({ includeSubtasks: true }).flatMap((task) => {
    if (isCompletedFinishStatus(task.status) || isArchivedTaskStatus(task.status) || task.status === "failed") return [];
    const dispatch = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
    if (!dispatch || (dispatch.status !== "queued" && dispatch.status !== "running" && dispatch.status !== "dispatched")) return [];
    const machine = normalizeDispatchMachine(dispatch.queueHost ?? dispatch.herdrFlowParams?.host);
    return [{ task, dispatch, machine }];
  });
}

function normalizeDeliveryPolicyInput(
  herdrFlow: HerdrFlowDispatchParams,
  policy?: Partial<EffectiveDeliveryPolicy> | Partial<DirectDispatchRepoPolicy> | null,
): EffectiveDeliveryPolicy {
  const raw = (policy ?? {}) as Partial<EffectiveDeliveryPolicy>;
  const taskCloseout: HerdrCloseoutMode = herdrFlow.closeout ?? "auto";
  let closeoutMode: DeliveryCloseoutMode =
    raw.closeoutMode ??
    (raw.protectedRepo ? "open_pr" : raw.autoPush ? "auto_merge_push" : "manual");
  let source: EffectiveDeliveryPolicy["source"] = raw.source ?? "global";

  if (taskCloseout !== "auto") {
    if (taskCloseout === "plan_only") closeoutMode = "manual";
    else if (taskCloseout === "auto_push") closeoutMode = "auto_merge_push";
    else if (taskCloseout === "open_pr") closeoutMode = "open_pr";
    else if (taskCloseout === "auto_merge") closeoutMode = "auto_merge";
    source = "task";
  }

  const protectedRepo = closeoutMode === "open_pr" || (source !== "task" && Boolean(raw.protectedRepo));
  const autoPush = closeoutMode === "auto_merge_push" || (closeoutMode !== "manual" && Boolean(raw.autoPush));

  return {
    closeoutMode,
    qualityGate: raw.qualityGate ?? "verify_and_audit",
    protectedRepo,
    autoPush,
    defaultHost: raw.defaultHost ?? "auto",
    defaultVerifyCommand: raw.defaultVerifyCommand ?? null,
    autoSyncFinish: raw.autoSyncFinish ?? true,
    autoFallbackApply: raw.autoFallbackApply ?? true,
    fallbackAuditOnError: raw.fallbackAuditOnError ?? true,
    autoCleanupHerdrTab: raw.autoCleanupHerdrTab ?? true,
    source,
  };
}

/** Asset-registered verify commands are the only authority for auto merge. */
export function downgradeCloseoutWithoutVerify<T extends { closeoutMode: string; protectedRepo: boolean; autoPush: boolean }>(
  policy: T,
  registeredCommand: string,
): T {
  if (registeredCommand.trim()) return policy;
  if (policy.closeoutMode !== "auto_merge" && policy.closeoutMode !== "auto_merge_push") return policy;
  return {
    ...policy,
    closeoutMode: policy.protectedRepo ? "open_pr" : "manual",
    autoPush: false,
  };
}

export function extractPendingCloseoutRunId(screen: string): string | null {
  if (!screen) return null;
  const cleaned = cleanAnsi(screen);
  const planHint =
    /plan_only\s*:\s*true|status\s*:\s*plan_ready|仅计划|未自动提交|回复授权|确认落盘|执行提交|awaiting_closeout|DELIVERY\s*\[(?:needs_human|pending)\]|needs_human|待人工审批|需要人工确认/i;
  const hasPlanHint = planHint.test(cleaned);
  let lastDeliveredIdx = -1;
  const deliveredRe = /DELIVERY\s*\[delivered\]/gi;
  let m: RegExpExecArray | null;
  while ((m = deliveredRe.exec(cleaned)) !== null) {
    lastDeliveredIdx = m.index;
  }

  // Look for an explicit hflow deliver command waiting for --approve / --resume / --plan
  const deliverActionHint =
    /hflow\s+(?:-C\s+\S+\s+)?deliver\s+--run\s+(run-[a-zA-Z0-9_-]+)(?:[^\r\n]*\s(?:--approve|--resume|--plan)\b)/g;
  let lastDeliverAction: string | null = null;
  let lastDeliverActionEnd = -1;
  while ((m = deliverActionHint.exec(cleaned)) !== null) {
    if (m[1]) {
      lastDeliverAction = m[1];
      lastDeliverActionEnd = m.index + m[0].length;
    }
  }
  if (lastDeliverAction && lastDeliveredIdx <= lastDeliverActionEnd) {
    return lastDeliverAction;
  }

  // Look for an explicit hflow closeout plan waiting for --apply
  const applyHint = /hflow\s+(?:-C\s+\S+\s+)?closeout\s+--run\s+(run-[a-zA-Z0-9_-]+)(?:\s+--[a-z-]+)*\s+--apply\b/g;
  let lastMatch: string | null = null;
  let lastMatchEnd = -1;
  while ((m = applyHint.exec(cleaned)) !== null) {
    if (m[1]) {
      lastMatch = m[1];
      lastMatchEnd = m.index + m[0].length;
    }
  }
  if (lastMatch && hasPlanHint && lastDeliveredIdx <= lastMatchEnd) {
    return lastMatch;
  }
  if (hasPlanHint) {
    const anyRun = /hflow\s+(?:-C\s+\S+\s+)?(?:closeout|deliver)\s+--run\s+(run-[a-zA-Z0-9_-]+)/g;
    lastMatch = null;
    lastMatchEnd = -1;
    while ((m = anyRun.exec(cleaned)) !== null) {
      if (m[1]) {
        lastMatch = m[1];
        lastMatchEnd = m.index + m[0].length;
      }
    }
    if (lastMatch && lastDeliveredIdx <= lastMatchEnd) {
      return lastMatch;
    }
  }
  return null;
}

export function extractPrUrlFromText(text: string): string | null {
  if (!text) return null;
  const cleaned = cleanAnsi(text);
  const m = /https?:\/\/(?:github\.com|gitlab\.com|gitee\.com)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:pull|pulls|-\/merge_requests)\/\d+/i.exec(cleaned);
  return m?.[0] ?? null;
}

export function extractHcStatusState(status: unknown): string | undefined {
  if (typeof status === "string") {
    const trimmed = status.trim();
    return trimmed || undefined;
  }
  if (status && typeof status === "object" && !Array.isArray(status)) {
    const state = (status as { state?: unknown }).state;
    if (typeof state === "string" && state.trim()) return state.trim();
  }
  return undefined;
}

function stripCompactionSummaryBlocks(text: string): string {
  // Remove complete <summary>...</summary> blocks produced by Claude Code / agent auto-compaction.
  let out = text.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, "\n");
  // If the opening <summary> scrolled out of the terminal buffer, drop everything up to the closing </summary>.
  const lastClose = out.toLowerCase().lastIndexOf("</summary>");
  if (lastClose !== -1) {
    out = out.slice(lastClose + "</summary>".length);
  }
  return out;
}

function isPromptOrPolicyEchoLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/DELIVERY\s*\[(?:needs_human|pending)\]|UI\s+VERIFY\s+BLOCKED|UI\s+verification\s+blocked/i.test(trimmed)) {
    return false;
  }
  if (
    /\$OPC_CALLBACK_URL|OPC_CALLBACK_TOKEN|"event"\s*:\s*"(?:verify_failed|audit_failed|failed)"|##\s*(?:正确性质量门禁|收尾与合并授权|状态回传反钩子|执行要求)/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (
    /遇阻断缺陷、验收失败或冲突|存在阻断缺陷或合并冲突|验收失败严禁合并|硬验收未过前禁止合并|异构独立审计必须为\s*PASS\s*才能自动收尾|若验收不通过、存在阻断缺陷/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^(?:\d+[.、)]\s*|[-*•]\s*)(?:执行约束|合并前必须|当前策略为|如使用\s*`?herdr-flow`?)/.test(trimmed)) {
    return true;
  }
  return false;
}

export function detectTerminalScreenOutcome(screen: string): { kind: "failed" | "blocked" | "completed" | "unknown"; summary: string | null } {
  const cleaned = cleanAnsi(screen).trim();
  if (!cleaned) return { kind: "unknown", summary: null };
  if (detectWorkspaceTrustPrompt(cleaned)) {
    return {
      kind: "blocked",
      summary: "检测到目录首次信任弹窗（Quick safety check），请切到该 Herdr Tab 确认，或重新派发以启用该 Coding Agent 的官方免弹窗适配",
    };
  }
  const withoutCompaction = stripCompactionSummaryBlocks(cleaned);
  const tailLines = withoutCompaction
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !/^[─━═\-_>❯›$⏵?]+$/.test(l) &&
        !/bypass permissions|shift\+tab to cycle|for shortcuts/i.test(l) &&
        !isPromptOrPolicyEchoLine(l),
    )
    .slice(-30);
  const tail = tailLines.join("\n");
  if (!tail) return { kind: "unknown", summary: null };
  const failLine = [...tailLines]
    .reverse()
    .find((l) => {
      if (/UI\s+VERIFY\s+BLOCKED|UI\s+verification\s+blocked/i.test(l)) return true;
      if (/DELIVERY\s*\[(?:needs_human|pending)\]/i.test(l)) return false;
      return /(?:仍未通过验收|未通过验收|验收失败|typecheck\s*失败|failed\s*回调尚未发送|测试失败|构建失败|存在阻断|合并冲突|verify_failed)/i.test(
        l,
      );
    });
  if (failLine) {
    return { kind: "failed", summary: failLine.slice(0, 220) };
  }
  const blockedLine = [...tailLines]
    .reverse()
    .find((l) => /(?:DELIVERY\s*\[(?:needs_human|pending)\]|需要人工确认|等待授权|已阻塞|blocked\s*待处理)/i.test(l));
  if (blockedLine) {
    return { kind: "blocked", summary: blockedLine.slice(0, 220) };
  }
  const doneLine = [...tailLines]
    .reverse()
    .find((l) => /(?:已自动合并|已落盘合并|已提交合并|closeout\s+applied|全部验收通过并已收尾)/i.test(l));
  if (doneLine) {
    return { kind: "completed", summary: doneLine.slice(0, 220) };
  }
  return { kind: "unknown", summary: null };
}

export function isTerminalIdleOrDone(
  rawState: string,
  status: DirectHerdrDispatchRecord["status"],
  screen: string,
): boolean {
  if (status === "done" || status === "stopped" || status === "failed" || status === "blocked") return true;
  if (/^(?:finished|idle)\/|\/(?:done|idle|error|failed|blocked)$/i.test(rawState)) return true;
  const cleaned = cleanAnsi(screen).trimEnd();
  if (!cleaned) return false;
  if (detectWorkspaceTrustPrompt(cleaned)) return true;
  const lines = cleaned.split(/\r?\n/).slice(-6).map((l) => l.trim());
  const tailJoined = lines.join("\n");
  if (
    /请回复授权|回复“执行提交”|回复"执行提交"|plan_only:\s*true|status:\s*plan_ready|DELIVERY\s*\[(?:needs_human|pending)\]|UI\s+VERIFY\s+BLOCKED|UI\s+verification\s+blocked/i.test(
      tailJoined,
    )
  ) {
    return true;
  }
  const lastNonEmpty = [...lines].reverse().find((l) => l.length > 0) ?? "";
  return /^[>❯›$]\s*$/.test(lastNonEmpty);
}

export interface PromptCallbackContext {
  channel: "herdr_coding_agent" | "agent_home_bot";
  url: string;
  token?: string;
}

export function hashCallbackToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function verifyCallbackToken(supplied: string, storedHash: string | null | undefined): boolean {
  if (!supplied.trim() || !storedHash?.trim()) return false;
  const computed = Buffer.from(hashCallbackToken(supplied.trim()), "hex");
  const expected = Buffer.from(storedHash.trim(), "hex");
  if (computed.length !== expected.length || computed.length === 0) return false;
  return timingSafeEqual(computed, expected);
}

function capabilityFailureDelivery(delivery: DirectDispatchDeliveryInfo | null | undefined, reason: string): DirectDispatchDeliveryInfo {
  return {
    ...delivery,
    state: "verify_failed",
    phase: CAPABILITY_EVAL_DEGRADED,
    verifyPassed: false,
    summary: reason,
    checkedAt: nowIso(),
  };
}

export function buildHerdrTaskPrompt(
  task: Pick<PlanningTask, "id" | "project" | "title" | "description" | "verifyCommand" | "classification" | "externalSession"> &
    Partial<Pick<PlanningTask, "prUrl">>,
  repoPath: string,
  herdrFlow: HerdrFlowDispatchParams,
  designDocPath?: string | null,
  repoPolicy?: Partial<EffectiveDeliveryPolicy> | Partial<DirectDispatchRepoPolicy> | null,
  callbackContext?: PromptCallbackContext | null,
): string {
  const policy = normalizeDeliveryPolicyInput(herdrFlow, repoPolicy);
  const lines: string[] = [];
  lines.push(`请完成以下开发任务（任务 ID：${task.id}）：`);
  lines.push("");
  lines.push(`## 任务目标`);
  lines.push(`- 标题：${task.title}`);
  if (task.project) lines.push(`- 项目：${task.project}`);
  if (repoPath) lines.push(`- 工作目录：${repoPath}`);
  if (task.description?.trim()) {
    lines.push("");
    lines.push(`## 需求说明`);
    lines.push(task.description.trim());
  }
  if (designDocPath?.trim()) {
    lines.push("");
    lines.push(`## 已确认设计文档`);
    lines.push(`请先阅读并遵循：${designDocPath.trim()}`);
  }

  const flowHints: string[] = [];
  if (herdrFlow.mode && herdrFlow.mode !== "auto") flowHints.push(`队形（mode）：\`${herdrFlow.mode}\``);
  if (herdrFlow.isolation && herdrFlow.isolation !== "auto") flowHints.push(`隔离（isolation）：\`${herdrFlow.isolation}\``);
  if (herdrFlow.host && herdrFlow.host !== "auto") flowHints.push(`目标主机（host）：\`${herdrFlow.host}\``);
  const verifyCmd =
    herdrFlow.verify?.trim() || task.verifyCommand?.trim() || policy.defaultVerifyCommand?.trim() || "";
  if (verifyCmd) flowHints.push(`验收命令（verify）：\`${verifyCmd}\``);
  if (herdrFlow.paths?.trim()) flowHints.push(`允许/关注路径（paths）：\`${herdrFlow.paths.trim()}\``);
  if (herdrFlow.skipAudit || policy.qualityGate === "verify_only") {
    flowHints.push(`审计（skip-audit）：硬验收全绿 + Diff 核查通过即可放行`);
  }
  if (herdrFlow.maxFixRounds) flowHints.push(`最大返修轮次：${herdrFlow.maxFixRounds}`);

  lines.push("");
  lines.push("## 执行要求");
  if (flowHints.length > 0) {
    lines.push("请结合 `herdr-flow` 按以下指定参数推进（其余未指定参数按默认/自动策略处理）：");
    for (const hint of flowHints) lines.push(`- ${hint}`);
  } else {
    lines.push("请直接在目标目录推进：简单局部改动可直接完成；多模块/复杂任务可按需使用 `herdr-flow` 协同。");
  }
  lines.push(
    `- 如使用 \`herdr-flow\` v3：请在 spec 中写入 \`"task_id": "${task.id}"\`，拿到 \`run_id\` 后尽快回调 \`{"event":"started","runId":"<run_id>"}\` 绑定运行账本。`,
  );

  lines.push("");
  lines.push("## 正确性质量门禁（合并前提）");
  if (policy.qualityGate === "verify_and_audit" && !herdrFlow.skipAudit) {
    lines.push("- **双把关模式（硬验收 + 异构审计）**：合并前必须同时满足：");
    lines.push(
      verifyCmd
        ? `  1. 跑通硬验收命令 \`${verifyCmd}\`（以及仓库对应的类型检查/单测），退出码必须为 0；`
        : "  1. 跑通仓库对应的类型检查、单元测试与构建，确认 0 报错；",
    );
    lines.push(
      policy.fallbackAuditOnError
        ? "  2. 完成至少 1 路异构模型独立审计（`PASS`）；若某个审计 Runner 遇到 502 / 限流 / 网络异常，请立刻换 `hflow doctor` 健康池中的另一异构模型补审，不要因单模型外部故障放弃自动收尾或跳过审计；"
        : "  2. 完成异构模型独立审计（`PASS`），核对无越界改动与合并冲突；",
    );
    lines.push("  3. 若硬验收未通过、存在阻断缺陷或合并冲突，**严禁提交或合并**，保留现场并回报具体失败原因。");
  } else {
    lines.push(
      verifyCmd
        ? `- **硬验收放行模式**：必须跑通 \`${verifyCmd}\`（退出码 0）且核对 \`git diff\` 无越界改动或冲突，才允许提交合并；硬验收未过前禁止合并。`
        : "- **硬验收放行模式**：必须跑通仓库类型检查、单测与构建且核对 `git diff` 无越界改动或冲突，才允许提交合并；硬验收未过前禁止合并。",
    );
  }

  const isPpengTarget = isPpengAgentCoreTarget(ppengTaskTarget(task, repoPath));
  if (isPpengTarget) {
    lines.push("", buildPpengCapabilityPromptBlock());
  }

  lines.push("");
  lines.push("## 收尾与合并授权（OPC OS 策略中心已配置）");
  if (policy.closeoutMode === "manual") {
    lines.push("- 当前策略为 **人工确认（`plan_only`）**：门禁通过后仅执行 `hflow closeout --run \"$R\"` 生成收尾计划，不要自动提交、合并或推送，等待人工确认；如使用 `herdr-flow` v3 请优先执行 `hflow deliver --run \"$R\" --plan`。");
  } else if (isPpengTarget && policy.closeoutMode !== "open_pr" && !policy.protectedRepo) {
    lines.push("- 当前仓库受 **ppeng-agent-core 服务端能力不降级硬门禁** 保护：请在独立特性分支提交清洁代码（或仅执行 `hflow closeout --run \"$R\"` / `hflow deliver --run \"$R\" --plan` 出计划），**严禁自行执行 `git merge`、`git push`、`hflow closeout --apply` 或 `hflow deliver` 合入主分支**；完成后回调 `event: \"awaiting_closeout\"`，由 OPC OS 服务端复核能力评估不降级后再执行合并。");
  } else if (policy.closeoutMode === "open_pr" || policy.protectedRepo) {
    lines.push("- 当前仓库为 **受保护仓（提 PR）**：门禁全部通过后，已获用户预先授权在独立分支规范 `git commit`、推送分支并创建 Pull Request（`gh pr create`），如使用 `herdr-flow` v3 请在 spec 中配置 `\"closeoutPolicy\": { \"mode\": \"open_pr\", \"protectedRepo\": true }`（或加 `--protected`）并执行 `hflow closeout --run \"$R\" --protected --apply`（v3 优先使用 `hflow deliver --run \"$R\"` 按受保护仓规则提 PR），清理临时 worktree/子终端后汇报 PR 链接；不要直接合并主分支。");
  } else {
    const pushFlag = policy.autoPush || policy.closeoutMode === "auto_merge_push";
    lines.push(
      "- 本次由 OPC OS 派发，**已获用户在策略中心预先授权自动收尾落盘（满足 `AGENTS.md` 第 4 条的显式授权要求，不要停在 `plan_only` 等二次确认）**：当上述质量门禁全部通过且无冲突时，请直接完成代码提交、合并与清场：",
    );
    lines.push(
      pushFlag
        ? '  - 如使用 `herdr-flow` v3：在 spec JSON 中写入 `"closeoutPolicy": { "mode": "auto_merge", "protectedRepo": false, "autoPush": true }`（或命令行附加 `--auto-closeout --auto-push`），核对计划无冲突后优先使用 `hflow deliver --run "$R"`（或直接执行 `hflow closeout --run "$R" --apply --auto-push`）落盘提交/合并、推送并清场；'
        : '  - 如使用 `herdr-flow` v3：在 spec JSON 中写入 `"closeoutPolicy": { "mode": "auto_merge", "protectedRepo": false, "autoPush": false }`（或命令行附加 `--auto-closeout`），核对计划无冲突后优先使用 `hflow deliver --run "$R"`（或直接执行 `hflow closeout --run "$R" --apply`）落盘提交/合并并清场；',
    );
    lines.push("  - 如新建了特性分支开发：验收通过后必须切回基准主分支（如 `main`）执行 `git merge --no-edit <特性分支>` 并删除已合入的临时分支/worktree，不要把工作区留在未合并的临时分支上；");
    lines.push(
      pushFlag
        ? "  - 合并提交完成后请同步执行 `git push` 推送至远端，最后汇报最终 commit SHA、清理结果与验收结论。"
        : "  - 默认仅提交合并到本地目标主分支，不自动 `git push`，最后汇报最终 commit SHA、清理结果与验收结论。",
    );
  }

  if (callbackContext?.url) {
    lines.push("");
    lines.push("## 状态回传反钩子（完成后必须执行）");
    if (callbackContext.channel === "herdr_coding_agent") {
      lines.push(
        "当前终端环境已自动注入 `$OPC_CALLBACK_URL` 与 `$OPC_CALLBACK_TOKEN`（仅限本任务回传），请务必在结束节点执行对应命令，OPC OS 看板会立即更新状态：",
      );
      lines.push(
        '- 启动 `herdr-flow` v3 拿到 `run_id` 后（推荐第一时间绑定）：`curl -fsS --noproxy \'*\' -X POST "$OPC_CALLBACK_URL" -H "Authorization: Bearer $OPC_CALLBACK_TOKEN" -H "Content-Type: application/json" -d \'{"event":"started","runId":"<run_id>","summary":"已启动 hflow v3 run"}\'`',
      );
      lines.push(
        '- 合并/提交完成后（**必调**）：`curl -fsS --noproxy \'*\' -X POST "$OPC_CALLBACK_URL" -H "Authorization: Bearer $OPC_CALLBACK_TOKEN" -H "Content-Type: application/json" -d \'{"event":"merged","commitSha":"<sha>","branch":"<branch>","verifyPassed":true,"auditVerdict":"PASS","summary":"<一句话总结>"}\'`',
      );
      lines.push(
        '- 受保护仓创建 PR 后：`curl -fsS --noproxy \'*\' -X POST "$OPC_CALLBACK_URL" -H "Authorization: Bearer $OPC_CALLBACK_TOKEN" -H "Content-Type: application/json" -d \'{"event":"pr_open","prUrl":"<pr_url>","branch":"<branch>","summary":"<总结>"}\'`',
      );
      lines.push(
        '- 停在 `plan_only` / 需确认：`curl -fsS --noproxy \'*\' -X POST "$OPC_CALLBACK_URL" -H "Authorization: Bearer $OPC_CALLBACK_TOKEN" -H "Content-Type: application/json" -d \'{"event":"awaiting_closeout","runId":"<run_id>","summary":"<原因>"}\'`',
      );
      lines.push(
        '- 非代码任务完成或验收失败：分别传 `"event":"completed"` 或 `"event":"failed"` 与 `"summary"`。',
      );
    } else if (callbackContext.token) {
      lines.push(
        `完成后请向 OPC OS 回传最终状态（URL：\`${callbackContext.url}\`，Header：\`Authorization: Bearer ${callbackContext.token}\`），JSON 体示例：\`{"event":"completed","commitSha":"<sha或空>","prUrl":"<可选>","verifyPassed":true,"summary":"<一句话总结>"}\`（已合并用 \`merged\`，开 PR 用 \`pr_open\`，失败用 \`failed\`）。`,
      );
    }
  }
  return lines.join("\n");
}

function cleanAnsi(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "");
}

function mapHcState(
  state: string | undefined,
  status: unknown,
  exitCode: number | null | undefined,
  turn?: number | null,
): DirectHerdrDispatchRecord["status"] {
  if (state === "finished") {
    return exitCode && exitCode !== 0 ? "failed" : "done";
  }
  const statusState = extractHcStatusState(status)?.toLowerCase();
  if (statusState === "blocked") return "blocked";
  if (statusState === "error" || statusState === "failed") return "failed";
  if (statusState === "done") return "done";
  if (statusState === "idle" && typeof turn === "number" && turn > 0) return "done";
  return "running";
}

function mapBotTaskStatus(status: string): DirectHerdrDispatchRecord["status"] {
  const s = status.toLowerCase();
  if (s === "completed" || s === "done" || s === "succeeded") return "done";
  if (s === "failed" || s === "error" || s === "cancelled" || s === "canceled" || s === "expired" || s === "rejected") return "failed";
  if (s === "waiting_approval" || s === "blocked") return "blocked";
  return "running";
}

const SHA_RE = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i;
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const VERIFY_TIMEOUT_MS = 120_000;
const CLOSEOUT_TIMEOUT_MS = 90_000;
const PR_CHECK_INTERVAL_MS = 60_000;
const MAX_CALLBACK_EVENTS = 20;

interface GitSnapshot {
  isRepo: boolean;
  headSha: string | null;
  branch: string | null;
  commitSubject: string | null;
  dirtyFiles: string[];
}

function workspaceHistory(task: PlanningTask, next: DirectHerdrDispatchRecord) {
  const { directDispatch: prior, previousWorkspaces } = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
  if (prior?.channel !== "herdr_coding_agent" || !prior.herdrTerminal || herdrWorkspaceKey(prior) === herdrWorkspaceKey(next)) {
    return previousWorkspaces;
  }
  const entry: PastHerdrWorkspace = {
    dispatchedAt: prior.dispatchedAt, executorName: prior.executorName, repoPath: prior.repoPath,
    herdrSpaceName: prior.herdrSpaceName, herdrTerminal: prior.herdrTerminal, status: prior.status,
    lastScreen: prior.lastScreen?.slice(-2000),
  };
  return [entry, ...(previousWorkspaces ?? [])].slice(0, 10);
}

export class HerdrDirectDispatchService {
  private scanCache: { at: number; result: ExecutorScanResult } | null = null;
  private scanInflight: Promise<ExecutorScanResult> | null = null;
  private readonly applyingTasks = new Set<string>();
  private readonly attemptedFallbackRuns = new Set<string>();
  private readonly lastPrCheckAt = new Map<string, number>();
  private readonly scheduledTabCleanups = new Set<string>();
  private readonly sendingFollowups = new Set<string>();
  private readonly closingTabs = new Map<string, Promise<{ ok: true } & CloseHerdrTabResult>>();
  private readonly dispatchingTasks = new Map<string, Promise<DirectDispatchResult>>();
  private readonly launchReservations = new Map<string, { machine: string; repoPath: string }>();
  private drainingQueue: Promise<DispatchQueueResult> | null = null;
  private drainRequested = false;

  constructor(private readonly deps: DirectDispatchDeps) {}

  readWorkspaces() {
    const env = this.enrichedEnv();
    return readHerdrWorkspaces(this.exec(), this.herdrAppBinary(env.PATH ?? ""), this.hcBinary(env.PATH ?? ""), env);
  }

  private requireWorkspace(taskId: string, key: string) {
    const task = this.deps.taskPlanning.getTask(taskId);
    const dispatch = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
    if (!dispatch || dispatch.channel !== "herdr_coding_agent" || herdrWorkspaceKey(dispatch) !== key) {
      throw new ApiError(409, "workspace_changed", "任务的工作区已经变化，请刷新后重试。");
    }
    return dispatch;
  }

  async focusWorkspace(taskId: string, key: string) {
    const dispatch = this.requireWorkspace(taskId, key);
    const lookup = await this.readWorkspaces();
    this.requireWorkspace(taskId, key);
    const presence = lookup(taskId, dispatch);
    const env = this.enrichedEnv();
    const app = this.herdrAppBinary(env.PATH ?? "");
    if (presence.tab === "open" && dispatch.herdrTerminal) {
      try {
        await this.exec()(app, ["do", "agent.focus", "--terminal", dispatch.herdrTerminal], { timeout: 3000, env });
      } catch {
        await this.exec()(app, ["do", "pane.focus", "--terminal", dispatch.herdrTerminal], { timeout: 3000, env });
      }
    } else if (presence.spaceId) {
      await this.exec()(app, ["do", "space.select", "--id", presence.spaceId], { timeout: 3000, env });
    } else {
      throw new ApiError(409, "workspace_unavailable", presence.tab === "unknown" ? "暂时无法读取 Herdr 桌面。" : "原工作区已关闭，可为任务开启新工作区。");
    }
    return { ok: true };
  }

  private callbackUrlForTask(taskId: string): string {
    const base =
      this.deps.callbackBaseUrl?.trim() ||
      process.env.OPC_PUBLIC_URL?.trim() ||
      `http://127.0.0.1:${process.env.PORT ?? 8791}`;
    return `${base.replace(/\/+$/, "")}/api/opc/pipeline-hooks/tasks/${encodeURIComponent(taskId)}/callback`;
  }

  private exec(): DirectExecFn {
    return (
      this.deps.execFn ??
      ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: "utf8" }))
    );
  }

  private enrichedEnv(): NodeJS.ProcessEnv {
    const path = buildEnrichedPath(process.env.PATH ?? "");
    return { ...process.env, PATH: path };
  }

  private hcBinary(enrichedPath: string): string {
    return resolveHerdrBinary(
      this.deps.hcBin ?? process.env.HC_BIN,
      "hc",
      join(homedir(), ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"),
      enrichedPath,
    );
  }

  private hflowBinary(enrichedPath: string): string {
    return resolveHerdrBinary(
      this.deps.hflowBin ?? process.env.HFLOW_BIN,
      "hflow",
      join(homedir(), ".local", "bin", "hflow"),
      enrichedPath,
    );
  }

  private herdrAppBinary(enrichedPath: string): string {
    return resolveHerdrBinary(
      this.deps.herdrAppBin ?? process.env.HERDR_APP_BIN,
      "herdr-app",
      "/Applications/Herdr.app/Contents/MacOS/Herdr",
      enrichedPath,
    );
  }

  private registeredVerify(
    task: Pick<PlanningTask, "project" | "verifyCommand">,
    flow?: HerdrFlowDispatchParams | null,
  ): { command: string; conflict: boolean } {
    const asset = this.deps.resolveAssetVerifyCommand?.(task.project)?.trim() ?? "";
    const taskVerify = task.verifyCommand?.trim() ?? "";
    const requested = flow?.verify?.trim() ?? "";
    const command = asset || taskVerify;
    const conflict = Boolean(
      (asset && taskVerify && asset !== taskVerify) ||
      (command && requested && requested !== command),
    );
    return { command, conflict };
  }

  private gatedDeliveryPolicy(
    task: Pick<PlanningTask, "project" | "verifyCommand">,
    herdrFlow: HerdrFlowDispatchParams,
    fallbackProtected = false,
  ): EffectiveDeliveryPolicy {
    const policy = this.resolveEffectivePolicy(task.project, herdrFlow, fallbackProtected);
    return downgradeCloseoutWithoutVerify(policy, this.registeredVerify(task, herdrFlow).command);
  }

  private resolveEffectivePolicy(
    project: string,
    herdrFlow: HerdrFlowDispatchParams,
    fallbackProtected = false,
  ): EffectiveDeliveryPolicy {
    if (this.deps.getDeliveryPolicy) {
      return this.deps.getDeliveryPolicy(project, herdrFlow.closeout ?? null);
    }
    const legacy = this.deps.getRepoPolicy?.(project) ?? {
      protectedRepo: fallbackProtected,
      autoPush: false,
      defaultHost: "auto",
    };
    return normalizeDeliveryPolicyInput(herdrFlow, legacy);
  }

  private async capabilityGateError(
    task: PlanningTask,
    direct: CapabilityDispatchRecord | null,
    opts?: Pick<EvaluatePpengGateOptions, "repoPath" | "targetSha" | "closeoutRunId" | "explicitCallbackVerdict"> & { prUrl?: string | null },
  ): Promise<ApiError | null> {
    const repoPath = opts?.repoPath ?? (direct?.repoPath || this.resolveTaskRepoPath(task));
    const prUrl = opts?.prUrl ?? direct?.delivery?.prUrl ??
      extractTaskPipelineMetadata(task.metadata, task.sourceRef).execution?.closeout?.prUrl;
    const target = ppengTaskTarget(task, repoPath, prUrl);
    if (!isPpengAgentCoreTarget(target)) return null;

    const explicitCallbackVerdict = [
      opts?.explicitCallbackVerdict,
      direct?.capabilityEvalVerdict,
      direct?.delivery?.auditVerdict,
    ].find(isPpengDegradedVerdict);
    const reason = await checkPpengCapabilityGate({
      ...target,
      baseSha: direct?.baseSha ?? direct?.delivery?.baseSha,
      targetSha: opts?.targetSha,
      closeoutRunId: opts?.closeoutRunId,
      explicitCallbackVerdict,
    }, this.deps.evaluatePpengGate);

    return reason === null ? null : new ApiError(422, CAPABILITY_EVAL_DEGRADED, reason);
  }

  private refreshDeliverySnapshot<T extends CapabilityDispatchRecord | null>(
    task: PlanningTask,
    dispatch: T,
  ): { task: ReturnType<TaskPlanningStore["getTask"]>; direct: T; failure: ApiError | null } {
    const current = this.deps.taskPlanning.getTask(task.id);
    const pipe = extractTaskPipelineMetadata(current.metadata, current.sourceRef);
    const currentDirect = pipe.directDispatch as CapabilityDispatchRecord | null;
    if (dispatch ? !this.isSameDispatch(dispatch, currentDirect) ||
        currentDirect.repoPath !== dispatch.repoPath || currentDirect.baseSha !== dispatch.baseSha ||
        currentDirect.baseBranch !== dispatch.baseBranch || currentDirect.botTaskId !== dispatch.botTaskId ||
        (currentDirect.status === "stopped" && dispatch.status !== "stopped") : currentDirect) {
      throw new ApiError(409, "dispatch_inactive", "执行已停止或被替换");
    }

    const previous = dispatch?.delivery;
    const delivery = currentDirect?.delivery;
    const verdict = currentDirect?.capabilityEvalVerdict;
    const previousQa = extractTaskPipelineMetadata(task.metadata, task.sourceRef).execution?.qa;
    const qa = pipe.execution?.qa;
    const degradation = (isPpengDegradedVerdict(verdict) && verdict !== dispatch?.capabilityEvalVerdict) ||
      (isPpengDegradedVerdict(delivery?.auditVerdict) && delivery?.auditVerdict !== previous?.auditVerdict) ||
      (isPpengDegradedVerdict(qa?.lastVerdict) && qa?.lastVerdict !== previousQa?.lastVerdict) ||
      (delivery?.phase === CAPABILITY_EVAL_DEGRADED && previous?.phase !== CAPABILITY_EVAL_DEGRADED);
    const verifyFailed = (delivery?.state === "verify_failed" || delivery?.verifyPassed === false) &&
      (delivery.state !== previous?.state || delivery.verifyPassed !== previous?.verifyPassed || delivery.checkedAt !== previous?.checkedAt);
    const qaFailed = qa?.verifyPassed === false && (previousQa?.verifyPassed !== false || qa.updatedAt !== previousQa.updatedAt);
    let failure: ApiError | null = null;
    if (degradation || verifyFailed || qaFailed) {
      const code = degradation || delivery?.phase === CAPABILITY_EVAL_DEGRADED ? CAPABILITY_EVAL_DEGRADED : "verify_failed";
      failure = new ApiError(422, code, delivery?.summary ?? qa?.lastSummary ?? "等待验收期间收到新的失败回执");
    } else if (current.project !== task.project || current.prUrl !== task.prUrl ||
      (isArchivedTaskStatus(current.status) && current.status !== task.status) ||
      delivery?.prUrl !== previous?.prUrl || delivery?.pendingRunId !== previous?.pendingRunId ||
      delivery?.headSha !== previous?.headSha || delivery?.commitSha !== previous?.commitSha) {
      throw new ApiError(409, "delivery_changed", "等待验收期间交付目标已变更，请重试");
    }
    return { task: current, direct: currentDirect as T, failure };
  }

  private persistCapabilityGateFailure(
    task: PlanningTask,
    direct: CapabilityDispatchRecord | null,
    error: ApiError,
  ): void {
    if (direct) {
      const delivery = capabilityFailureDelivery(direct.delivery, error.message);
      this.persistDirectDispatch(task, { ...direct, status: "failed", delivery, updatedAt: delivery.checkedAt });
    } else {
      const previous = extractTaskPipelineMetadata(task.metadata, task.sourceRef).execution?.closeout;
      this.persistDirectDispatch(task, null, undefined, {
        policy: previous?.policy ?? (task.prUrl ? "open_pr" : "auto_merge"),
        status: "failed",
        commitSha: previous?.commitSha ?? null,
        targetBranch: previous?.targetBranch ?? null,
        workBranch: previous?.workBranch ?? null,
        prUrl: task.prUrl ?? previous?.prUrl ?? null,
        cleanedWorktrees: previous?.cleanedWorktrees ?? false,
        cleanedBranches: previous?.cleanedBranches ?? false,
        cleanedTempDirs: previous?.cleanedTempDirs ?? false,
        cleanedTerminals: previous?.cleanedTerminals ?? false,
        summary: error.message,
        completedAt: null,
      });
    }
  }

  private async inspectGitState(repoPath: string, requireWorktreeState = false): Promise<GitSnapshot> {
    if (!repoPath || !isAbsolute(repoPath) || !existsSync(repoPath)) {
      return { isRepo: false, headSha: null, branch: null, commitSubject: null, dirtyFiles: [] };
    }
    const env = this.enrichedEnv();
    try {
      const { stdout: headOut } = await this.exec()("git", ["-C", repoPath, "rev-parse", "HEAD"], { timeout: 3000, env });
      const headSha = headOut.trim();
      if (!(requireWorktreeState ? FULL_SHA_RE : SHA_RE).test(headSha)) {
        return { isRepo: false, headSha: null, branch: null, commitSubject: null, dirtyFiles: [] };
      }
      let branch: string | null = null;
      let commitSubject: string | null = null;
      let dirtyFiles: string[] = [];
      try {
        const { stdout: brOut } = await this.exec()("git", ["-C", repoPath, "branch", "--show-current"], { timeout: 3000, env });
        branch = brOut.trim() || null;
      } catch {
        // detached HEAD or mock
      }
      try {
        const { stdout: logOut } = await this.exec()(
          "git",
          ["-C", repoPath, "log", "-1", "--format=%H%x1f%s"],
          { timeout: 3000, env },
        );
        const parts = logOut.trim().split("\x1f");
        if (parts.length >= 2 && SHA_RE.test(parts[0] ?? "")) {
          commitSubject = parts.slice(1).join("\x1f").trim() || null;
        }
      } catch {
        // ignore
      }
      try {
        const { stdout: statusOut } = await this.exec()(
          "git",
          ["-C", repoPath, "status", "--porcelain=v1", ...(requireWorktreeState ? ["--untracked-files=all", "--ignore-submodules=none"] : [])],
          { timeout: 3000, env },
        );
        dirtyFiles = statusOut
          .split(/\r?\n/)
          .map((line) => line.trimEnd())
          .filter((line) => line.length >= 4 && /^[ MTADRCU?!]{2}\s/.test(line))
          .map((line) => line.slice(3).trim())
          .filter(Boolean);
      } catch {
        if (requireWorktreeState) return { isRepo: false, headSha: null, branch, commitSubject, dirtyFiles: [] };
      }
      return { isRepo: true, headSha, branch, commitSubject, dirtyFiles };
    } catch {
      return { isRepo: false, headSha: null, branch: null, commitSubject: null, dirtyFiles: [] };
    }
  }

  private resolveDefaultExecutorId(executors: PipelineExecutorOption[]): string | null {
    const configured = (this.deps.getDefaultExecutorId?.() ?? "").trim();
    if (configured && configured !== "auto") {
      const matched = executors.find(
        (e) => e.available && e.healthStatus !== "blocked" && (e.id === configured || e.command === configured),
      );
      if (matched) return matched.id;
      const matchedBlocked = executors.find(
        (e) => e.available && (e.id === configured || e.command === configured),
      );
      if (matchedBlocked) {
        const healthyFallback = executors.find((e) => e.kind === "coding_agent" && isHealthyExecutor(e));
        return healthyFallback?.id ?? matchedBlocked.id;
      }
    }
    const healthyCoding = executors.find((e) => e.kind === "coding_agent" && isHealthyExecutor(e));
    if (healthyCoding) return healthyCoding.id;
    const nonBlockedCoding = executors.find((e) => e.kind === "coding_agent" && isNonBlockedExecutor(e));
    if (nonBlockedCoding) return nonBlockedCoding.id;
    const codingAgent = executors.find((e) => e.kind === "coding_agent" && e.available);
    if (codingAgent) return codingAgent.id;
    const healthyAny = executors.find(isHealthyExecutor);
    if (healthyAny) return healthyAny.id;
    const anyAvailable = executors.find((e) => e.available);
    return anyAvailable?.id ?? executors[0]?.id ?? null;
  }

  private withResolvedDefault(result: ExecutorScanResult): ExecutorScanResult {
    const cloned = structuredClone(result);
    cloned.defaultExecutorId = this.resolveDefaultExecutorId(cloned.executors);
    return cloned;
  }

  async scanExecutors(forceRefresh = false): Promise<ExecutorScanResult> {
    const startScan = (refresh: boolean): Promise<ExecutorScanResult> => {
      if (!refresh && this.scanInflight) return this.scanInflight;
      const pending = this.performScan(refresh)
        .then((result) => {
          this.scanCache = { at: Date.now(), result };
          return result;
        })
        .finally(() => {
          if (this.scanInflight === pending) this.scanInflight = null;
        });
      this.scanInflight = pending;
      return pending;
    };
    if (!forceRefresh && this.scanCache) {
      if (Date.now() - this.scanCache.at >= EXECUTOR_CACHE_MS) {
        void startScan(false).catch(() => {});
      }
      return this.withResolvedDefault(this.scanCache.result);
    }
    const result = await startScan(forceRefresh);
    return this.withResolvedDefault(result);
  }

  private async performScan(forceRefresh = false): Promise<ExecutorScanResult> {
    const env = this.enrichedEnv();
    const enrichedPath = env.PATH ?? "";
    const which = this.deps.whichFn ?? ((cmd: string) => resolveExecutableInPath(cmd, enrichedPath));

    let modelStack: HflowModelStackSnapshot | null = null;
    if (this.deps.ledger) {
      try {
        modelStack = await this.deps.ledger.readModelStackSnapshot(forceRefresh);
      } catch {
        modelStack = null;
      }
    }

    const codingAgents: PipelineExecutorOption[] = [];
    for (const spec of KNOWN_CODING_AGENTS) {
      const binPath = which(spec.command);
      if (!binPath) continue;
      const slotInfo =
        this.deps.ledger && modelStack ? this.deps.ledger.pickSlotForCli(spec.command, modelStack) : null;
      codingAgents.push({
        id: spec.id,
        kind: "coding_agent",
        name: spec.name,
        command: spec.command,
        binPath,
        botId: null,
        description: spec.description,
        trustStrategy: spec.trustStrategy,
        launchMode: spec.launchMode,
        available: true,
        ...(slotInfo
          ? {
              slot: slotInfo.slot,
              modelId: slotInfo.effectiveModel || null,
              modelFamily: slotInfo.modelFamily || null,
              quotaBucket: slotInfo.quotaBucket || null,
              pinned: slotInfo.pinned,
              reliability: slotInfo.reliability,
              degraded: slotInfo.degraded,
              healthStatus: slotInfo.healthStatus,
              blockedReason:
                slotInfo.healthStatus === "blocked"
                  ? (slotInfo.reason ?? slotInfo.failureDomain ?? "blocked")
                  : (slotInfo.reason ?? null),
              extraArgs: Array.isArray(slotInfo.extraArgs) ? [...slotInfo.extraArgs] : [],
            }
          : {}),
      });
    }

    const [bots, herdrMachines] = await Promise.all([
      this.scanBots(),
      this.scanHerdrMachines(env, enrichedPath),
    ]);

    const executors = [...codingAgents, ...bots];
    const defaultExecutorId = this.resolveDefaultExecutorId(executors);

    return {
      executors,
      defaultExecutorId,
      herdrMachines,
      scannedAt: nowIso(),
    };
  }

  private async scanBots(): Promise<PipelineExecutorOption[]> {
    const client = this.deps.homeClient;
    if (!client) return [];
    try {
      const bots = await Promise.race([
        client.bots(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), BOT_SCAN_TIMEOUT_MS)),
      ]);
      return bots.map((b) => ({
        id: `bot:${b.id}`,
        kind: "bot" as const,
        name: `${b.name}（Bot）`,
        command: null,
        binPath: null,
        botId: b.id,
        description: "Agent Home 常驻 Bot，直接接收任务并执行",
        available: true,
      }));
    } catch {
      return [];
    }
  }

  private async scanHerdrMachines(env: NodeJS.ProcessEnv, enrichedPath: string): Promise<string[]> {
    const hc = this.hcBinary(enrichedPath);
    try {
      const { stdout } = await this.exec()(hc, ["machine", "ls"], {
        timeout: 2_000,
        maxBuffer: 256 * 1024,
        env,
      });
      const trimmedOut = stdout.trim();
      if (!trimmedOut) return [];
      try {
        const parsed = JSON.parse(trimmedOut) as { machines?: Array<{ name?: unknown; state?: unknown }> } | Array<{ name?: unknown; state?: unknown }>;
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.machines) ? parsed.machines : [];
        const names = list
          .filter((item) => typeof item?.name === "string" && item.name.trim() && String(item.state ?? "").toLowerCase() === "connected")
          .map((item) => (item.name as string).trim());
        if (names.length > 0) return [...new Set(names)];
      } catch {
        // fall back to plain table parsing
      }
      const names: string[] = [];
      for (const line of trimmedOut.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const m = /^([a-zA-Z0-9._-]+)\s+connected\b/i.exec(trimmed);
        if (m?.[1]) names.push(m[1]);
      }
      return [...new Set(names)];
    } catch {
      return [];
    }
  }

  resolveTaskRepoPath(task: PlanningTask, explicitCwd?: string | null): string {
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    let matched: string | undefined;
    try {
      matched = this.deps.resolveTaskRepo?.(task, null)?.repoPath?.trim();
    } catch {
      matched = undefined;
    }
    const candidates = [
      explicitCwd?.trim(),
      pipe.herdrFlow?.cwd?.trim(),
      matched,
      this.deps.resolveRepoPath?.(task.project)?.trim(),
    ].filter((v): v is string => Boolean(v));
    return candidates[0] ?? "";
  }

  private getTaskForTabCleanup(taskId: string): PlanningTask | null {
    try {
      return this.deps.taskPlanning.getTask(taskId);
    } catch (err) {
      if (err instanceof ApiError && err.code === "task_not_found") return null;
      throw err;
    }
  }

  private isSameDispatch(
    expected: DirectHerdrDispatchRecord,
    current: DirectHerdrDispatchRecord | null | undefined,
  ): current is DirectHerdrDispatchRecord {
    return Boolean(current && current.channel === expected.channel && current.dispatchedAt === expected.dispatchedAt &&
      current.callbackTokenHash === expected.callbackTokenHash && current.herdrTerminal === expected.herdrTerminal &&
      current.herdrTabId === expected.herdrTabId);
  }

  async closeTaskHerdrTab(
    taskId: string,
    opts?: { force?: boolean; delayMs?: number; expectedWorkspace?: string },
  ): Promise<{ ok: true } & CloseHerdrTabResult> {
    const noop: { ok: true } & CloseHerdrTabResult = { ok: true as const, killedTerminal: false, closedTab: false, resolvedTabId: null };
    const task = this.getTaskForTabCleanup(taskId);
    if (!task) return noop;
    const direct = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
    if (opts?.expectedWorkspace) this.requireWorkspace(taskId, opts.expectedWorkspace);
    if (opts?.expectedWorkspace && this.sendingFollowups.has(taskId)) throw new ApiError(409, "workspace_busy", "正在续接执行会话，请稍后重试。");
    if (!direct || direct.channel !== "herdr_coding_agent" || (!opts?.force && direct.herdrTabCleaned)) return noop;
    const delayMs = Math.max(0, opts?.delayMs ?? 0);
    if (delayMs > 0) {
      if (this.scheduledTabCleanups.has(taskId)) return noop;
      this.scheduledTabCleanups.add(taskId);
      setTimeout(() => {
        this.scheduledTabCleanups.delete(taskId);
        void (async () => {
          const fresh = this.getTaskForTabCleanup(taskId);
          if (!fresh) return;
          const current = extractTaskPipelineMetadata(fresh.metadata, fresh.sourceRef).directDispatch;
          if (this.isSameDispatch(direct, current)) await this.closeTaskHerdrTab(taskId, { force: opts?.force });
        })().catch((err) => console.warn(`Herdr tab cleanup failed for ${taskId}:`, err));
      }, delayMs).unref();
      return noop;
    }
    const existing = this.closingTabs.get(taskId);
    if (existing) return existing;
    const pending = (async () => {
      const env = this.enrichedEnv();
      const exec = this.exec();
      const herdrAppBin = this.herdrAppBinary(env.PATH ?? "");
      const terminal = direct.herdrTerminal?.trim();
      const before = (await this.readWorkspaces())(taskId, direct);
      if (!this.isSameDispatch(direct, extractTaskPipelineMetadata(this.deps.taskPlanning.getTask(taskId).metadata).directDispatch)) return noop;
      const discoveredChildren: string[] = [];
      for (const w of before.childWorkers ?? []) {
        const addr = w.address?.trim();
        if (addr && addr !== terminal) discoveredChildren.push(addr);
      }
      if (this.deps.ledger) {
        const resolvedRunId = this.deps.ledger.resolveRunForTask({
          taskId,
          herdrTerminal: direct.herdrTerminal,
          repoPath: direct.repoPath,
          dispatchedAt: direct.dispatchedAt,
          explicitRunId:
            before.activeRunId ?? direct.activeRunId ?? direct.delivery?.activeRunId ?? direct.delivery?.pendingRunId ?? null,
          liveTerminals: before.childWorkers,
        });
        if (resolvedRunId) {
          const ledgerRun = this.deps.ledger.readRunSummary(resolvedRunId);
          for (const attempt of ledgerRun?.attempts ?? []) {
            const addr = attempt.terminalId?.trim();
            if (addr && addr !== terminal) discoveredChildren.push(addr);
          }
        }
      }
      const childTerminals = Array.from(new Set(discoveredChildren));
      const hasLiveChildWorkers = (before.childWorkers ?? []).some((w) => w.state === "live");
      const alreadyGone = before.tab === "closed" && before.process === "ended" && !hasLiveChildWorkers;
      const childTerminalSet = new Set(childTerminals);
      const allowedTerminals = new Set<string>([...childTerminals, ...(terminal ? [terminal] : [])]);
      const checkedExec: DirectExecFn = async (file, args, options) => {
        if (args[0] === "kill" || args[0] === "rm" || args[0] === "do") {
          this.requireWorkspace(taskId, herdrWorkspaceKey(direct));
        }
        if (args[0] === "kill") {
          const targetTerm = args[1] ?? "";
          if (
            !childTerminalSet.has(targetTerm) &&
            (before.process === "ended" || (before.process === "unknown" && before.tab !== "open"))
          ) {
            throw new Error("Cannot identify an active task terminal");
          }
        }
        if (file === herdrAppBin && args[0] === "do" && args[1] === "tab.close") {
          // The helper can fall back to the explicit ID. Require a fresh layout
          // check just before each close attempt, including its fallback call.
          const { stdout } = await exec(herdrAppBin, ["ls"], { timeout: 2500, env });
          const layout = JSON.parse(stdout) as { spaces?: Array<{ tabs?: Array<{
            id?: string;
            terminals?: Array<{ terminal?: string }>;
          }> }> };
          const matches = (layout.spaces ?? []).flatMap((space) => space.tabs ?? [])
            .filter((tab) => tab.id?.trim() === args[3]);
          const panes = matches[0]?.terminals;
          if (
            matches.length !== 1 ||
            !Array.isArray(panes) ||
            !panes.every((pane) => {
              const addr = pane?.terminal?.trim();
              return Boolean(addr && ((terminal && addr === terminal) || allowedTerminals.has(addr)));
            })
          ) {
            throw new Error("Refusing to close a Herdr tab without a verified layout");
          }
        }
        return exec(file, args, options);
      };
      const result = alreadyGone ? noop : await closeHerdrTerminalAndTab({
        execFn: checkedExec,
        hcBin: this.hcBinary(env.PATH ?? ""),
        herdrAppBin,
        env,
        terminal: direct.herdrTerminal,
        tabId: direct.herdrTabId,
        childTerminals,
      });
      if (!alreadyGone && !result.killedTerminal && !result.closedTab && !(result.killedChildTerminals && result.killedChildTerminals.length > 0)) {
        const presence = (await this.readWorkspaces())(taskId, direct);
        const stillHasLiveChildren = (presence.childWorkers ?? []).some((w) => w.state === "live");
        if (presence.tab !== "closed" || presence.process !== "ended" || stillHasLiveChildren) {
          if (opts?.force) throw new ApiError(503, "workspace_close_unconfirmed", "Herdr 尚未确认关闭，请刷新工作区状态后重试。");
          return { ok: true as const, ...result };
        }
      }
      const fresh = this.getTaskForTabCleanup(taskId);
      if (fresh) {
        const pipe = extractTaskPipelineMetadata(fresh.metadata, fresh.sourceRef);
        const current = pipe.directDispatch;
        if (this.isSameDispatch(direct, current)) {
          const now = nowIso();
          const stopped = opts?.force && ["running", "dispatched", "blocked"].includes(direct.status) && current.status !== "done";
          this.persistDirectDispatch(fresh, { ...current, ...(stopped ? { status: "stopped", callbackTokenHash: null } as const : {}),
            herdrTabCleaned: true, herdrTabCleanedAt: now, updatedAt: now },
            undefined, pipe.execution?.closeout ? { ...pipe.execution.closeout, cleanedTerminals: true } : undefined);
        }
      }
      return { ok: true as const, ...result };
    })();
    this.closingTabs.set(taskId, pending);
    try {
      return await pending;
    } finally {
      if (this.closingTabs.get(taskId) === pending) this.closingTabs.delete(taskId);
    }
  }

  async dispatchTask(
    taskId: string,
    opts?: DirectDispatchOptions,
  ): Promise<DirectDispatchResult> {
    if (this.sendingFollowups.has(taskId) || this.applyingTasks.has(taskId)) throw new ApiError(409, "workspace_busy", "当前会话正在处理指令或交付，请稍后再开启工作区。");
    const inflight = this.dispatchingTasks.get(taskId);
    if (inflight) return inflight;
    const dispatch = this.dispatchTaskOnce(taskId, opts).finally(() => {
      this.dispatchingTasks.delete(taskId);
      this.launchReservations.delete(taskId);
    });
    this.dispatchingTasks.set(taskId, dispatch);
    if (opts?.queueOnly || !opts?.bypassQueue) {
      void dispatch.then((result) => {
        if (result.queued || result.dispatch.status !== "running") this.scheduleQueueDrain();
      }, () => {
        if (!opts?.queueOnly) this.scheduleQueueDrain();
      });
    }
    return dispatch;
  }

  private async dispatchTaskOnce(taskId: string, opts?: DirectDispatchOptions): Promise<DirectDispatchResult> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const emergency = task.type === "bug" && task.priority >= 9;
    const admission = this.deps.checkAdmission?.(task.project, { isEmergencyBug: emergency });
    if (admission && !admission.allowed) {
      throw new ApiError(409, admission.code ?? "mainline_frozen", admission.reason ?? "主线冻结，拒绝派发");
    }
    const spend = this.deps.ledgerSpendUsd?.(task.project);
    if (spend && spend.ledgerUsd > spend.capUsd) {
      const reason = `累计账本费用 $${spend.ledgerUsd.toFixed(4)} 超过上限 $${spend.capUsd.toFixed(4)}，已拒绝新的派发`;
      this.deps.onBudgetExceeded?.({
        project: task.project,
        title: task.title,
        ledgerUsd: spend.ledgerUsd,
        capUsd: spend.capUsd,
      });
      throw new ApiError(409, "budget_exceeded", reason);
    }
    const pipeMeta = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    if (opts?.expectedWorkspace) this.requireWorkspace(taskId, opts.expectedWorkspace);
    const queued = pipeMeta.directDispatch?.status === "queued" ? pipeMeta.directDispatch : null;
    const fromQueue = opts?.bypassQueue && !opts.queueOnly ? queued : null;
    const newWorkspace = fromQueue?.newWorkspace ?? opts?.newWorkspace ?? false;

    const mergedFlow = fromQueue?.herdrFlowParams ?? sanitizeHerdrFlowParams({
      ...(pipeMeta.herdrFlow ?? {}),
      ...(pipeMeta.formation && pipeMeta.formation !== "auto" ? { mode: pipeMeta.formation } : {}),
      ...(pipeMeta.targetHost && pipeMeta.targetHost !== "auto" ? { host: pipeMeta.targetHost } : {}),
      ...(opts?.herdrFlow ?? {}),
      ...(opts?.cwd?.trim() ? { cwd: opts.cwd.trim() } : {}),
    });

    const repoPath = fromQueue?.repoPath ?? this.resolveTaskRepoPath(task, mergedFlow.cwd);
    const scan = await this.scanExecutors(false);
    const requestedExecutor = (fromQueue?.executorId ?? opts?.executorId ?? pipeMeta.executorId ?? "auto").trim() || "auto";

    let chosen: PipelineExecutorOption | undefined;
    if (requestedExecutor === "auto") {
      const choices = newWorkspace ? scan.executors.filter((e) => e.kind === "coding_agent") : scan.executors;
      chosen =
        choices.find((e) => e.id === scan.defaultExecutorId && isHealthyExecutor(e)) ??
        choices.find((e) => e.kind === "coding_agent" && isHealthyExecutor(e)) ??
        choices.find(isHealthyExecutor) ??
        choices.find((e) => e.id === scan.defaultExecutorId && isNonBlockedExecutor(e)) ??
        choices.find(isNonBlockedExecutor) ??
        choices.find((e) => e.id === scan.defaultExecutorId) ??
        choices[0];
    } else {
      chosen = scan.executors.find((e) => e.id === requestedExecutor || e.command === requestedExecutor || e.botId === requestedExecutor);
    }

    if (!chosen) {
      throw new ApiError(
        400,
        "executor_not_available",
        requestedExecutor === "auto"
          ? "本机未扫描到可用的 Coding Agent 或 Agent Home Bot，请先安装 CLI（如 claude / codex / agy）或启动 Agent Home。"
          : `指定的执行者「${requestedExecutor}」当前不可用，请点击重新扫描选择本机已安装的 Coding Agent 或在线 Bot。`,
      );
    }

    const machine = fromQueue?.queueHost ?? resolveDispatchMachine(mergedFlow, chosen, scan.herdrMachines);
    const isBot = chosen.kind === "bot" && Boolean(chosen.botId);
    if (newWorkspace && isBot) throw new ApiError(400, "coding_agent_required", "开启 Herdr 工作区需要选择 Coding Agent。");
    const matchedMachine = isBot ? undefined : matchRemoteMachine(normalizeDispatchMachine(mergedFlow.host), scan.herdrMachines);
    if (!isBot && !repoPath) {
      throw new ApiError(
        400,
        "missing_repo_path",
        `项目「${task.project || "未指定"}」尚未绑定本地目录，请在任务抽屉的「工作目录」中填写要启动 Herdr 的目录路径。`,
      );
    }
    const cwd = matchedMachine || isBot ? repoPath : resolve(repoPath);
    if (!isBot && !matchedMachine && !existsSync(cwd)) {
      throw new ApiError(400, "invalid_repo_path", `工作目录不存在：${cwd}`);
    }

    if (opts?.shouldAbort?.()) {
      throw new ApiError(409, "dispatch_cancelled", "任务入队已取消");
    }
    const designDocPath = pipeMeta.design?.designDocPath ?? null;
    const deliveryPolicy = this.resolveEffectivePolicy(task.project, mergedFlow, Boolean(pipeMeta.protectedRepo));
    const latest = this.deps.taskPlanning.getTask(taskId);
    const previous = extractTaskPipelineMetadata(latest.metadata, latest.sourceRef).directDispatch;
    if (opts?.expectedWorkspace) this.requireWorkspace(taskId, opts.expectedWorkspace);
    const closePrevious = () => this.closeTaskHerdrTab(taskId, newWorkspace && previous ? { force: true, expectedWorkspace: herdrWorkspaceKey(previous) } : undefined);
    if (fromQueue && previous?.status !== "queued") {
      throw new ApiError(409, "dispatch_inactive", "任务已退出派发队列");
    }
    if (fromQueue && this.activeDispatchCount(machine, taskId) >= this.machineLimit(machine)) {
      return { task: latest, dispatch: fromQueue, queued: true };
    }

    const now = nowIso();
    if (opts?.queueOnly || !opts?.bypassQueue) {
      const limit = this.machineLimit(machine);
      const queue = this.queuedDispatches().filter((item) => item.machine.toLowerCase() === machine.toLowerCase());
      const activeCount = this.activeDispatchCount(machine, taskId);
      const replacesActive = previous && (previous.status === "running" || previous.status === "dispatched") &&
        normalizeDispatchMachine(previous.queueHost ?? previous.herdrFlowParams?.host).toLowerCase() === machine.toLowerCase();
      if (opts?.queueOnly || activeCount >= limit || (!replacesActive && queue.length > 0)) {
        if (!opts?.queueOnly && (previous?.herdrTerminal || previous?.herdrTabId)) await closePrevious();
        const sameQueue = queued?.queueHost?.toLowerCase() === machine.toLowerCase();
        const dispatch: DirectHerdrDispatchRecord = {
          channel: isBot ? "agent_home_bot" : "herdr_coding_agent",
          executorId: chosen.id,
          executorName: chosen.name,
          repoPath: cwd,
          herdrFlowParams: mergedFlow,
          deliveryPolicy,
          queueHost: machine,
          queuedAt: sameQueue ? queued?.queuedAt ?? now : now,
          queuePosition: sameQueue ? queued?.queuePosition : queue.length + 1,
          queueLimit: limit,
          newWorkspace,
          status: "queued",
          dispatchedAt: now,
          updatedAt: now,
        };
        this.saveDispatch(taskId, dispatch, mergedFlow);
        this.refreshQueuePositions();
        const updated = this.deps.taskPlanning.getTask(taskId);
        const updatedDispatch = extractTaskPipelineMetadata(updated.metadata, updated.sourceRef).directDispatch ?? dispatch;
        return { task: updated, dispatch: updatedDispatch, queued: true };
      }
    }
    // Reserve synchronously before Git inspection, terminal creation, or Bot I/O.
    this.launchReservations.set(taskId, { machine, repoPath: cwd });
    const callbackToken = randomBytes(24).toString("hex");
    const callbackTokenHash = hashCallbackToken(callbackToken);
    const callbackUrl = this.callbackUrlForTask(task.id);
    const prompt = buildHerdrTaskPrompt(task, cwd, mergedFlow, designDocPath, deliveryPolicy, {
      channel: isBot ? "agent_home_bot" : "herdr_coding_agent",
      url: callbackUrl,
      ...(isBot ? { token: callbackToken } : {}),
    });
    const safePromptPreview = prompt.replaceAll(callbackToken, "***").slice(0, 600);

    let record: DirectHerdrDispatchRecord;
    if (isBot && chosen.botId) {
      const client = this.deps.homeClient;
      if (!client) {
        throw new ApiError(503, "agent_home_unavailable", "Agent Home 客户端未配置，无法发送给 Bot。");
      }
      const key = `opc-direct:${task.id}:${Date.now()}:${randomUUID().slice(0, 8)}`;
      const sent = await client.send(chosen.botId, prompt, key);
      const gitSnap = repoPath ? await this.inspectGitState(resolve(repoPath)) : null;
      record = {
        channel: "agent_home_bot",
        executorId: chosen.id,
        executorName: chosen.name,
        repoPath,
        botId: chosen.botId,
        botTaskId: sent.id,
        promptPreview: safePromptPreview,
        herdrFlowParams: mergedFlow,
        baseSha: gitSnap?.headSha ?? null,
        baseBranch: gitSnap?.branch ?? null,
        callbackTokenHash,
        callbackUrl,
        callbackEvents: [
          {
            event: "started",
            source: "bot_hook",
            phase: "dispatched",
            summary: `已派发给 ${chosen.name}（已注入反钩子）`,
            at: now,
          },
        ],
        deliveryPolicy,
        delivery: {
          state: "in_progress",
          phase: "dispatched",
          baseSha: gitSnap?.headSha ?? null,
          headSha: gitSnap?.headSha ?? null,
          branch: gitSnap?.branch ?? null,
          dirtyFiles: gitSnap?.dirtyFiles ?? [],
          checkedAt: now,
        },
        status: mapBotTaskStatus(sent.status),
        lastScreen: null,
        dispatchedAt: now,
        updatedAt: now,
      };
    } else {
      const gitSnap = await this.inspectGitState(cwd);
      if (previous?.channel === "herdr_coding_agent" && (previous.herdrTerminal || previous.herdrTabId)) {
        await closePrevious();
      }
      record = await this.launchInHerdr(
        task,
        chosen,
        cwd,
        prompt,
        safePromptPreview,
        mergedFlow,
        deliveryPolicy,
        gitSnap,
        { url: callbackUrl, token: callbackToken, tokenHash: callbackTokenHash },
        now,
        matchedMachine,
        { newWorkspace },
      );
    }

    record.queueHost = machine;
    return { task: this.saveDispatch(taskId, record, mergedFlow), dispatch: record };
  }

  private saveDispatch(taskId: string, record: DirectHerdrDispatchRecord, herdrFlow: HerdrFlowDispatchParams): PlanningTask {
    const current = this.deps.taskPlanning.getTask(taskId);
    const meta = asRecord(current.metadata) ?? {};
    const pipeline = { ...(asRecord(meta.pipeline) ?? {}) };
    pipeline.previousWorkspaces = workspaceHistory(current, record);
    pipeline.executorId = record.executorId;
    pipeline.herdrFlow = herdrFlow;
    pipeline.directDispatch = record;
    if (herdrFlow.mode) pipeline.formation = herdrFlow.mode;
    if (herdrFlow.host) pipeline.targetHost = herdrFlow.host;

    return this.deps.taskPlanning.updateTask(taskId, {
      status: "in_progress",
      metadata: {
        ...meta,
        directDispatch: record,
        pipeline,
      },
    });
  }

  private machineLimit(machine: string): number {
    return this.deps.getConcurrencyLimit?.(machine) ?? DEFAULT_MACHINE_CONCURRENCY_LIMIT;
  }

  *listLaunchReservations(): Iterable<readonly [taskId: string, machine: string]> {
    for (const [taskId, { machine }] of this.launchReservations) yield [taskId, machine];
  }

  getLaunchReservationRepo(taskId: string): string | undefined {
    return this.launchReservations.get(taskId)?.repoPath;
  }

  private activeDispatchCount(machine: string, excludeTaskId: string): number {
    const alias = machine.toLowerCase();
    const active = new Set<string>();
    for (const item of listScheduledDirectDispatches(this.deps.taskPlanning)) {
      if (item.dispatch.status !== "queued" && item.machine.toLowerCase() === alias) active.add(item.task.id);
    }
    for (const [taskId, reservation] of this.launchReservations) {
      if (reservation.machine.toLowerCase() === alias) active.add(taskId);
    }
    active.delete(excludeTaskId);
    return active.size;
  }

  private queuedDispatches() {
    return listScheduledDirectDispatches(this.deps.taskPlanning)
      .filter(({ dispatch }) => dispatch.status === "queued")
      .sort((a, b) => b.task.priority - a.task.priority ||
        (a.dispatch.queuedAt ?? a.dispatch.dispatchedAt).localeCompare(b.dispatch.queuedAt ?? b.dispatch.dispatchedAt) ||
        (a.dispatch.queuePosition ?? 0) - (b.dispatch.queuePosition ?? 0));
  }

  private refreshQueuePositions(): number {
    const queued = this.queuedDispatches();
    const positions = new Map<string, number>();
    for (const { task, dispatch, machine } of queued) {
      const alias = machine.toLowerCase();
      const queuePosition = (positions.get(alias) ?? 0) + 1;
      const queueLimit = this.machineLimit(machine);
      positions.set(alias, queuePosition);
      if (dispatch.queuePosition !== queuePosition || dispatch.queueLimit !== queueLimit) {
        this.persistDirectDispatch(task, { ...dispatch, queuePosition, queueLimit, updatedAt: nowIso() });
      }
    }
    return queued.length;
  }

  private scheduleQueueDrain(): void {
    void this.drainDispatchQueue().catch(() => {});
  }

  drainDispatchQueue(): Promise<DispatchQueueResult> {
    this.drainRequested = true;
    if (this.drainingQueue) return this.drainingQueue;
    this.drainingQueue = Promise.resolve().then(async () => {
      const launchedTaskIds: string[] = [];
      while (this.drainRequested) {
        this.drainRequested = false;
        for (const { task, machine } of this.queuedDispatches()) {
          const latest = this.getTaskForTabCleanup(task.id);
          const direct = latest && extractTaskPipelineMetadata(latest.metadata, latest.sourceRef).directDispatch;
          if (direct?.status !== "queued" || this.dispatchingTasks.has(task.id)) continue;
          if (this.activeDispatchCount(machine, task.id) >= this.machineLimit(machine)) continue;
          try {
            const result = await this.dispatchTask(task.id, { bypassQueue: true });
            if (!result.queued) launchedTaskIds.push(task.id);
          } catch (err) {
            const current = this.getTaskForTabCleanup(task.id);
            const dispatch = current && extractTaskPipelineMetadata(current.metadata, current.sourceRef).directDispatch;
            if (current && dispatch?.status === "queued") {
              const now = nowIso();
              const summary = err instanceof Error ? err.message : String(err);
              this.persistDirectDispatch(current, {
                ...dispatch,
                status: "failed",
                lastScreen: summary,
                updatedAt: now,
              }, "failed");
            }
          }
        }
      }
      return { launchedTaskIds, remainingQueued: this.refreshQueuePositions() };
    }).finally(() => {
      this.drainingQueue = null;
      if (this.drainRequested) this.scheduleQueueDrain();
    });
    return this.drainingQueue;
  }

  private async launchInHerdr(
    task: PlanningTask,
    executor: PipelineExecutorOption,
    cwd: string,
    prompt: string,
    safePromptPreview: string,
    herdrFlow: HerdrFlowDispatchParams,
    deliveryPolicy: EffectiveDeliveryPolicy,
    gitSnap: GitSnapshot,
    callback: { url: string; token: string; tokenHash: string },
    now: string,
    matchedMachine?: string,
    options?: { newWorkspace?: boolean; resume?: { sessionId: string; cliArgs: string[]; spaceId?: string | null; spaceName?: string | null } },
  ): Promise<DirectHerdrDispatchRecord> {
    const spec = findCodingAgentAdapter(executor.id) ?? findCodingAgentAdapter(executor.command);
    const binPath = (matchedMachine ? executor.command : executor.binPath ?? executor.command) ?? "claude";
    let launch: ReturnType<typeof buildCodingAgentLaunch>;
    if (options?.resume) {
      launch = {
        cliArgs: options.resume.cliArgs,
        launchMode: spec?.launchMode ?? ("print_session" as const),
        sessionId: options.resume.sessionId,
        trustStrategy: spec?.trustStrategy ?? "官方会话续接模式（--resume）",
      };
    } else if (this.deps.ledger && executor.slot && (executor.modelId?.trim() || executor.extraArgs?.length)) {
      const launchOpts: CodingAgentLaunchOptions & { modelId?: string | null; extraArgs?: string[] } = {};
      if (executor.modelId?.trim()) launchOpts.modelId = executor.modelId.trim();
      if (executor.extraArgs?.length) launchOpts.extraArgs = [...executor.extraArgs];
      launch = buildCodingAgentLaunch(spec, prompt, cwd, launchOpts);
    } else {
      launch = buildCodingAgentLaunch(spec, prompt, cwd);
    }
    const cliArgs = launch.cliArgs;

    const env = this.enrichedEnv();
    const enrichedPath = env.PATH ?? "";
    const hc = this.hcBinary(enrichedPath);
    const herdrApp = this.herdrAppBinary(enrichedPath);

    const cleanId = randomUUID().replaceAll("-", "").slice(0, 14);
    const resolvedSpace = options?.newWorkspace ? {
      spaceId: `spopc${cleanId}`, spaceName: `${task.project} · ${task.title.replace(/\s+/g, " ").slice(0, 24)} · ${cleanId.slice(-4)}`, reused: false,
    } : options?.resume?.spaceId ? {
      spaceId: options.resume.spaceId, spaceName: options.resume.spaceName || task.project, reused: true,
    } : await resolveProjectHerdrSpace({
      workspace: cwd,
      project: task.project,
      fallbackSpaceId: `spopc${cleanId.slice(-14)}`,
      fallbackSpaceName: `OPC · ${task.project || cleanId.slice(0, 8)}`,
      herdrApp,
      env,
    });

    const tabId = `tbopc${cleanId.slice(-14)}`;
    const termName = `opc-${cleanId.slice(-14)}`;

    // Launch via user's login shell and source ~/.zshrc so user proxy settings
    // (e.g. HTTP_PROXY / HTTPS_PROXY / NO_PROXY), NVM, and API env vars are
    // loaded identically to opening a normal Herdr tab — even under launchd.
    // Run "$@" as foreground PTY child (instead of exec) so an automatic reverse
    // callback fires back to OPC OS the instant the CLI process exits.
    const shellBin = matchedMachine ? "sh" : existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
    const envExports = [
      'export HFLOW_WORKER=0',
      'export OPC_TASK_ID="$1"',
      'export PATH="${PATH}${2:+:$2}"',
      'export OPC_CLOSEOUT_MODE="$3"',
      'export OPC_QUALITY_GATE="$4"',
      'export OPC_AUTO_PUSH="$5"',
      'export OPC_PROTECTED_REPO="$6"',
      'export OPC_CALLBACK_URL="$7"',
      'export OPC_CALLBACK_TOKEN="$8"',
      'export OPC_EXECUTOR_NAME="$9"',
      'export OPC_TRUST_STRATEGY="${10}"',
      "shift 10",
      'printf "[OPC OS] 任务 %s · %s · 适配：%s\\n" "$OPC_TASK_ID" "$OPC_EXECUTOR_NAME" "$OPC_TRUST_STRATEGY"',
      '"$@"',
      "opc_rc=$?",
      'curl -sS --noproxy "*" --max-time 5 -X POST "$OPC_CALLBACK_URL" -H "Authorization: Bearer $OPC_CALLBACK_TOKEN" -H "Content-Type: application/json" -d "{\\"event\\":\\"process_exited\\",\\"source\\":\\"shell_trap\\",\\"exitCode\\":$opc_rc}" >/dev/null 2>&1 || true',
      "exit $opc_rc",
    ];
    const shellBootstrap =
      shellBin === "/bin/zsh"
        ? [
            "unset AWS_CA_BUNDLE CURL_CA_BUNDLE GIT_SSL_CAINFO GRPC_DEFAULT_SSL_ROOTS_FILE_PATH NODE_EXTRA_CA_CERTS PIP_CERT REQUESTS_CA_BUNDLE SSL_CERT_FILE npm_config_cafile HTTP_PROXY HTTPS_PROXY http_proxy https_proxy",
            '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" >/dev/null 2>&1',
            ...envExports,
          ].join("; ")
        : envExports.join("; ");

    const hcArgs = [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--no-notify",
      ...(matchedMachine ? ["--on", matchedMachine] : []),
      "--name",
      termName,
      "--cwd",
      cwd,
      "--label",
      "opc.source=pipeline",
      "--label",
      `opc.task=${task.id}`,
      "--label",
      `opc.project=${task.project || "default"}`,
      "--label",
      `herdr.space=${resolvedSpace.spaceId}`,
      "--label",
      `herdr.tab=${tabId}`,
      "--",
      shellBin,
      "-lc",
      shellBootstrap,
      "--",
      task.id,
      matchedMachine ? "" : enrichedPath,
      deliveryPolicy.closeoutMode,
      deliveryPolicy.qualityGate,
      deliveryPolicy.autoPush ? "1" : "0",
      deliveryPolicy.protectedRepo ? "1" : "0",
      callback.url,
      callback.token,
      executor.name,
      launch.trustStrategy,
      binPath,
      ...cliArgs,
    ];

    let stdout = "";
    try {
      const res = await this.exec()(hc, hcArgs, {
        timeout: HC_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        env,
      });
      stdout = res.stdout;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ApiError(502, "herdr_launch_failed", `向 Herdr 启动 ${executor.name} 失败：${msg.slice(0, 300)}`);
    }

    let terminal = termName;
    try {
      const parsed = JSON.parse(stdout) as { address?: unknown; id?: unknown };
      if (typeof parsed.address === "string" && parsed.address.trim()) terminal = parsed.address.trim();
      else if (typeof parsed.id === "string" && parsed.id.trim()) terminal = parsed.id.trim();
    } catch {
      // keep termName fallback
    }
    if (matchedMachine && !terminal.includes("/")) terminal = `${matchedMachine}/${terminal}`;

    // Best-effort tab & space naming in Herdr desktop window (non-blocking)
    if (!matchedMachine) void (async () => {
      try {
        for (let i = 0; i < 6; i++) {
          const { stdout: lsOut } = await this.exec()(herdrApp, ["ls"], { timeout: 1200, env });
          const state = JSON.parse(lsOut) as { spaces?: Array<{ id: string; tabs?: Array<{ id: string }> }> };
          const sp = state.spaces?.find((s) => s.id === resolvedSpace.spaceId);
          if (sp?.tabs?.some((t) => t.id === tabId)) {
            if (!resolvedSpace.reused) {
              await this.exec()(herdrApp, ["do", "space.rename", "--id", resolvedSpace.spaceId, "--name", resolvedSpace.spaceName], {
                timeout: 1200,
                env,
              }).catch(() => {});
            }
            const tabTitle = `[OPC] ${task.title.replace(/\s+/g, " ").slice(0, 26)}`;
            await this.exec()(herdrApp, ["do", "tab.rename", "--id", tabId, "--name", tabTitle], {
              timeout: 1200,
              env,
            }).catch(() => {});
            await this.exec()(herdrApp, ["do", "agent.focus", "--terminal", terminal], {
              timeout: 1200,
              env,
            }).catch(() => {});
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
      } catch {
        // Desktop may be headless; hc keeps the terminal running
      }
    })();

    return {
      channel: "herdr_coding_agent",
      executorId: executor.id,
      executorName: executor.name,
      repoPath: cwd,
      herdrTerminal: terminal,
      herdrSpaceId: resolvedSpace.spaceId,
      herdrSpaceName: resolvedSpace.spaceName,
      herdrTabId: tabId,
      cliSessionId: launch.sessionId,
      launchAdapterMode: launch.launchMode,
      botId: null,
      botTaskId: null,
      promptPreview: safePromptPreview,
      herdrFlowParams: herdrFlow,
      baseSha: gitSnap.headSha,
      baseBranch: gitSnap.branch,
      baseDirtyFiles: gitSnap.dirtyFiles,
      callbackTokenHash: callback.tokenHash,
      callbackUrl: callback.url,
      callbackEvents: [
        {
          event: "started",
          source: "shell_trap",
          phase: "dispatched",
          summary: `已在 Herdr 终端 ${terminal} 启动 ${executor.name}（已注入进程退出 + 主动回调双反钩子）`,
          at: now,
        },
      ],
      deliveryPolicy,
      delivery: {
        state: "in_progress",
        phase: "dispatched",
        baseSha: gitSnap.headSha,
        headSha: gitSnap.headSha,
        branch: gitSnap.branch,
        dirtyFiles: gitSnap.dirtyFiles,
        checkedAt: now,
      },
      status: "running",
      lastScreen: null,
      dispatchedAt: now,
      updatedAt: now,
    };
  }

  async readLiveStatus(
    taskId: string,
    opts?: { allowAutoFinish?: boolean; allowAutoFallbackApply?: boolean },
  ): Promise<LiveDirectStatusView> {
    let task = this.deps.taskPlanning.getTask(taskId);
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    let direct = pipe.directDispatch;
    if (!direct) {
      throw new ApiError(404, "no_direct_dispatch", "该任务尚未通过 Herdr / Bot 直发。");
    }
    if (direct.status === "queued" || direct.status === "stopped") {
      return {
        taskId,
        channel: direct.channel,
        status: direct.status,
        rawState: direct.status,
        executorName: direct.executorName,
        repoPath: direct.repoPath,
        herdrTerminal: null,
        herdrSpaceName: null,
        botTaskId: null,
        screen: direct.status === "queued"
          ? `等待 ${direct.queueHost ?? "local"} 执行槽位（队列位置 ${direct.queuePosition ?? 1}）`
          : direct.lastScreen ?? "执行已停止",
        delivery: direct.delivery ?? null,
        deliveryPolicy: direct.deliveryPolicy ?? null,
        updatedAt: direct.updatedAt,
      };
    }
    const now = nowIso();
    let status: DirectHerdrDispatchRecord["status"] = direct.status;
    let rawState: string = direct.status;
    let screen = direct.lastScreen ?? "";
    let workspacePresence: HerdrWorkspacePresence | null = null;

    if (direct.channel === "agent_home_bot" && direct.botTaskId && this.deps.homeClient) {
      const homeTask = await this.deps.homeClient.read(direct.botTaskId);
      rawState = homeTask.status;
      status = mapBotTaskStatus(homeTask.status);
      screen = homeTask.delivery?.report || homeTask.result || homeTask.failureReason || `Bot 状态：${homeTask.status}`;
    } else if (direct.channel === "herdr_coding_agent" && direct.herdrTerminal) {
      if (!TERMINAL_RE.test(direct.herdrTerminal)) {
        throw new ApiError(400, "invalid_terminal", "无效的 Herdr 终端地址");
      }
      const env = this.enrichedEnv();
      const hc = this.hcBinary(env.PATH ?? "");
      try {
        const { stdout: infoRaw } = await this.exec()(hc, ["get", "--json", direct.herdrTerminal], { timeout: 3000, env });
        const info = JSON.parse(infoRaw) as {
          state?: string;
          status?: string | { app?: string; state?: string } | null;
          exit_code?: number | null;
          turn?: number | null;
        };
        const statusState = extractHcStatusState(info.status);
        rawState = `${info.state ?? "live"}/${statusState ?? "running"}`;
        status = mapHcState(info.state, info.status, info.exit_code, info.turn);
      } catch {
        rawState = "unreachable";
        const presence = (await this.readWorkspaces())(taskId, direct);
        workspacePresence = presence;
        const hasLiveChildWorkers = (presence.childWorkers ?? []).some((w) => w.state === "live");
        if (presence.process !== "live" && !hasLiveChildWorkers) {
          const fresh = this.deps.taskPlanning.getTask(taskId);
          const current = extractTaskPipelineMetadata(fresh.metadata, fresh.sourceRef).directDispatch;
          if (!this.isSameDispatch(direct, current)) throw new ApiError(409, "workspace_changed", "任务的执行会话已经变化。");
          const stopped = presence.process === "ended" && ["running", "dispatched", "blocked"].includes(current.status);
          if (stopped) this.persistDirectDispatch(fresh, { ...current, status: "stopped", updatedAt: now });
          return {
            taskId, channel: current.channel, status: stopped ? "stopped" : current.status, rawState: presence.process,
            executorName: current.executorName, repoPath: current.repoPath, herdrTerminal: null, herdrSpaceName: presence.spaceName,
            botTaskId: null, screen: current.lastScreen ?? "", delivery: current.delivery ?? null,
            deliveryPolicy: current.deliveryPolicy ?? null, updatedAt: now,
          };
        }
        if (hasLiveChildWorkers) {
          rawState = "live/child_workers";
          status = "running";
        }
      }
      if (!workspacePresence) {
        try {
          workspacePresence = (await this.readWorkspaces())(taskId, direct);
        } catch {
          workspacePresence = null;
        }
      }
      screen = "";
      try {
        const { stdout: screenRaw } = await this.exec()(hc, ["read", "--lines", "100", direct.herdrTerminal], {
          timeout: 3000,
          maxBuffer: 1024 * 1024,
          env,
        });
        screen = cleanAnsi(screenRaw).trimEnd().slice(-8000);
      } catch {
        // The saved screen is history; only fresh output is eligible for delivery reconciliation.
      }
    }

    const effectivePolicy = this.gatedDeliveryPolicy(
      task,
      direct.herdrFlowParams ?? pipe.herdrFlow ?? {},
      Boolean(pipe.protectedRepo),
    );
    const gitSnap = direct.repoPath ? await this.inspectGitState(direct.repoPath) : null;
    const childWorkers = workspacePresence?.childWorkers ?? [];
    const pendingRunId = extractPendingCloseoutRunId(screen) ?? direct.delivery?.pendingRunId ?? null;
    const explicitRunId =
      pendingRunId ?? workspacePresence?.activeRunId ?? direct.activeRunId ?? direct.delivery?.activeRunId ?? null;
    const activeRunId =
      this.deps.ledger?.resolveRunForTask({
        taskId,
        herdrTerminal: direct.herdrTerminal,
        repoPath: direct.repoPath,
        dispatchedAt: direct.dispatchedAt,
        explicitRunId,
        liveTerminals: childWorkers,
      }) ?? explicitRunId;
    const ledgerRun = activeRunId ? (this.deps.ledger?.readRunSummary(activeRunId) ?? null) : null;
    const deliveryEngine = activeRunId ? (this.deps.ledger?.readLatestDeliveryForRun(activeRunId) ?? null) : null;
    const uiVerify = activeRunId ? (this.deps.ledger?.readUiVerifyForRun(activeRunId) ?? null) : null;
    const effectiveDeliveryEngine = deliveryEngine ?? direct.delivery?.deliveryEngine ?? null;
    const effectiveUiVerify = uiVerify ?? direct.delivery?.uiVerify ?? null;
    const effectiveActiveRunId = activeRunId ?? direct.activeRunId ?? direct.delivery?.activeRunId ?? null;

    const hasActiveSubwork = childWorkers.some((w) => w.state === "live") || ledgerRun?.status === "running";
    const detectedPrUrl =
      extractPrUrlFromText(screen) ?? deliveryEngine?.prUrl ?? task.prUrl ?? direct.delivery?.prUrl ?? null;
    const baseSha = direct.baseSha ?? direct.delivery?.baseSha ?? null;
    const headSha = gitSnap?.headSha ?? null;
    const dirtyFiles = gitSnap?.dirtyFiles ?? [];
    const baseDirtySet = new Set(direct.baseDirtyFiles ?? []);
    const newDirtyFiles = baseDirtySet.size > 0 ? dirtyFiles.filter((f) => !baseDirtySet.has(f)) : dirtyFiles;
    const titleNeedle = task.title.trim().toLowerCase().slice(0, 28);
    const subjectMatchesTask =
      Boolean(titleNeedle.length >= 10) &&
      Boolean(gitSnap?.commitSubject?.toLowerCase().includes(titleNeedle));
    const headAdvanced = Boolean(headSha && ((baseSha && headSha !== baseSha) || (!baseSha && subjectMatchesTask)));
    const terminalIdle = hasActiveSubwork ? false : isTerminalIdleOrDone(rawState, status, screen);
    if (hasActiveSubwork) {
      status = "running";
    }
    const screenOutcome = terminalIdle ? detectTerminalScreenOutcome(screen) : { kind: "unknown" as const, summary: null };
    const isProtected = effectivePolicy.protectedRepo || effectivePolicy.closeoutMode === "open_pr";
    const pendingPpengCloseout = Boolean(pendingRunId && task.status !== "done" &&
      isPpengAgentCoreTarget(ppengTaskTarget(task, direct.repoPath, detectedPrUrl)));
    const onUnmergedFeatureBranch = Boolean(
      !isProtected &&
        headAdvanced &&
        direct.baseBranch &&
        gitSnap?.branch &&
        gitSnap.branch !== direct.baseBranch,
    );
    const screenCleaned = cleanAnsi(screen);
    const uiVerifyWaived = effectiveUiVerify?.state === "waived" && effectiveUiVerify.blocked === false;
    const uiVerifyBlocked = Boolean(effectiveUiVerify?.blocked === true);
    const deliveryNeedsHuman = effectiveDeliveryEngine?.status === "needs_human";
    const screenNeedsHuman =
      effectiveDeliveryEngine?.status !== "delivered" &&
      /DELIVERY\s*\[(?:needs_human|pending)\]/i.test(screenCleaned);
    const screenUiBlocked =
      !uiVerifyWaived && /UI\s+VERIFY\s+BLOCKED|UI\s+verification\s+blocked/i.test(screenCleaned);

    const clearedOldUiBlock = uiVerifyWaived && direct.delivery?.phase === "ui_blocked";
    let delivery: DirectDispatchDeliveryInfo = {
      state:
        hasActiveSubwork || clearedOldUiBlock
          ? "in_progress"
          : (direct.delivery?.state === "verify_failed" ? "verify_failed" : "in_progress"),
      baseSha,
      headSha,
      branch: gitSnap?.branch ?? direct.baseBranch ?? null,
      commitSha: headAdvanced ? headSha : direct.delivery?.commitSha ?? null,
      commitSubject: headAdvanced ? gitSnap?.commitSubject ?? null : direct.delivery?.commitSubject ?? null,
      prUrl: detectedPrUrl,
      pendingRunId,
      activeRunId: effectiveActiveRunId,
      dirtyFiles,
      phase: clearedOldUiBlock ? "ui_waived" : (direct.delivery?.phase ?? null),
      verifyPassed: clearedOldUiBlock ? null : (direct.delivery?.verifyPassed ?? null),
      auditVerdict: direct.delivery?.auditVerdict ?? null,
      verifyOutput: direct.delivery?.verifyOutput ?? null,
      summary: direct.delivery?.summary ?? null,
      deliveryEngine: effectiveDeliveryEngine,
      uiVerify: effectiveUiVerify,
      checkedAt: now,
    };

    let autoFinished = false;
    let shouldCleanupTab = false;
    let nextTaskStatus: PlanningTask["status"] | undefined;
    let closeoutRecord: CloseoutState | undefined;
    let reconcilerEvent: DirectCallbackEventRecord | null = null;

    if (hasActiveSubwork) {
      const liveCount = childWorkers.filter((w) => w.state === "live").length;
      delivery = {
        ...delivery,
        state: "in_progress",
        phase: "subworkers_running",
        summary:
          liveCount > 0
            ? `检测到 ${liveCount} 个活跃 hflow 子 Worker 正在执行${effectiveActiveRunId ? `（${effectiveActiveRunId}）` : ""}`
            : `hflow v3 运行 ${effectiveActiveRunId ?? ""} 正在执行中`,
      };
      status = "running";
      autoFinished = false;
      shouldCleanupTab = false;
    } else if (uiVerifyBlocked || (terminalIdle && screenUiBlocked)) {
      delivery = {
        ...delivery,
        state: "verify_failed",
        phase: "ui_blocked",
        verifyPassed: false,
        pendingRunId: pendingRunId ?? effectiveActiveRunId,
        summary:
          effectiveUiVerify?.reason ||
          (effectiveUiVerify && effectiveUiVerify.p0Count > 0
            ? `UI 终验存在 ${effectiveUiVerify.p0Count} 个 P0 阻断项`
            : "UI 终验阻断，禁止自动合并"),
      };
      status = "failed";
      nextTaskStatus = task.status !== "done" ? "failed" : undefined;
      autoFinished = false;
      shouldCleanupTab = false;
    } else if (deliveryNeedsHuman || (terminalIdle && screenNeedsHuman)) {
      delivery = {
        ...delivery,
        state: "awaiting_closeout",
        phase: "needs_human",
        pendingRunId: pendingRunId ?? effectiveActiveRunId,
        summary:
          effectiveDeliveryEngine?.escalation?.prompt ||
          effectiveDeliveryEngine?.summary ||
          "自主交付等待人工确认（needs_human）",
      };
      status = "blocked";
      autoFinished = false;
      shouldCleanupTab = false;
    } else if (detectedPrUrl && isProtected) {
      delivery = {
        ...delivery,
        state: "pr_open",
        prUrl: detectedPrUrl,
        summary: `已创建 Pull Request：${detectedPrUrl}`,
      };
      closeoutRecord = {
        policy: "open_pr",
        status: "pr_open",
        commitSha: headSha,
        targetBranch: direct.baseBranch ?? "main",
        workBranch: gitSnap?.branch ?? null,
        prUrl: detectedPrUrl,
        cleanedWorktrees: true,
        cleanedBranches: false,
        cleanedTempDirs: true,
        cleanedTerminals: false,
        summary: delivery.summary ?? null,
        completedAt: now,
      };
      if (task.status !== "done" && task.status !== "pr_open") {
        nextTaskStatus = "pr_open";
      }
    } else if (headAdvanced && newDirtyFiles.length === 0 && !onUnmergedFeatureBranch && !pendingPpengCloseout) {
      delivery = {
        ...delivery,
        state: "merged",
        commitSha: headSha,
        commitSubject: gitSnap?.commitSubject ?? null,
        pendingRunId: null,
        summary: `已落盘合并 ${headSha?.slice(0, 7) ?? ""}${gitSnap?.commitSubject ? ` · ${gitSnap.commitSubject}` : ""}`,
      };
      status = "done";
      closeoutRecord = {
        policy: isProtected ? "open_pr" : "auto_merge",
        status: "cleaned",
        commitSha: headSha,
        targetBranch: gitSnap?.branch ?? direct.baseBranch ?? "main",
        workBranch: gitSnap?.branch ?? null,
        prUrl: detectedPrUrl,
        cleanedWorktrees: true,
        cleanedBranches: true,
        cleanedTempDirs: true,
        cleanedTerminals: rawState.startsWith("finished/"),
        summary: delivery.summary ?? null,
        completedAt: now,
      };
      shouldCleanupTab = true;
      if ((opts?.allowAutoFinish ?? true) && effectivePolicy.autoSyncFinish && task.status !== "done") {
        nextTaskStatus = "done";
        autoFinished = true;
        reconcilerEvent = {
          event: "merged",
          source: "reconciler",
          commitSha: headSha,
          summary: delivery.summary ?? "巡检检测到代码已落盘合并",
          at: now,
        };
      }
    } else if (direct.channel === "agent_home_bot" && status === "done" && newDirtyFiles.length === 0 && !pendingPpengCloseout) {
      delivery = {
        ...delivery,
        state: "merged",
        commitSha: headAdvanced ? headSha : direct.delivery?.commitSha ?? null,
        summary: screen ? screen.slice(0, 240) : `${direct.executorName} 已完成交付`,
      };
      closeoutRecord = {
        policy: isProtected ? "open_pr" : "auto_merge",
        status: "cleaned",
        commitSha: delivery.commitSha ?? null,
        targetBranch: gitSnap?.branch ?? direct.baseBranch ?? null,
        workBranch: gitSnap?.branch ?? null,
        prUrl: detectedPrUrl,
        cleanedWorktrees: true,
        cleanedBranches: true,
        cleanedTempDirs: true,
        cleanedTerminals: true,
        summary: delivery.summary ?? null,
        completedAt: now,
      };
      if ((opts?.allowAutoFinish ?? true) && effectivePolicy.autoSyncFinish && task.status !== "done") {
        nextTaskStatus = "done";
        autoFinished = true;
      }
    } else if (
      (direct.channel === "agent_home_bot" && status === "failed" && task.status !== "done") ||
      (direct.channel === "herdr_coding_agent" &&
        terminalIdle &&
        (status === "failed" || screenOutcome.kind === "failed") &&
        task.status !== "done")
    ) {
      const failSummary = screenOutcome.summary ?? (screen ? screen.slice(0, 240) : `${direct.executorName} 执行或验收失败`);
      delivery = {
        ...delivery,
        state: "verify_failed",
        verifyPassed: false,
        summary: failSummary,
      };
      status = "failed";
      nextTaskStatus = "failed";
      if (direct.delivery?.state !== "verify_failed") {
        reconcilerEvent = {
          event: "failed",
          source: "reconciler",
          summary: failSummary,
          at: now,
        };
      }
    } else if (
      direct.channel === "herdr_coding_agent" &&
      terminalIdle &&
      (status === "blocked" || screenOutcome.kind === "blocked")
    ) {
      const blockSummary = screenOutcome.summary ?? "Herdr 会话等待人工处理或授权";
      delivery = {
        ...delivery,
        state: "in_progress",
        phase: "blocked",
        summary: blockSummary,
      };
      status = "blocked";
      if (direct.status !== "blocked") {
        reconcilerEvent = {
          event: "progress",
          source: "reconciler",
          phase: "blocked",
          summary: blockSummary,
          at: now,
        };
      }
    } else if (pendingRunId || onUnmergedFeatureBranch || (newDirtyFiles.length > 0 && terminalIdle)) {
      delivery = {
        ...delivery,
        state: "awaiting_closeout",
        summary: pendingRunId
          ? `检测到 hflow 收尾计划 ${pendingRunId} 待执行 --apply（${newDirtyFiles.length} 个改动文件）`
          : onUnmergedFeatureBranch
            ? `分支 ${gitSnap?.branch} 已有新提交 ${headSha?.slice(0, 7) ?? ""}，尚未合入 ${direct.baseBranch}，待复验合并`
            : `工作区存在 ${newDirtyFiles.length} 个未提交改动，待复验落盘`,
      };
    } else if (
      direct.channel === "herdr_coding_agent" &&
      terminalIdle &&
      status === "done" &&
      screenOutcome.kind === "completed" &&
      newDirtyFiles.length === 0
    ) {
      delivery = {
        ...delivery,
        state: "merged",
        pendingRunId: null,
        summary: screenOutcome.summary ?? "终端回执显示已完成交付",
      };
      shouldCleanupTab = true;
      if ((opts?.allowAutoFinish ?? true) && effectivePolicy.autoSyncFinish && task.status !== "done") {
        nextTaskStatus = "done";
        autoFinished = true;
        reconcilerEvent = {
          event: "completed",
          source: "reconciler",
          summary: delivery.summary ?? "终端已完成交付",
          at: now,
        };
      }
    }

    if (delivery.state === "merged" && (task.status !== "done" || direct.delivery?.state !== "merged")) {
      const error = await this.capabilityGateError(task, direct, { targetSha: headSha ?? undefined, prUrl: detectedPrUrl });
      const fresh = this.refreshDeliverySnapshot(task, direct);
      task = fresh.task;
      direct = fresh.direct;
      if (fresh.failure) {
        return {
          taskId, channel: direct.channel, status: "failed", rawState,
          executorName: direct.executorName, repoPath: direct.repoPath,
          herdrTerminal: direct.herdrTerminal ?? null, herdrSpaceName: direct.herdrSpaceName ?? null,
          botTaskId: direct.botTaskId ?? null, screen: direct.lastScreen || screen || "（终端暂无输出）",
          delivery: direct.delivery ?? null, deliveryPolicy: direct.deliveryPolicy ?? effectivePolicy,
          autoFinished: false, updatedAt: direct.updatedAt,
        };
      }
      delivery = {
        ...delivery,
        phase: direct.delivery?.phase ?? null,
        verifyPassed: direct.delivery?.verifyPassed ?? null,
        auditVerdict: direct.delivery?.auditVerdict ?? null,
        verifyOutput: direct.delivery?.verifyOutput ?? null,
      };
      if (error) {
        delivery = capabilityFailureDelivery(delivery, error.message);
        status = "failed";
        nextTaskStatus = undefined;
        closeoutRecord = undefined;
        reconcilerEvent = null;
        autoFinished = false;
        shouldCleanupTab = false;
      } else if (delivery.phase === CAPABILITY_EVAL_DEGRADED) {
        delivery = { ...delivery, phase: null, verifyPassed: null };
      }
      if (task.status === "done") {
        nextTaskStatus = undefined;
        autoFinished = false;
        reconcilerEvent = null;
      }
    } else if (!hasActiveSubwork && !uiVerifyBlocked && !deliveryNeedsHuman && direct.delivery?.phase === CAPABILITY_EVAL_DEGRADED) {
      // Keep the failure visible when an unchanged terminal still advertises its closeout plan.
      const fallbackKey = `${task.id}:${pendingRunId || headSha || "branch"}`;
      if (!opts?.allowAutoFallbackApply || delivery.state !== "awaiting_closeout" || this.attemptedFallbackRuns.has(fallbackKey)) {
        delivery = capabilityFailureDelivery(delivery, direct.delivery.summary ?? CAPABILITY_EVAL_DEGRADED);
        status = "failed";
        nextTaskStatus = undefined;
        closeoutRecord = undefined;
        reconcilerEvent = null;
      }
    }

    const updatedRecord: DirectHerdrDispatchRecord = {
      ...direct,
      activeRunId: effectiveActiveRunId,
      status,
      deliveryPolicy: effectivePolicy,
      delivery,
      callbackEvents: reconcilerEvent
        ? this.appendCallbackEvent(direct.callbackEvents, reconcilerEvent)
        : direct.callbackEvents,
      lastScreen: screen || direct.lastScreen || null,
      updatedAt: now,
    };
    const fresh = this.deps.taskPlanning.getTask(taskId);
    const latest = extractTaskPipelineMetadata(fresh.metadata, fresh.sourceRef).directDispatch;
    if (!this.isSameDispatch(direct, latest) || latest.status === "stopped" || latest.herdrTabCleaned !== direct.herdrTabCleaned) {
      throw new ApiError(409, "workspace_changed", "执行会话已切换或关闭，请刷新。");
    }
    this.persistDirectDispatch(fresh, updatedRecord, nextTaskStatus, closeoutRecord, detectedPrUrl);

    if (!hasActiveSubwork && (autoFinished || (shouldCleanupTab && task.status === "done"))) {
      if (effectivePolicy.autoCleanupHerdrTab && !updatedRecord.herdrTabCleaned) {
        await this.closeTaskHerdrTab(task.id);
      }
      if (autoFinished) {
        const freshTask = this.deps.taskPlanning.getTask(task.id);
        await this.deps.onTaskFinished?.(task.id, freshTask);
      }
    } else if (
      opts?.allowAutoFallbackApply &&
      !hasActiveSubwork &&
      !uiVerifyBlocked &&
      !deliveryNeedsHuman &&
      !screenNeedsHuman &&
      !screenUiBlocked &&
      delivery.state === "awaiting_closeout" &&
      delivery.phase !== "needs_human" &&
      delivery.phase !== "ui_blocked" &&
      delivery.deliveryEngine?.status !== "needs_human" &&
      delivery.uiVerify?.blocked !== true &&
      (pendingRunId || onUnmergedFeatureBranch) &&
      terminalIdle &&
      effectivePolicy.autoFallbackApply &&
      (effectivePolicy.closeoutMode === "auto_merge" || effectivePolicy.closeoutMode === "auto_merge_push") &&
      !this.attemptedFallbackRuns.has(`${task.id}:${pendingRunId || headSha || "branch"}`) &&
      !this.applyingTasks.has(task.id)
    ) {
      const verifyCmd = directVerifyCommand(direct.herdrFlowParams?.verify, task.verifyCommand, effectivePolicy.defaultVerifyCommand);
      const fallbackKey = `${task.id}:${pendingRunId || headSha || "branch"}`;
      if (verifyCmd || (onUnmergedFeatureBranch && newDirtyFiles.length === 0)) {
        this.attemptedFallbackRuns.add(fallbackKey);
        try {
          const applied = await this.applyCloseout(task.id, { triggeredBy: "auto_fallback" });
          return {
            taskId: task.id,
            channel: direct.channel,
            status: applied.stage === "finish" ? "done" : status,
            rawState,
            executorName: direct.executorName,
            repoPath: direct.repoPath,
            herdrTerminal: direct.herdrTerminal ?? null,
            herdrSpaceName: direct.herdrSpaceName ?? null,
            botTaskId: direct.botTaskId ?? null,
            screen: screen || "（终端暂无输出）",
            delivery: applied.delivery,
            deliveryPolicy: effectivePolicy,
            autoFinished: applied.stage === "finish",
            updatedAt: nowIso(),
          };
        } catch {
          // Verification failed or closeout failed; failure state is persisted in applyCloseout
          const latest = extractTaskPipelineMetadata(this.deps.taskPlanning.getTask(task.id).metadata, task.sourceRef).directDispatch;
          if (latest?.delivery) delivery = latest.delivery;
          if (latest?.delivery?.state === "verify_failed" || latest?.delivery?.phase === CAPABILITY_EVAL_DEGRADED) {
            status = "failed";
          } else if (latest?.delivery?.phase === "needs_human") {
            status = "blocked";
          }
        }
      }
    }

    return {
      taskId: task.id,
      channel: direct.channel,
      status,
      rawState,
      executorName: direct.executorName,
      repoPath: direct.repoPath,
      herdrTerminal: direct.herdrTerminal ?? null,
      herdrSpaceName: direct.herdrSpaceName ?? null,
      botTaskId: direct.botTaskId ?? null,
      screen: screen || "（终端暂无输出）",
      delivery,
      deliveryPolicy: effectivePolicy,
      autoFinished,
      updatedAt: now,
    };
  }

  async applyCloseout(taskId: string, opts?: ApplyCloseoutOptions): Promise<ApplyCloseoutResult> {
    if (this.dispatchingTasks.has(taskId) || this.sendingFollowups.has(taskId)) throw new ApiError(409, "workspace_busy", "执行会话正在切换，请稍后交付。");
    if (this.applyingTasks.has(taskId)) {
      throw new ApiError(409, "closeout_in_progress", "该任务正在执行复验与落盘合并，请稍候。");
    }
    this.applyingTasks.add(taskId);
    try {
      let task = this.deps.taskPlanning.getTask(taskId);
      const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      if (!pipe.directDispatch) {
        throw new ApiError(404, "no_direct_dispatch", "该任务尚未通过 Herdr / Bot 直发。");
      }
      let direct: CapabilityDispatchRecord = pipe.directDispatch;
      if (direct.status === "queued") throw new ApiError(409, "dispatch_queued", "任务仍在等待执行槽位。");
      const repoPath = direct.repoPath || this.resolveTaskRepoPath(task);
      const pendingRunId = direct.delivery?.pendingRunId ?? extractPendingCloseoutRunId(direct.lastScreen ?? "");
      const activeRunId =
        pendingRunId ??
        direct.activeRunId ??
        direct.delivery?.activeRunId ??
        this.deps.ledger?.resolveRunForTask({
          taskId,
          herdrTerminal: direct.herdrTerminal,
          repoPath,
          dispatchedAt: direct.dispatchedAt,
          explicitRunId: null,
        }) ??
        null;
      const useV3Deliver = Boolean(
        activeRunId &&
          (this.deps.ledger || opts?.approveDeliver || opts?.resumeDeliveryId || direct.delivery?.deliveryEngine),
      );
      const effectiveRunId = pendingRunId ?? (useV3Deliver ? activeRunId : null);
      const ppeng = isPpengAgentCoreTarget(ppengTaskTarget(task, repoPath, direct.delivery?.prUrl ?? pipe.execution?.closeout?.prUrl));
      const validRepoPath = Boolean(repoPath && isAbsolute(repoPath) && existsSync(repoPath));
      const pendingTarget = ppeng && effectiveRunId && validRepoPath ? readPpengGateCloseoutTarget(repoPath, effectiveRunId) : null;

      const closeoutFlow = direct.herdrFlowParams ?? pipe.herdrFlow ?? {};
      const registered = this.registeredVerify(task, closeoutFlow);
      if (registered.conflict) {
        throw new ApiError(409, "verify_command_conflict", "请求中的验收命令与资产档案登记不一致");
      }
      const policy = this.gatedDeliveryPolicy(task, closeoutFlow, Boolean(pipe.protectedRepo));
      const env = this.enrichedEnv();
      const enrichedPath = env.PATH ?? "";
      const isProtected = policy.protectedRepo || policy.closeoutMode === "open_pr";
      const shouldPush = opts?.push ?? (policy.autoPush || policy.closeoutMode === "auto_merge_push");
      const targetBranch = direct.baseBranch?.trim() || "main";
      const scope = (task.project || "opc").replace(/[^a-zA-Z0-9._/-]+/g, "-").slice(0, 40) || "opc";
      const subject = `feat(${scope}): ${task.title.replace(/\s+/g, " ").trim().slice(0, 72)}`;
      const workBranchForTask = `opc/${task.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(-12)}`;
      const runGit = (args: string[], timeout: number) => this.exec()("git", ["-C", repoPath, ...args], { timeout, env });
      const commitEdits = async () => {
        await runGit(["add", "-A"], 15_000);
        await runGit(["commit", "-m", subject], 20_000);
      };
      const refresh = () => {
        const fresh = this.refreshDeliverySnapshot(task, direct);
        if (fresh.failure) throw fresh.failure;
        task = fresh.task;
        direct = fresh.direct;
      };
      const rejectChangedTarget = (): never => {
        refresh();
        const error = ppeng
          ? new ApiError(422, CAPABILITY_EVAL_DEGRADED, "能力评估门禁未通过：验收期间交付提交或工作树发生变化")
          : new ApiError(409, "closeout_target_changed", "验收期间交付提交或工作树发生变化，请重试");
        if (ppeng) this.persistCapabilityGateFailure(task, direct, error);
        throw error;
      };
      let gitBefore = validRepoPath && (!effectiveRunId || pendingTarget) ? await this.inspectGitState(repoPath, true) : null;
      let evaluatedSha = pendingTarget?.sha ?? gitBefore?.headSha ?? undefined;
      const evaluate = async () => {
        const gateError = await this.capabilityGateError(task, direct, { repoPath, targetSha: evaluatedSha, closeoutRunId: effectiveRunId });
        refresh();
        if (gateError) {
          this.persistCapabilityGateFailure(task, direct, gateError);
          throw gateError;
        }
      };
      if (ppeng && !effectiveRunId && gitBefore?.dirtyFiles.length &&
        ![direct.capabilityEvalVerdict, direct.delivery?.auditVerdict].some(isPpengDegradedVerdict)) {
        // Prepare a candidate away from the target branch, then evaluate its committed tree.
        refresh();
        if (!gitBefore.branch || gitBefore.branch === targetBranch || gitBefore.branch === "main" || gitBefore.branch === "master") {
          await runGit(["checkout", "-b", workBranchForTask], 10_000);
        }
        await commitEdits();
        gitBefore = await this.inspectGitState(repoPath, true);
        if (!gitBefore.isRepo || gitBefore.dirtyFiles.length > 0) rejectChangedTarget();
        evaluatedSha = gitBefore.headSha ?? undefined;
      }
      await evaluate();
      if (!validRepoPath) throw new ApiError(400, "invalid_repo_path", `目标工作目录不存在：${repoPath || "未配置"}`);
      if ((!effectiveRunId || pendingTarget) && !gitBefore?.isRepo) {
        throw new ApiError(400, "not_git_repo", `目录不是 Git 仓库，无法执行合并：${repoPath}`);
      }
      if (ppeng && effectiveRunId && !pendingTarget) rejectChangedTarget();

      const pendingGitBefore = pendingTarget ? await this.inspectGitState(pendingTarget.cwd, true) : null;
      if (pendingTarget && (pendingGitBefore?.headSha !== evaluatedSha || pendingGitBefore?.dirtyFiles.length)) rejectChangedTarget();
      const verifyCmd = registered.command || policy.defaultVerifyCommand?.trim() || "";
      let verified = false;
      let verifyOutput: string | null = null;

      // Step 1: Correctness Gate — always run verifyCommand first unless explicitly skipped
      if (verifyCmd && !opts?.skipVerify) {
        const shellBin = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
        const cmdScript =
          shellBin === "/bin/zsh"
            ? `[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" >/dev/null 2>&1; export PATH="$PATH:$1"; eval "$2"`
            : `export PATH="$PATH:$1"; eval "$2"`;
        try {
          const { stdout, stderr } = await this.exec()(shellBin, ["-lc", cmdScript, "--", enrichedPath, verifyCmd], {
            cwd: pendingTarget?.cwd ?? repoPath,
            timeout: VERIFY_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
            env,
          });
          verified = true;
          verifyOutput = `${stdout}\n${stderr}`.trim().slice(-2000) || "验收命令退出码 0";
        } catch (err) {
          refresh();
          const errObj = err as { stdout?: string; stderr?: string; message?: string };
          const output = `${errObj.stdout ?? ""}\n${errObj.stderr ?? ""}\n${errObj.message ?? ""}`.trim().slice(-2000);
          const failedDelivery: DirectDispatchDeliveryInfo = {
            ...(direct.delivery ?? { state: "verify_failed", checkedAt: nowIso() }),
            state: "verify_failed",
            verifyPassed: false,
            verifyOutput: output,
            summary: `复验未通过，已阻止自动合并：${verifyCmd}`,
            checkedAt: nowIso(),
          };
          this.persistDirectDispatch(task, { ...direct, delivery: failedDelivery, updatedAt: nowIso() });
          throw new ApiError(422, "verify_failed", `验收命令未通过，已阻止合并：${output.slice(0, 400)}`);
        }
      }

      if (gitBefore) {
        const afterVerify = await this.inspectGitState(repoPath, true);
        if (!afterVerify.isRepo || afterVerify.headSha !== gitBefore.headSha || afterVerify.branch !== gitBefore.branch ||
          afterVerify.dirtyFiles.join("\0") !== gitBefore.dirtyFiles.join("\0")) rejectChangedTarget();
      }
      if (pendingTarget && effectiveRunId) {
        const afterVerify = await this.inspectGitState(pendingTarget.cwd, true);
        const currentTarget = readPpengGateCloseoutTarget(repoPath, effectiveRunId);
        if (afterVerify.headSha !== evaluatedSha || afterVerify.dirtyFiles.length > 0 ||
          !currentTarget || currentTarget.sha !== evaluatedSha || currentTarget.cwd !== pendingTarget.cwd || currentTarget.base !== pendingTarget.base) {
          rejectChangedTarget();
        }
      }
      refresh();

      // Step 2: Execute closeout (hflow deliver / closeout --apply if effectiveRunId exists, else safe git commit / PR)
      let usedRunId: string | null = null;
      let prUrl: string | null = direct.delivery?.prUrl ?? task.prUrl ?? null;
      let step2DeliveryEngine: HflowDeliverySummary | null = null;
      let step2UiVerify: UiVerifyGateSummary | null = null;
      let step2Status = "";

      if (effectiveRunId) {
        usedRunId = effectiveRunId;
        const hflow = this.hflowBinary(enrichedPath);
        const resumeId = opts?.resumeDeliveryId?.trim() || null;
        const args = useV3Deliver
          ? [
              "-C",
              repoPath,
              "deliver",
              "--run",
              effectiveRunId,
              ...(resumeId ? ["--resume", resumeId] : ["--approve"]),
              "--no-inbox",
              "--json",
            ]
          : [
              "-C",
              repoPath,
              "closeout",
              "--run",
              effectiveRunId,
              "--apply",
              "--json",
              ...(isProtected ? ["--protected"] : []),
              ...(shouldPush ? ["--auto-push"] : []),
            ];

        let hflowStdout = "";
        let hflowStderr = "";
        let hflowExecError: unknown = null;
        try {
          const res = await this.exec()(hflow, args, {
            cwd: repoPath,
            timeout: CLOSEOUT_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
            env,
          });
          hflowStdout = res.stdout;
          hflowStderr = res.stderr;
        } catch (err) {
          hflowExecError = err;
          const errObj = err as { stdout?: string; stderr?: string; message?: string };
          hflowStdout = errObj.stdout ?? "";
          hflowStderr = errObj.stderr ?? "";
        }

        const parsed = parseHflowJsonOutput(hflowStdout, hflowStderr);
        const parsedUiVerify = normalizeUiVerifySummary(parsed?.ui_verify ?? parsed?.uiVerify);
        const ledgerUiVerify = this.deps.ledger?.readUiVerifyForRun(effectiveRunId) ?? null;
        const latestUiVerify = parsedUiVerify ?? ledgerUiVerify ?? direct.delivery?.uiVerify ?? null;
        const ledgerDeliveryEngine = this.deps.ledger?.readLatestDeliveryForRun(effectiveRunId) ?? null;
        const latestDeliveryEngine = ledgerDeliveryEngine ?? direct.delivery?.deliveryEngine ?? null;
        step2DeliveryEngine = latestDeliveryEngine;
        step2UiVerify = latestUiVerify;

        const parsedStatus = typeof parsed?.status === "string" ? parsed.status.trim().toLowerCase() : "";
        step2Status = parsedStatus;
        const parsedOkFalse = parsed?.ok === false;
        const combinedOutput = cleanAnsi(`${hflowStdout}\n${hflowStderr}`);
        const parsedUiBlocked =
          parsedUiVerify?.blocked === true ||
          parsed?.code === "ui_verify_blocked" ||
          parsed?.error === "ui_verify_blocked" ||
          /UI\s+VERIFY\s+BLOCKED|UI\s+verification\s+blocked/i.test(combinedOutput);
        const isUiBlockedFailure =
          parsedUiBlocked ||
          (Boolean(hflowExecError || parsedOkFalse || parsedStatus === "failed" || parsedStatus === "needs_fix") &&
            latestUiVerify?.blocked === true);
        const isNeedsHuman =
          parsedStatus === "needs_human" ||
          parsed?.code === "needs_human" ||
          parsed?.error === "needs_human" ||
          (!isUiBlockedFailure &&
            Boolean(hflowExecError || parsedOkFalse) &&
            (latestDeliveryEngine?.status === "needs_human" || /DELIVERY\s*\[needs_human\]/i.test(combinedOutput)));
        const isFailedStatus =
          Boolean(hflowExecError) ||
          parsedOkFalse ||
          parsedStatus === "failed" ||
          parsedStatus === "needs_fix" ||
          parsedStatus === "aborted" ||
          isUiBlockedFailure ||
          isNeedsHuman;

        if (isFailedStatus) {
          const failNow = nowIso();
          const parsedEscalation = asRecord(parsed?.escalation);
          const parsedEscalationPrompt =
            typeof parsedEscalation?.prompt === "string" && parsedEscalation.prompt.trim()
              ? parsedEscalation.prompt.trim()
              : null;
          const parsedMsg =
            (typeof parsed?.summary === "string" && parsed.summary.trim()) ||
            (typeof parsed?.reason === "string" && parsed.reason.trim()) ||
            (typeof parsed?.message === "string" && parsed.message.trim()) ||
            (typeof parsed?.error === "string" && parsed.error.trim()) ||
            "";
          const errMessage =
            hflowExecError instanceof Error
              ? hflowExecError.message
              : hflowExecError
                ? String(hflowExecError)
                : "";
          const rawDetail = `${hflowStderr}\n${hflowStdout}\n${errMessage}`.trim();

          if (isUiBlockedFailure) {
            const uiSummary =
              latestUiVerify?.reason ||
              parsedMsg ||
              (latestUiVerify && latestUiVerify.p0Count > 0
                ? `UI 终验存在 ${latestUiVerify.p0Count} 个 P0 阻断项`
                : "UI 终验阻断，禁止自动合并");
            const persistedUiVerify: UiVerifyGateSummary = latestUiVerify ?? {
              state: "blocked",
              blocked: true,
              verdictId: null,
              subjectSha: null,
              p0Count: 0,
              p1Count: 0,
              videoPath: null,
              videoAvailable: false,
              durationMs: null,
              manifestId: null,
              reason: uiSummary,
              findings: [],
            };
            const failedDelivery: DirectDispatchDeliveryInfo = {
              ...(direct.delivery ?? { state: "verify_failed", checkedAt: failNow }),
              state: "verify_failed",
              phase: "ui_blocked",
              verifyPassed: false,
              activeRunId: effectiveRunId,
              pendingRunId: effectiveRunId,
              uiVerify: persistedUiVerify,
              deliveryEngine: latestDeliveryEngine,
              summary: uiSummary,
              checkedAt: failNow,
            };
            this.persistDirectDispatch(task, {
              ...direct,
              activeRunId: effectiveRunId,
              status: "failed",
              delivery: failedDelivery,
              updatedAt: failNow,
            });
            throw new ApiError(422, "ui_verify_blocked", `UI 终验阻断：${uiSummary.slice(0, 400)}`);
          }

          if (isNeedsHuman) {
            const humanSummary =
              parsedEscalationPrompt ||
              parsedMsg ||
              latestDeliveryEngine?.escalation?.prompt ||
              latestDeliveryEngine?.summary ||
              "自主交付等待人工确认（needs_human）";
            const humanDelivery: DirectDispatchDeliveryInfo = {
              ...(direct.delivery ?? { state: "awaiting_closeout", checkedAt: failNow }),
              state: "awaiting_closeout",
              phase: "needs_human",
              activeRunId: effectiveRunId,
              pendingRunId: effectiveRunId,
              deliveryEngine: latestDeliveryEngine,
              uiVerify: latestUiVerify,
              summary: humanSummary,
              checkedAt: failNow,
            };
            this.persistDirectDispatch(task, {
              ...direct,
              activeRunId: effectiveRunId,
              status: "blocked",
              delivery: humanDelivery,
              updatedAt: failNow,
            });
            throw new ApiError(409, "delivery_needs_human", humanSummary.slice(0, 400));
          }

          const detail = (parsedMsg || rawDetail).slice(0, 500);
          const failedDelivery: DirectDispatchDeliveryInfo = {
            ...(direct.delivery ?? { state: "verify_failed", checkedAt: failNow }),
            state: "verify_failed",
            phase: "hflow_closeout_failed",
            verifyPassed: false,
            activeRunId: effectiveRunId,
            pendingRunId: effectiveRunId,
            uiVerify: latestUiVerify,
            deliveryEngine: latestDeliveryEngine,
            summary: detail || (useV3Deliver ? "hflow deliver 失败" : "hflow closeout --apply 失败"),
            checkedAt: failNow,
          };
          this.persistDirectDispatch(task, {
            ...direct,
            activeRunId: effectiveRunId,
            status: "failed",
            delivery: failedDelivery,
            updatedAt: failNow,
          });
          throw new ApiError(
            502,
            "hflow_closeout_failed",
            `${useV3Deliver ? "hflow deliver" : "hflow closeout --apply"} 失败：${detail}`,
          );
        }

        const parsedPrUrl =
          (typeof parsed?.pr_url === "string" && parsed.pr_url.trim()) ||
          (typeof parsed?.prUrl === "string" && parsed.prUrl.trim()) ||
          null;
        prUrl = parsedPrUrl ?? extractPrUrlFromText(hflowStdout) ?? latestDeliveryEngine?.prUrl ?? prUrl;
      } else {
        if (!gitBefore?.isRepo || !evaluatedSha) {
          throw new ApiError(400, "not_git_repo", `目录不是 Git 仓库，无法执行合并：${repoPath}`);
        }
        const currentBranch = gitBefore.branch?.trim() || "";
        const workBranch = isProtected && (!currentBranch || currentBranch === targetBranch || currentBranch === "main" || currentBranch === "master")
          ? workBranchForTask : currentBranch;
        let mergeSha = evaluatedSha;
        if (gitBefore.dirtyFiles.length > 0) {
          // Only ungated repositories retain the legacy verification of uncommitted changes.
          if (ppeng) rejectChangedTarget();
          if (isProtected && workBranch !== currentBranch) await runGit(["checkout", "-b", workBranch], 10_000);
          await commitEdits();
          const prepared = await this.inspectGitState(repoPath, true);
          if (!prepared.headSha || prepared.dirtyFiles.length > 0) rejectChangedTarget();
          mergeSha = prepared.headSha ?? evaluatedSha;
        }

        if (isProtected) {
          if (gitBefore.dirtyFiles.length > 0 || (currentBranch !== targetBranch && !prUrl)) {
            await runGit(["push", "origin", `${mergeSha}:refs/heads/${workBranch}`], 45_000);
            const { stdout: prOut } = await this.exec()(
              "gh",
              ["pr", "create", "--head", workBranch, "--base", targetBranch, "--title", subject, "--body", `OPC OS 自动交付任务 ${task.id}`],
              { cwd: repoPath, timeout: 30_000, env },
            );
            prUrl = extractPrUrlFromText(prOut) ?? prUrl;
          }
        } else {
          if (currentBranch !== targetBranch) {
            await runGit(["checkout", targetBranch], 15_000);
            // A feature branch can advance after verification, so land the evaluated object directly.
            try {
              await runGit(["merge", "--no-edit", mergeSha], 20_000);
            } catch (mergeErr) {
              await runGit(["merge", "--abort"], 10_000).catch(() => {});
              await runGit(currentBranch ? ["checkout", currentBranch] : ["checkout", "--detach", mergeSha], 10_000).catch(() => {});
              const errObj = mergeErr as { stderr?: string; stdout?: string; message?: string };
              const detail = `${errObj.stderr ?? ""}\n${errObj.stdout ?? ""}\n${errObj.message ?? ""}`.trim().slice(0, 400);
              throw new ApiError(409, "merge_conflict", `特性分支 ${currentBranch} 合入 ${targetBranch} 冲突，已中止并保留现场：${detail}`);
            }
            if (currentBranch) await runGit(["branch", "-d", currentBranch], 10_000).catch(() => {});
          }
          if (shouldPush) {
            await runGit(["push"], 45_000);
          }
        }
      }

      // Step 3: Re-read Git state and sync Finish / PR state
      const gitAfter = await this.inspectGitState(repoPath);
      refresh();
      const now = nowIso();
      const finalActiveRunId = effectiveRunId ?? direct.activeRunId ?? direct.delivery?.activeRunId ?? null;
      const finalDeliveryEngine =
        (finalActiveRunId ? this.deps.ledger?.readLatestDeliveryForRun(finalActiveRunId) : null) ??
        step2DeliveryEngine ??
        direct.delivery?.deliveryEngine ??
        null;
      const finalUiVerify =
        (finalActiveRunId ? this.deps.ledger?.readUiVerifyForRun(finalActiveRunId) : null) ??
        step2UiVerify ??
        direct.delivery?.uiVerify ??
        null;
      const landedAsPr = Boolean(
        prUrl && (isProtected || step2Status === "pr_waiting" || finalDeliveryEngine?.status === "pr_waiting"),
      );
      const delivery: DirectDispatchDeliveryInfo = {
        state: landedAsPr ? "pr_open" : "merged",
        baseSha: direct.baseSha ?? null,
        headSha: gitAfter.headSha,
        branch: gitAfter.branch ?? direct.baseBranch ?? null,
        commitSha: gitAfter.headSha,
        commitSubject: gitAfter.commitSubject,
        prUrl,
        pendingRunId: null,
        activeRunId: finalActiveRunId,
        dirtyFiles: gitAfter.dirtyFiles,
        verifyPassed: verifyCmd ? verified : direct.delivery?.verifyPassed ?? null,
        verifyOutput,
        deliveryEngine: finalDeliveryEngine,
        uiVerify: finalUiVerify,
        summary: landedAsPr
          ? `已复验并创建 PR：${prUrl}`
          : `已复验并落盘合并 ${gitAfter.headSha?.slice(0, 7) ?? ""}${shouldPush ? "（已 push）" : ""}`,
        checkedAt: now,
      };

      const closeoutRecord: CloseoutState = {
        policy: isProtected ? "open_pr" : "auto_merge",
        status: landedAsPr ? "pr_open" : "cleaned",
        commitSha: gitAfter.headSha,
        targetBranch: gitAfter.branch ?? direct.baseBranch ?? "main",
        workBranch: gitAfter.branch ?? null,
        prUrl,
        cleanedWorktrees: true,
        cleanedBranches: !landedAsPr,
        cleanedTempDirs: true,
        cleanedTerminals: Boolean(usedRunId),
        summary: delivery.summary ?? null,
        completedAt: now,
      };

      const nextStatus: PlanningTask["status"] = landedAsPr ? "pr_open" : "done";
      const nextDirect: DirectHerdrDispatchRecord = {
        ...direct,
        activeRunId: finalActiveRunId,
        status: landedAsPr ? "running" : "done",
        deliveryPolicy: policy,
        delivery,
        updatedAt: now,
      };
      this.persistDirectDispatch(task, nextDirect, nextStatus, closeoutRecord, prUrl);
      if (!landedAsPr) {
        if (policy.autoCleanupHerdrTab) await this.closeTaskHerdrTab(task.id);
        await this.deps.onTaskFinished?.(task.id, this.deps.taskPlanning.getTask(task.id));
      }
      return {
        ok: true,
        task: this.deps.taskPlanning.getTask(task.id),
        stage: landedAsPr ? "working" : "finish",
        delivery,
        usedRunId,
        verified,
      };
    } finally {
      this.applyingTasks.delete(taskId);
    }
  }

  async waiveUiVerify(
    taskId: string,
    reason: string,
  ): Promise<{
    ok: true;
    taskId: string;
    runId: string;
    uiVerify: UiVerifyGateSummary;
    delivery: DirectDispatchDeliveryInfo;
    task: PlanningTask;
  }> {
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      throw new ApiError(400, "waive_reason_required", "放行 UI 终验必须填写原因");
    }
    const task = this.deps.taskPlanning.getTask(taskId);
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const direct = pipe.directDispatch;
    if (!direct) {
      throw new ApiError(404, "no_direct_dispatch", "该任务尚未通过 Herdr / Bot 直发。");
    }
    const repoPath = direct.repoPath || this.resolveTaskRepoPath(task);
    if (!repoPath) {
      throw new ApiError(400, "missing_repo_path", "无法确定任务对应的仓库路径，无法执行 UI 终验放行。");
    }
    const runId =
      direct.delivery?.pendingRunId ??
      direct.delivery?.activeRunId ??
      direct.activeRunId ??
      extractPendingCloseoutRunId(direct.lastScreen ?? "") ??
      this.deps.ledger?.resolveRunForTask({
        taskId,
        herdrTerminal: direct.herdrTerminal,
        repoPath,
        dispatchedAt: direct.dispatchedAt,
        explicitRunId: null,
      }) ??
      null;
    if (!runId) {
      throw new ApiError(400, "missing_run_id", "未找到关联的 hflow runId，无法执行 UI 终验放行。");
    }

    const env = this.enrichedEnv();
    const hflow = this.hflowBinary(env.PATH ?? "");
    let stdout = "";
    let stderr = "";
    try {
      const res = await this.exec()(
        hflow,
        ["-C", repoPath, "ui-verify", "waive", "--run", runId, "--reason", trimmedReason, "--json"],
        {
          cwd: existsSync(repoPath) ? repoPath : undefined,
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env,
        },
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      const errObj = err as { stdout?: string; stderr?: string; message?: string };
      const detail = `${errObj.stderr ?? ""}\n${errObj.stdout ?? ""}\n${errObj.message ?? ""}`.trim().slice(0, 400);
      throw new ApiError(502, "ui_verify_waive_failed", `hflow ui-verify waive 失败：${detail}`);
    }

    const parsed = parseHflowJsonOutput(stdout, stderr);
    if (parsed?.ok === false) {
      const detail =
        (typeof parsed.reason === "string" && parsed.reason.trim()) ||
        (typeof parsed.message === "string" && parsed.message.trim()) ||
        (typeof parsed.error === "string" && parsed.error.trim()) ||
        stdout.trim().slice(0, 400);
      throw new ApiError(502, "ui_verify_waive_failed", `hflow ui-verify waive 失败：${detail}`);
    }

    const ledgerUi = this.deps.ledger?.readUiVerifyForRun(runId) ?? null;
    const parsedUi = normalizeUiVerifySummary(parsed?.ui_verify ?? parsed?.uiVerify ?? parsed);
    const baseUi = ledgerUi ?? parsedUi ?? direct.delivery?.uiVerify ?? null;
    const uiVerify: UiVerifyGateSummary = {
      verdictId: baseUi?.verdictId ?? null,
      subjectSha: baseUi?.subjectSha ?? null,
      p0Count: baseUi?.p0Count ?? 0,
      p1Count: baseUi?.p1Count ?? 0,
      videoPath: baseUi?.videoPath ?? null,
      videoAvailable: baseUi?.videoAvailable ?? false,
      durationMs: baseUi?.durationMs ?? null,
      manifestId: baseUi?.manifestId ?? null,
      waivedBy: baseUi?.waivedBy ?? null,
      reason: baseUi?.reason ?? null,
      findings: baseUi?.findings ?? [],
      state: "waived",
      blocked: false,
      waiveReason: trimmedReason,
    };

    const now = nowIso();
    const prevDelivery = direct.delivery ?? { state: "awaiting_closeout" as const, checkedAt: now };
    const wasUiBlockedOrFailed = prevDelivery.phase === "ui_blocked" || prevDelivery.state === "verify_failed";
    const delivery: DirectDispatchDeliveryInfo = {
      ...prevDelivery,
      state: wasUiBlockedOrFailed ? "awaiting_closeout" : prevDelivery.state,
      phase: wasUiBlockedOrFailed ? "ui_waived" : prevDelivery.phase ?? "ui_waived",
      verifyPassed: prevDelivery.phase === "ui_blocked" ? null : prevDelivery.verifyPassed,
      activeRunId: runId,
      pendingRunId: prevDelivery.pendingRunId ?? runId,
      uiVerify,
      summary: `UI 终验已人工放行：${trimmedReason}`,
      checkedAt: now,
    };

    this.attemptedFallbackRuns.delete(`${task.id}:${runId}`);

    const freshTask = this.deps.taskPlanning.getTask(taskId);
    const freshDirect = extractTaskPipelineMetadata(freshTask.metadata, freshTask.sourceRef).directDispatch ?? direct;
    const nextTaskStatus: PlanningTask["status"] | undefined =
      freshTask.status === "failed" ? "in_progress" : undefined;
    const nextDirectStatus: DirectHerdrDispatchRecord["status"] =
      freshDirect.status === "failed" || freshDirect.status === "blocked" ? "running" : freshDirect.status;

    this.persistDirectDispatch(
      freshTask,
      {
        ...freshDirect,
        activeRunId: runId,
        status: nextDirectStatus,
        delivery,
        updatedAt: now,
      },
      nextTaskStatus,
    );

    return {
      ok: true as const,
      taskId,
      runId,
      uiVerify,
      delivery,
      task: this.deps.taskPlanning.getTask(taskId),
    };
  }

  private appendCallbackEvent(
    existing: DirectCallbackEventRecord[] | undefined,
    evt: DirectCallbackEventRecord,
  ): DirectCallbackEventRecord[] {
    const next = [...(Array.isArray(existing) ? existing : []), evt];
    return next.slice(-MAX_CALLBACK_EVENTS);
  }

  async handleCallback(
    taskId: string,
    suppliedToken: string,
    rawBody: Record<string, unknown>,
  ): Promise<DirectCallbackResult> {
    let task = this.deps.taskPlanning.getTask(taskId);
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const stored = pipe.directDispatch as CapabilityDispatchRecord | null;
    if (!stored || !stored.callbackTokenHash) {
      throw new ApiError(401, "callback_unauthorized", "该任务未启用反钩子回调或回调凭证不存在");
    }
    if (!verifyCallbackToken(suppliedToken, stored.callbackTokenHash)) {
      throw new ApiError(401, "callback_unauthorized", "反钩子回调凭证无效");
    }

    const rawEvent = typeof rawBody.event === "string" ? rawBody.event.trim() : "";
    if (!(DIRECT_CALLBACK_EVENTS as readonly string[]).includes(rawEvent)) {
      throw new ApiError(400, "invalid_callback_event", `不支持的反钩子事件类型：${rawEvent || "空"}`);
    }
    const event = rawEvent as DirectCallbackEvent;
    const degradedVerdict = [rawBody.capabilityEvalVerdict, rawBody.evalVerdict, rawBody.auditVerdict].find(isPpengDegradedVerdict);
    const withCallbackVerdict = (snapshot: CapabilityDispatchRecord): CapabilityDispatchRecord =>
      typeof degradedVerdict === "string" ? { ...snapshot, capabilityEvalVerdict: degradedVerdict.trim().slice(0, 60) } : snapshot;
    let direct = withCallbackVerdict(stored);
    const sourceRaw = typeof rawBody.source === "string" ? rawBody.source.trim() : "";
    const source: DirectCallbackEventRecord["source"] =
      sourceRaw === "shell_trap" || sourceRaw === "bot_hook" || sourceRaw === "reconciler" || sourceRaw === "agent_hook"
        ? sourceRaw
        : direct.channel === "agent_home_bot"
          ? "bot_hook"
          : "agent_hook";

    const now = nowIso();
    const payloadSummary = typeof rawBody.summary === "string" && rawBody.summary.trim() ? rawBody.summary.trim().slice(0, 1200) : null;
    const payloadPhase = typeof rawBody.phase === "string" && rawBody.phase.trim() ? rawBody.phase.trim().slice(0, 80) : null;
    const payloadShaRaw = typeof rawBody.commitSha === "string" ? rawBody.commitSha.trim() : "";
    const payloadSha = SHA_RE.test(payloadShaRaw) ? payloadShaRaw : null;
    const payloadBranch = typeof rawBody.branch === "string" && rawBody.branch.trim() ? rawBody.branch.trim().slice(0, 120) : null;
    const payloadPrUrl =
      typeof rawBody.prUrl === "string" && rawBody.prUrl.trim()
        ? extractPrUrlFromText(rawBody.prUrl) ?? rawBody.prUrl.trim().slice(0, 500)
        : null;
    const payloadRunId = typeof rawBody.runId === "string" && rawBody.runId.trim() ? rawBody.runId.trim().slice(0, 120) : null;
    const payloadVerifyPassed = typeof rawBody.verifyPassed === "boolean" ? rawBody.verifyPassed : null;
    const payloadAuditVerdict =
      typeof rawBody.auditVerdict === "string" && rawBody.auditVerdict.trim() ? rawBody.auditVerdict.trim().slice(0, 60) : null;
    const payloadExitCode = typeof rawBody.exitCode === "number" && Number.isInteger(rawBody.exitCode) ? rawBody.exitCode : null;

    const eventRecord: DirectCallbackEventRecord = {
      event,
      source,
      phase: payloadPhase,
      summary: payloadSummary,
      commitSha: payloadSha,
      branch: payloadBranch,
      prUrl: payloadPrUrl,
      runId: payloadRunId,
      exitCode: payloadExitCode,
      at: now,
    };

    // Shell process_exited trap: record event and immediately trigger live Git/Herdr inspection!
    if (event === "process_exited") {
      const nextEvents = this.appendCallbackEvent(direct.callbackEvents, {
        ...eventRecord,
        summary: payloadSummary ?? (payloadExitCode === 0 ? "Herdr 进程正常退出，已触发即时回流核验" : `Herdr 进程异常退出（exit ${payloadExitCode ?? "?"}）`),
      });
      this.persistDirectDispatch(task, {
        ...direct,
        activeRunId: payloadRunId ?? direct.activeRunId ?? null,
        callbackEvents: nextEvents,
        updatedAt: now,
      });
      if (task.status === "done") {
        const curDelivery: DirectDispatchDeliveryInfo = direct.delivery ?? { state: "merged", checkedAt: now };
        return { ok: true, taskId: task.id, event, stage: "finish", status: "done", delivery: curDelivery, autoFinished: false };
      }
      const live = await this.readLiveStatus(task.id, {
        allowAutoFinish: payloadExitCode === 0 || payloadExitCode === null,
        allowAutoFallbackApply: payloadExitCode === 0 || payloadExitCode === null,
      });
      const freshTask = this.deps.taskPlanning.getTask(task.id);
      const latestPipe = extractTaskPipelineMetadata(freshTask.metadata, freshTask.sourceRef);
      const latestDirect = latestPipe.directDispatch as CapabilityDispatchRecord | null;
      const sameDispatch = this.isSameDispatch(direct, latestDirect);
      const latestDelivery = latestDirect?.delivery;
      const latestQa = latestPipe.execution?.qa;
      const failedReceipt = latestDelivery?.state === "verify_failed" || latestDelivery?.verifyPassed === false ||
        latestDelivery?.phase === CAPABILITY_EVAL_DEGRADED || isPpengDegradedVerdict(latestDelivery?.auditVerdict) ||
        isPpengDegradedVerdict(latestDirect?.capabilityEvalVerdict) || latestQa?.verifyPassed === false ||
        isPpengDegradedVerdict(latestQa?.lastVerdict);
      if (payloadExitCode !== null && payloadExitCode !== 0 && freshTask.status !== "done" &&
          live.delivery?.state !== "merged" && !failedReceipt) {
        if (!sameDispatch) throw new ApiError(409, "dispatch_inactive", "执行已停止或被替换");
        const failDelivery: DirectDispatchDeliveryInfo = {
          ...(latestDirect.delivery ?? { state: "verify_failed", checkedAt: now }),
          state: "verify_failed",
          summary: `执行进程非零退出（exit ${payloadExitCode}），未自动合并`,
          checkedAt: now,
        };
        this.persistDirectDispatch(freshTask, { ...latestDirect, status: "failed", delivery: failDelivery, updatedAt: now }, "failed");
        return { ok: true, taskId: task.id, event, stage: "working", status: "failed", delivery: failDelivery, autoFinished: false };
      }
      // The shell reports the child exit before the Herdr terminal itself exits.
      if (
        sameDispatch &&
        !failedReceipt &&
        live.status !== "failed" &&
        live.rawState !== "live/child_workers" &&
        live.delivery?.phase !== "subworkers_running" &&
        (latestDirect.status === "running" || latestDirect.status === "dispatched")
      ) {
        this.persistDirectDispatch(freshTask, { ...latestDirect, status: "done", updatedAt: now });
      }
      return {
        ok: true,
        taskId: task.id,
        event,
        stage: freshTask.status === "done" ? "finish" : "working",
        status: freshTask.status,
        delivery: latestDelivery ?? live.delivery ?? { state: "in_progress", checkedAt: now },
        autoFinished: Boolean(live.autoFinished),
      };
    }

    const effectivePolicy = this.gatedDeliveryPolicy(
      task,
      direct.herdrFlowParams ?? pipe.herdrFlow ?? {},
      Boolean(pipe.protectedRepo),
    );
    const gitSnap = direct.repoPath ? await this.inspectGitState(direct.repoPath) : null;
    const isProtected = effectivePolicy.protectedRepo || effectivePolicy.closeoutMode === "open_pr";
    const dirtyFiles = gitSnap?.dirtyFiles ?? [];
    const currentTask = this.deps.taskPlanning.getTask(taskId);
    const currentDispatch = extractTaskPipelineMetadata(currentTask.metadata, currentTask.sourceRef).directDispatch;
    if (!this.isSameDispatch(direct, currentDispatch)) throw new ApiError(409, "dispatch_inactive", "执行会话已关闭或被替换。");
    task = currentTask;
    let nextDirectStatus: DirectHerdrDispatchRecord["status"] = direct.status;
    let nextTaskStatus: PlanningTask["status"] | undefined;
    let closeoutRecord: CloseoutState | undefined;
    let autoFinished = false;

    const preservePendingOnly = event === "started" || event === "progress";
    const callbackDelivery = (): DirectDispatchDeliveryInfo => ({
      ...(direct.delivery ?? { state: "in_progress", checkedAt: now }),
      phase: payloadPhase ?? event,
      baseSha: direct.baseSha ?? direct.delivery?.baseSha ?? null,
      headSha: gitSnap?.headSha ?? direct.delivery?.headSha ?? null,
      branch: payloadBranch ?? gitSnap?.branch ?? direct.baseBranch ?? null,
      commitSha: payloadSha ?? (gitSnap?.headSha && gitSnap.headSha !== direct.baseSha ? gitSnap.headSha : direct.delivery?.commitSha ?? null),
      commitSubject: gitSnap?.commitSubject ?? direct.delivery?.commitSubject ?? null,
      prUrl: payloadPrUrl ?? direct.delivery?.prUrl ?? task.prUrl ?? null,
      pendingRunId: preservePendingOnly
        ? (direct.delivery?.pendingRunId ?? null)
        : (payloadRunId ?? direct.delivery?.pendingRunId ?? null),
      activeRunId: payloadRunId ?? direct.activeRunId ?? direct.delivery?.activeRunId ?? null,
      dirtyFiles,
      verifyPassed: (event === "pr_open" && payloadVerifyPassed === true ? null : payloadVerifyPassed) ?? direct.delivery?.verifyPassed ?? null,
      auditVerdict: payloadAuditVerdict ?? direct.delivery?.auditVerdict ?? null,
      summary: payloadSummary ?? direct.delivery?.summary ?? null,
      checkedAt: now,
    });
    let delivery = callbackDelivery();

    if (event === "merged" || event === "completed") {
      const callbackOnUnmergedBranch = Boolean(
        !isProtected &&
          gitSnap?.isRepo &&
          direct.baseBranch &&
          gitSnap.branch &&
          gitSnap.branch !== direct.baseBranch,
      );
      if (gitSnap?.isRepo && dirtyFiles.length > 0 && (!delivery.commitSha || delivery.commitSha === direct.baseSha)) {
        // Guard against premature merged/completed callback while uncommitted edits remain
        delivery = {
          ...delivery,
          state: "awaiting_closeout",
          summary: payloadSummary
            ? `${payloadSummary}（检测到 ${dirtyFiles.length} 个未提交改动，已转入待落盘合并）`
            : `收到完成回调但检测到 ${dirtyFiles.length} 个未提交改动，待落盘合并`,
        };
      } else if (callbackOnUnmergedBranch) {
        delivery = {
          ...delivery,
          state: "awaiting_closeout",
          summary: payloadSummary
            ? `${payloadSummary}（当前仍在特性分支 ${gitSnap?.branch}，尚未合入 ${direct.baseBranch}，已转入待合并）`
            : `当前仍在特性分支 ${gitSnap?.branch}，尚未合入 ${direct.baseBranch}，已转入待合并`,
        };
      } else {
        const pendingRunId = delivery.pendingRunId;
        // The dispatch checkout may still be on the baseline while hflow has a separate delivery worktree.
        const targetSha = pendingRunId ? undefined
          : payloadSha && gitSnap?.headSha?.startsWith(payloadSha.toLowerCase()) ? gitSnap.headSha
          : payloadSha ?? gitSnap?.headSha ?? direct.delivery?.commitSha ?? undefined;
        const deliveryRepo = direct.repoPath || this.resolveTaskRepoPath(task);
        const pendingPpengRun = pendingRunId && isPpengAgentCoreTarget(ppengTaskTarget(task, deliveryRepo, delivery.prUrl));
        const pendingTarget = pendingPpengRun && deliveryRepo ? readPpengGateCloseoutTarget(deliveryRepo, pendingRunId) : null;
        const pendingCommitLanded = pendingTarget && gitSnap?.headSha && gitSnap.branch === (direct.baseBranch || "main") &&
          await this.exec()("git", ["-C", deliveryRepo, "merge-base", "--is-ancestor", pendingTarget.sha, gitSnap.headSha], {
            timeout: 3000, env: this.enrichedEnv(),
          }).then(() => true, () => false);
        const error = await this.capabilityGateError(task, { ...direct, delivery }, {
          targetSha: pendingTarget?.sha ?? targetSha, closeoutRunId: pendingRunId, prUrl: delivery.prUrl,
        });
        const fresh = this.refreshDeliverySnapshot(task, stored);
        if (fresh.failure) throw fresh.failure;
        task = fresh.task;
        direct = withCallbackVerdict(fresh.direct);
        nextDirectStatus = direct.status;
        delivery = callbackDelivery();
        if (error) {
          this.persistCapabilityGateFailure(task, {
            ...direct,
            delivery,
            callbackEvents: this.appendCallbackEvent(direct.callbackEvents, {
              ...eventRecord, event: "verify_failed", summary: error.message,
            }),
          }, error);
          throw error;
        }
        if (pendingPpengRun && !pendingCommitLanded) {
          delivery = { ...delivery, state: "awaiting_closeout", summary: `收尾计划 ${pendingRunId} 尚未合入目标分支` };
        } else {
          const commitSha = pendingCommitLanded ? gitSnap?.headSha ?? null : delivery.commitSha ?? null;
          delivery = {
            ...delivery,
            state: "merged",
            pendingRunId: null,
            commitSha,
            verifyPassed: payloadVerifyPassed ?? true,
            summary: payloadSummary ?? (commitSha ? `反钩子确认已合并落盘 ${commitSha.slice(0, 7)}` : "反钩子确认已完成交付"),
          };
          nextDirectStatus = "done";
          closeoutRecord = {
            policy: isProtected && delivery.prUrl ? "open_pr" : "auto_merge",
            status: "cleaned",
            commitSha,
            targetBranch: delivery.branch ?? "main",
            workBranch: delivery.branch ?? null,
            prUrl: delivery.prUrl ?? null,
            cleanedWorktrees: true,
            cleanedBranches: true,
            cleanedTempDirs: true,
            cleanedTerminals: false,
            summary: delivery.summary ?? null,
            completedAt: now,
          };
          if (task.status !== "done") {
            nextTaskStatus = "done";
            autoFinished = true;
          }
        }
      }
    } else if (event === "pr_open") {
      delivery = {
        ...delivery,
        state: "pr_open",
        summary: payloadSummary ?? (delivery.prUrl ? `反钩子回传 PR：${delivery.prUrl}` : "已创建 Pull Request"),
      };
      closeoutRecord = {
        policy: "open_pr",
        status: "pr_open",
        commitSha: delivery.commitSha ?? null,
        targetBranch: direct.baseBranch ?? "main",
        workBranch: delivery.branch ?? null,
        prUrl: delivery.prUrl ?? null,
        cleanedWorktrees: true,
        cleanedBranches: false,
        cleanedTempDirs: true,
        cleanedTerminals: false,
        summary: delivery.summary ?? null,
        completedAt: now,
      };
      if (task.status !== "done") {
        nextTaskStatus = "pr_open";
      }
    } else if (event === "awaiting_closeout") {
      const cbRunId = payloadRunId ?? delivery.pendingRunId ?? delivery.activeRunId ?? null;
      const ledgerDelivery = cbRunId ? (this.deps.ledger?.readLatestDeliveryForRun(cbRunId) ?? null) : null;
      const ledgerUi = cbRunId ? (this.deps.ledger?.readUiVerifyForRun(cbRunId) ?? null) : null;
      const uiBlocked = ledgerUi?.blocked === true;
      const needsHuman = ledgerDelivery?.status === "needs_human";
      delivery = {
        ...delivery,
        state: uiBlocked ? "verify_failed" : "awaiting_closeout",
        phase: uiBlocked ? "ui_blocked" : needsHuman ? "needs_human" : (payloadPhase ?? event),
        pendingRunId: cbRunId,
        activeRunId: cbRunId ?? delivery.activeRunId ?? null,
        deliveryEngine: ledgerDelivery ?? delivery.deliveryEngine ?? null,
        uiVerify: ledgerUi ?? delivery.uiVerify ?? null,
        summary:
          payloadSummary ??
          (uiBlocked
            ? (ledgerUi?.reason ?? "UI 终验阻断，禁止自动合并")
            : needsHuman
              ? (ledgerDelivery?.escalation?.prompt ?? ledgerDelivery?.summary ?? "自主交付等待人工确认（needs_human）")
              : cbRunId
                ? `收尾计划 ${cbRunId} 等待 --apply`
                : "等待落盘合并"),
      };
      if (uiBlocked) {
        nextDirectStatus = "failed";
      } else if (needsHuman) {
        nextDirectStatus = "blocked";
      }
    } else if (event === "verify_failed" || event === "audit_failed" || event === "failed") {
      delivery = {
        ...delivery,
        state: "verify_failed",
        verifyPassed: event === "verify_failed" ? false : delivery.verifyPassed,
        auditVerdict: event === "audit_failed" ? payloadAuditVerdict ?? "FAIL" : delivery.auditVerdict,
        summary: payloadSummary ?? (event === "audit_failed" ? "异构审计未通过，已阻断合并" : "执行或验收失败，已阻断合并"),
      };
      if (event === "failed") {
        nextDirectStatus = "failed";
        if (task.status !== "done") nextTaskStatus = "failed";
      }
    } else if (event === "verify_passed") {
      delivery = { ...delivery, verifyPassed: true, summary: payloadSummary ?? "硬验收已通过" };
    } else if (event === "audit_passed") {
      delivery = { ...delivery, auditVerdict: payloadAuditVerdict ?? "PASS", summary: payloadSummary ?? "异构审计已通过" };
    }

    const updatedRecord: DirectHerdrDispatchRecord = {
      ...direct,
      activeRunId: payloadRunId ?? direct.activeRunId ?? direct.delivery?.activeRunId ?? null,
      status: nextDirectStatus,
      deliveryPolicy: effectivePolicy,
      delivery,
      callbackEvents: this.appendCallbackEvent(direct.callbackEvents, eventRecord),
      updatedAt: now,
    };
    this.persistDirectDispatch(task, updatedRecord, nextTaskStatus, closeoutRecord, delivery.prUrl);

    if (autoFinished || ((event === "merged" || event === "completed") && delivery.state === "merged")) {
      if (effectivePolicy.autoCleanupHerdrTab && !updatedRecord.herdrTabCleaned) {
        await this.closeTaskHerdrTab(task.id, { delayMs: source === "agent_hook" ? this.deps.tabCleanupGraceMs ?? 1500 : 0 });
      }
      if (autoFinished) {
        const freshTask = this.deps.taskPlanning.getTask(task.id);
        await this.deps.onTaskFinished?.(task.id, freshTask);
      }
    } else if (
      event === "awaiting_closeout" &&
      delivery.pendingRunId &&
      delivery.phase !== "needs_human" &&
      delivery.phase !== "ui_blocked" &&
      delivery.deliveryEngine?.status !== "needs_human" &&
      delivery.uiVerify?.blocked !== true &&
      effectivePolicy.autoFallbackApply &&
      (effectivePolicy.closeoutMode === "auto_merge" || effectivePolicy.closeoutMode === "auto_merge_push") &&
      !this.attemptedFallbackRuns.has(`${task.id}:${delivery.pendingRunId}`) &&
      !this.applyingTasks.has(task.id)
    ) {
      const verifyCmd = directVerifyCommand(updatedRecord.herdrFlowParams?.verify, task.verifyCommand, effectivePolicy.defaultVerifyCommand);
      if (verifyCmd) {
        this.attemptedFallbackRuns.add(`${task.id}:${delivery.pendingRunId}`);
        void this.applyCloseout(task.id, { triggeredBy: "auto_fallback" }).catch(() => {});
      }
    }

    const finalTask = this.deps.taskPlanning.getTask(task.id);
    return {
      ok: true,
      taskId: task.id,
      event,
      stage: finalTask.status === "done" ? "finish" : "working",
      status: finalTask.status,
      delivery,
      autoFinished,
    };
  }

  private async reconcileOpenPrTask(task: PlanningTask): Promise<boolean> {
    let pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const prUrl = task.prUrl ?? pipe.directDispatch?.delivery?.prUrl ?? pipe.execution?.closeout?.prUrl ?? null;
    if (!prUrl || !/https?:\/\/github\.com\//i.test(prUrl)) return false;

    const lastChecked = this.lastPrCheckAt.get(task.id) ?? 0;
    if (Date.now() - lastChecked < PR_CHECK_INTERVAL_MS) return false;
    this.lastPrCheckAt.set(task.id, Date.now());

    const env = this.enrichedEnv();
    try {
      const { stdout } = await this.exec()(
        "gh",
        ["pr", "view", prUrl, "--json", "state,mergeCommit,mergedAt"],
        { timeout: 5000, env },
      );
      const parsed = JSON.parse(stdout) as {
        state?: string;
        mergeCommit?: { oid?: string } | null;
        mergedAt?: string | null;
      };
      if (parsed.state !== "MERGED") return false;

      const now = nowIso();
      const beforeDispatch = pipe.directDispatch ?? null;
      const gateError = await this.capabilityGateError(task, beforeDispatch, { targetSha: parsed.mergeCommit?.oid ?? null, prUrl });
      const fresh = this.refreshDeliverySnapshot(task, beforeDispatch);
      if (fresh.failure || fresh.task.status !== "pr_open") return false;
      task = fresh.task;
      pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const direct = fresh.direct;
      if (gateError) {
        this.persistCapabilityGateFailure(task, direct, gateError);
        return false;
      }
      const mergeSha = parsed.mergeCommit?.oid ?? direct?.delivery?.commitSha ?? null;
      const closeout: CloseoutState = {
        policy: "open_pr",
        status: "cleaned",
        commitSha: mergeSha,
        targetBranch: pipe.execution?.closeout?.targetBranch ?? pipe.directDispatch?.baseBranch ?? "main",
        workBranch: pipe.execution?.closeout?.workBranch ?? pipe.directDispatch?.delivery?.branch ?? null,
        prUrl,
        cleanedWorktrees: true,
        cleanedBranches: true,
        cleanedTempDirs: true,
        cleanedTerminals: pipe.directDispatch?.channel !== "herdr_coding_agent" || pipe.directDispatch.herdrTabCleaned === true,
        summary: `GitHub PR 已合入${mergeSha ? `（${mergeSha.slice(0, 7)}）` : ""}`,
        completedAt: parsed.mergedAt ?? now,
      };
      if (direct) {
        const nextDelivery: DirectDispatchDeliveryInfo = {
          ...(direct.delivery ?? { state: "merged", checkedAt: now }),
          state: "merged",
          commitSha: mergeSha,
          prUrl,
          ...(direct.delivery?.phase === CAPABILITY_EVAL_DEGRADED ? { phase: null, verifyPassed: null } : {}),
          summary: closeout.summary,
          checkedAt: now,
        };
        this.persistDirectDispatch(
          task,
          {
            ...direct,
            status: "done",
            delivery: nextDelivery,
            callbackEvents: this.appendCallbackEvent(direct.callbackEvents, {
              event: "merged",
              source: "reconciler",
              commitSha: mergeSha,
              prUrl,
              summary: closeout.summary,
              at: now,
            }),
            updatedAt: now,
          },
          "done",
          closeout,
          prUrl,
        );
        const policy = this.resolveEffectivePolicy(task.project, direct.herdrFlowParams ?? pipe.herdrFlow ?? {}, Boolean(pipe.protectedRepo));
        if (policy.autoCleanupHerdrTab) await this.closeTaskHerdrTab(task.id);
      } else {
        const meta = asRecord(task.metadata) ?? {};
        const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}) };
        const existingExec = (asRecord(meta.execution) ?? asRecord(pipeline.execution)) as Partial<HflowExecutionSnapshot> | null;
        const nextExec: HflowExecutionSnapshot = {
          batchId: existingExec?.batchId ?? null,
          mode: existingExec?.mode ?? "auto",
          subphase: "closing",
          activeNodes: existingExec?.activeNodes ?? [],
          workers: existingExec?.workers ?? [],
          qa: existingExec?.qa ?? {
            riskTier: "medium",
            skipAudit: false,
            round: 0,
            maxRounds: 3,
            escalations: [],
            lastVerdict: null,
            lastSummary: closeout.summary,
            verifyPassed: true,
            auditAgent: null,
            updatedAt: now,
          },
          closeout,
          startedAt: existingExec?.startedAt ?? null,
          updatedAt: now,
        };
        pipeline.execution = nextExec;
        this.deps.taskPlanning.updateTask(task.id, {
          status: "done",
          prUrl,
          metadata: { ...meta, execution: nextExec, pipeline },
        });
      }
      const finished = this.deps.taskPlanning.getTask(task.id);
      await this.deps.onTaskFinished?.(task.id, finished);
      return true;
    } catch {
      return false;
    }
  }

  async reconcileActiveDispatches(maxTasks = 8): Promise<ReconcileSweepResult> {
    const result: ReconcileSweepResult = {
      checked: 0,
      autoFinished: [],
      awaitingCloseout: [],
      prOpened: [],
      errors: [],
    };
    const allTasks = this.deps.taskPlanning.listTasks({ includeSubtasks: false });
    const tasks = allTasks.filter((t) => ["in_progress", "assigned", "review", "pr_open"].includes(t.status));
    for (const task of tasks) {
      if (result.checked >= maxTasks) break;
      if (task.status === "pr_open") {
        result.checked += 1;
        try {
          const merged = await this.reconcileOpenPrTask(task);
          if (merged) result.autoFinished.push(task.id);
        } catch (err) {
          result.errors.push({
            taskId: task.id,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const direct = pipe.directDispatch;
      if (!direct || direct.status === "stopped" || direct.status === "queued") continue;
      result.checked += 1;
      try {
        const live = await this.readLiveStatus(task.id, {
          allowAutoFinish: true,
          allowAutoFallbackApply: true,
        });
        if (live.autoFinished) result.autoFinished.push(task.id);
        else if (live.delivery?.state === "awaiting_closeout") result.awaitingCloseout.push(task.id);
        else if (live.delivery?.state === "pr_open") result.prOpened.push(task.id);
      } catch (err) {
        result.errors.push({
          taskId: task.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Sweep already-finished tasks whose Herdr tab was not yet cleaned (e.g. across restarts or race conditions)
    const finishedUncleaned = allTasks
      .filter((t) => {
        if (!["done", "published", "archived"].includes(t.status)) return false;
        const direct = extractTaskPipelineMetadata(t.metadata, t.sourceRef).directDispatch;
        return Boolean(
          direct &&
            direct.channel === "herdr_coding_agent" &&
            !direct.herdrTabCleaned &&
            (direct.herdrTerminal || direct.herdrTabId),
        );
      })
      .slice(0, maxTasks * 2);
    for (const task of finishedUncleaned) {
      const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const direct = pipe.directDispatch;
      if (!direct) continue;
      const policy = this.resolveEffectivePolicy(task.project, direct.herdrFlowParams ?? pipe.herdrFlow ?? {}, Boolean(pipe.protectedRepo));
      if (!policy.autoCleanupHerdrTab) continue;
      try {
        await this.closeTaskHerdrTab(task.id);
      } catch (err) {
        result.errors.push({
          taskId: task.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.scheduleQueueDrain();
    return result;
  }

  async sendFollowup(taskId: string, message: string, expectedWorkspace?: string): Promise<{ ok: true; channel: DirectHerdrDispatchRecord["channel"] }> {
    if (this.sendingFollowups.has(taskId) || this.dispatchingTasks.has(taskId)) throw new ApiError(409, "workspace_busy", "执行会话正在处理请求，请稍后重试。");
    this.sendingFollowups.add(taskId);
    try {
      return await this.sendFollowupOnce(taskId, message, expectedWorkspace);
    } finally {
      this.sendingFollowups.delete(taskId);
    }
  }

  private async sendFollowupOnce(taskId: string, message: string, expectedWorkspace?: string): Promise<{ ok: true; channel: DirectHerdrDispatchRecord["channel"] }> {
    const trimmed = message.trim();
    if (!trimmed) throw new ApiError(400, "message_required", "指令内容不能为空");
    const task = this.deps.taskPlanning.getTask(taskId);
    const direct = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
    if (expectedWorkspace) this.requireWorkspace(taskId, expectedWorkspace);
    if (!direct) throw new ApiError(404, "no_direct_dispatch", "该任务尚未通过 Herdr / Bot 直发。");
    if (direct.status === "queued") throw new ApiError(409, "dispatch_queued", "任务仍在等待执行槽位。");

    if (direct.channel === "agent_home_bot" && direct.botId && this.deps.homeClient) {
      const key = `opc-followup:${task.id}:${Date.now()}:${randomUUID().slice(0, 8)}`;
      const sent = await this.deps.homeClient.send(direct.botId, trimmed, key);
      this.persistDirectDispatch(task, {
        ...direct,
        botTaskId: sent.id,
        status: mapBotTaskStatus(sent.status),
        updatedAt: nowIso(),
      });
      return { ok: true, channel: "agent_home_bot" };
    }

    if (direct.channel === "herdr_coding_agent" && direct.herdrTerminal) {
      if (!TERMINAL_RE.test(direct.herdrTerminal)) {
        throw new ApiError(400, "invalid_terminal", "无效的 Herdr 终端地址");
      }
      const env = this.enrichedEnv();
      const hc = this.hcBinary(env.PATH ?? "");
      const spec = findCodingAgentAdapter(direct.executorId);
      if (direct.launchAdapterMode === "print_session" && direct.cliSessionId && spec?.buildResumeArgs) {
        let terminalState = "finished";
        try {
          const { stdout: infoRaw } = await this.exec()(hc, ["get", "--json", direct.herdrTerminal], { timeout: 3000, env });
          const parsed = JSON.parse(infoRaw) as { state?: string };
          terminalState = parsed.state ?? "live";
        } catch {
          const presence = (await this.readWorkspaces())(taskId, direct);
          if (presence.process === "unknown") throw new ApiError(503, "workspace_unavailable", "暂时无法确认旧进程状态，请稍后重试。");
          terminalState = presence.process === "ended" ? "finished" : "live";
        }
        if (terminalState === "live") {
          throw new ApiError(
            409,
            "print_session_busy",
            `${direct.executorName} 当前非交互回合正在运行，待回合结束后可自动通过 --resume 续接追问。`,
          );
        }
        if (!direct.herdrTabCleaned) {
          await this.closeTaskHerdrTab(task.id).catch(() => {});
        }
        const cwd = direct.repoPath || this.resolveTaskRepoPath(task);
        const scan = await this.scanExecutors(false);
        const execOpt =
          scan.executors.find((e) => e.id === direct.executorId || e.command === spec.command) ??
          ({
            id: spec.id,
            kind: "coding_agent",
            name: direct.executorName,
            command: spec.command,
            binPath: spec.command,
            available: true,
          } satisfies PipelineExecutorOption);
        const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
        const deliveryPolicy = this.resolveEffectivePolicy(
          task.project,
          direct.herdrFlowParams ?? pipe.herdrFlow ?? {},
          Boolean(pipe.protectedRepo),
        );
        const callbackToken = randomBytes(24).toString("hex");
        const callbackTokenHash = hashCallbackToken(callbackToken);
        const callbackUrl = this.callbackUrlForTask(task.id);
        const gitSnap = cwd ? await this.inspectGitState(resolve(cwd)) : { isRepo: false, headSha: null, branch: null, commitSubject: null, dirtyFiles: [] };
        const now = nowIso();
        this.requireWorkspace(taskId, herdrWorkspaceKey(direct));
        const resumed = await this.launchInHerdr(
          task,
          execOpt,
          cwd,
          trimmed,
          trimmed.slice(0, 600),
          direct.herdrFlowParams ?? {},
          deliveryPolicy,
          gitSnap,
          { url: callbackUrl, token: callbackToken, tokenHash: callbackTokenHash },
          now,
          matchRemoteMachine(normalizeDispatchMachine(direct.herdrFlowParams?.host), scan.herdrMachines),
          { resume: {
            sessionId: direct.cliSessionId, cliArgs: spec.buildResumeArgs(trimmed, cwd, direct.cliSessionId),
            spaceId: direct.herdrSpaceId, spaceName: direct.herdrSpaceName,
          } },
        );
        this.persistDirectDispatch(task, {
          ...resumed,
          baseSha: direct.baseSha ?? resumed.baseSha,
          baseBranch: direct.baseBranch ?? resumed.baseBranch,
          baseDirtyFiles: direct.baseDirtyFiles ?? resumed.baseDirtyFiles,
          callbackEvents: this.appendCallbackEvent(direct.callbackEvents, {
            event: "progress",
            source: "reconciler",
            phase: "resumed",
            summary: `已通过官方 --resume 续接会话 ${direct.cliSessionId.slice(0, 8)} 追问`,
            at: now,
          }),
        }, "in_progress");
        return { ok: true, channel: "herdr_coding_agent" };
      }

      // Never pass --force so blocked permission prompts cannot be auto-bypassed.
      if (expectedWorkspace) {
        const presence = (await this.readWorkspaces())(taskId, direct);
        this.requireWorkspace(taskId, expectedWorkspace);
        if (presence.process !== "live") throw new ApiError(409, "workspace_inactive", "当前没有可交互的终端，请开启新工作区。");
      }
      await this.exec()(hc, ["send", direct.herdrTerminal, trimmed], { timeout: 6000, env });
      this.persistDirectDispatch(task, { ...direct, status: "running", updatedAt: nowIso() });
      return { ok: true, channel: "herdr_coding_agent" };
    }

    throw new ApiError(409, "dispatch_inactive", "没有可发送指令的活跃终端或 Bot。");
  }

  async markDone(taskId: string, summary?: string): Promise<{ task: PlanningTask; stage: "finish" }> {
    const dispatching = this.dispatchingTasks.get(taskId);
    const current = this.deps.taskPlanning.getTask(taskId);
    const currentDispatch = extractTaskPipelineMetadata(current.metadata, current.sourceRef).directDispatch;
    if (dispatching && (currentDispatch?.status !== "queued" || this.launchReservations.has(taskId))) {
      await dispatching.catch(() => {});
    }
    const before = this.deps.taskPlanning.getTask(taskId);
    const beforePipe = extractTaskPipelineMetadata(before.metadata, before.sourceRef);
    const beforeDispatch = beforePipe.directDispatch ?? null;
    const pendingRunId = beforeDispatch?.delivery?.pendingRunId ?? extractPendingCloseoutRunId(beforeDispatch?.lastScreen ?? "");
    const recordedFailure =
      beforeDispatch?.delivery?.state === "verify_failed" ||
      beforeDispatch?.delivery?.verifyPassed === false ||
      beforePipe.execution?.qa?.verifyPassed === false ||
      beforePipe.execution?.qa?.lastVerdict === "reject";
    const gateError = await this.capabilityGateError(before, beforeDispatch, {
      closeoutRunId: pendingRunId,
      targetSha: pendingRunId
        ? undefined
        : beforePipe.execution?.closeout?.commitSha ?? beforeDispatch?.delivery?.commitSha ?? beforeDispatch?.delivery?.headSha ?? undefined,
      explicitCallbackVerdict: recordedFailure ? CAPABILITY_EVAL_DEGRADED : beforePipe.execution?.qa?.lastVerdict,
    });
    const { task, direct, failure } = this.refreshDeliverySnapshot(before, beforeDispatch);
    if (failure) throw failure;
    if (gateError) {
      this.persistCapabilityGateFailure(task, direct, gateError);
      throw gateError;
    }
    const meta = asRecord(task.metadata) ?? {};
    const pipeline = { ...(asRecord(meta.pipeline) ?? {}) };
    const now = nowIso();
    const nextDirect = direct
      ? {
          ...direct,
          status: "done" as const,
          lastScreen: summary?.trim() ? summary.trim() : direct.lastScreen ?? null,
          updatedAt: now,
        }
      : null;
    if (nextDirect) pipeline.directDispatch = nextDirect;
    this.deps.taskPlanning.updateTask(task.id, {
      status: "done",
      metadata: {
        ...meta,
        ...(nextDirect ? { directDispatch: nextDirect } : {}),
        pipeline,
      },
    });
    try {
      await this.closeTaskHerdrTab(task.id);
      const updated = this.deps.taskPlanning.getTask(task.id);
      await this.deps.onTaskFinished?.(task.id, updated);
    } finally {
      this.scheduleQueueDrain();
    }
    return { task: this.deps.taskPlanning.getTask(task.id), stage: "finish" };
  }

  async stopTask(taskId: string): Promise<{ stopped: boolean }> {
    const current = this.deps.taskPlanning.getTask(taskId);
    const currentDispatch = extractTaskPipelineMetadata(current.metadata, current.sourceRef).directDispatch;
    if (currentDispatch?.status === "queued" && !this.launchReservations.has(taskId)) {
      this.persistDirectDispatch(current, { ...currentDispatch, status: "stopped", updatedAt: nowIso() }, "failed");
      this.scheduleQueueDrain();
      return { stopped: true };
    }
    const dispatching = this.dispatchingTasks.get(taskId);
    if (dispatching) await dispatching.catch(() => {});
    const task = this.deps.taskPlanning.getTask(taskId);
    const direct = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
    if (!direct) return { stopped: false };
    try {
      await this.closeTaskHerdrTab(taskId);
    } finally {
      const fresh = this.deps.taskPlanning.getTask(taskId);
      const record = extractTaskPipelineMetadata(fresh.metadata, fresh.sourceRef).directDispatch ?? direct;
      if (this.isSameDispatch(direct, record)) {
        this.persistDirectDispatch(fresh, { ...record, status: "stopped", callbackTokenHash: null, updatedAt: nowIso() }, "failed");
      }
      this.scheduleQueueDrain();
    }
    return { stopped: true };
  }

  private persistDirectDispatch(
    task: PlanningTask,
    record: DirectHerdrDispatchRecord | null,
    nextStatus?: PlanningTask["status"],
    closeout?: CloseoutState,
    prUrl?: string | null,
  ): void {
    const meta = asRecord(task.metadata) ?? {};
    const pipeline: Record<string, unknown> = { ...(asRecord(meta.pipeline) ?? {}), ...(record ? { directDispatch: record } : {}) };
    if (record) pipeline.previousWorkspaces = workspaceHistory(task, record);
    let nextExecution: HflowExecutionSnapshot | undefined;
    const verifyPassed = record?.delivery?.verifyPassed ?? (closeout?.status === "failed" ? false : null);
    if (closeout || verifyPassed !== null) {
      const existingExec = (asRecord(meta.execution) ?? asRecord(pipeline.execution)) as Partial<HflowExecutionSnapshot> | null;
      const now = nowIso();
      nextExecution = {
        ...existingExec,
        batchId: existingExec?.batchId ?? null,
        mode: existingExec?.mode ?? record?.herdrFlowParams?.mode ?? "auto",
        subphase: closeout ? (closeout.status === "pr_open" ? "awaiting_pr" : "closing") : existingExec?.subphase ?? "qa_auditing",
        activeNodes: existingExec?.activeNodes ?? [],
        workers: existingExec?.workers ?? [],
        qa: {
          riskTier: "medium",
          skipAudit: false,
          round: 0,
          maxRounds: 3,
          escalations: [],
          lastVerdict: null,
          auditAgent: null,
          ...existingExec?.qa,
          lastSummary: record?.delivery?.summary ?? closeout?.summary ?? existingExec?.qa?.lastSummary ?? null,
          verifyPassed: verifyPassed ?? existingExec?.qa?.verifyPassed ?? null,
          updatedAt: now,
        },
        closeout: closeout ?? existingExec?.closeout ?? null,
        startedAt: existingExec?.startedAt ?? record?.dispatchedAt ?? null,
        updatedAt: now,
      };
      pipeline.execution = nextExecution;
    }
    this.deps.taskPlanning.updateTask(task.id, {
      ...(nextStatus ? { status: nextStatus } : {}),
      ...(prUrl ? { prUrl } : {}),
      metadata: {
        ...meta,
        ...(record ? { directDispatch: record } : {}),
        ...(nextExecution ? { execution: nextExecution } : {}),
        pipeline,
      },
    });
    if (!record) return;
    const previous = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
    if ((previous?.status === "dispatched" || previous?.status === "running") &&
      record.status !== "dispatched" && record.status !== "running") {
      this.scheduleQueueDrain();
    }
    if (this.deps.onLifecycleEvent) {
      let lifecycleEvent: "task_pr_open" | "task_failed" | "task_awaiting_closeout" | null = null;
      if (record.status === "failed" && previous?.status !== "failed") {
        lifecycleEvent = "task_failed";
      } else if (
        record.delivery?.state === "pr_open" &&
        previous?.delivery?.state !== "pr_open"
      ) {
        lifecycleEvent = "task_pr_open";
      } else if (
        record.delivery?.state === "awaiting_closeout" &&
        previous?.delivery?.state !== "awaiting_closeout"
      ) {
        lifecycleEvent = "task_awaiting_closeout";
      }
      if (lifecycleEvent) {
        try {
          const updated = this.deps.taskPlanning.getTask(task.id);
          void Promise.resolve(this.deps.onLifecycleEvent(lifecycleEvent, task.id, updated)).catch(() => {});
        } catch {
          // ignore if task was removed
        }
      }
    }
  }
}

async function readJsonBody(c: Context, optional = false): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw.trim()) {
    if (optional) return {};
    throw new ApiError(400, "bad_json", "请求体不能为空");
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ApiError(400, "bad_json", "请求体必须是 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, "bad_json", "请求体 JSON 格式不正确");
  }
}

export function registerHerdrDirectDispatchRoutes(
  app: Hono,
  service: HerdrDirectDispatchService,
  requireUser: (c: Context) => unknown,
): void {
  const base = "/api/opc/pipeline";
  const guard = async (c: Context, next: () => Promise<void>) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    await next();
  };
  app.use(`${base}/executors`, guard);
  app.use(`${base}/reconcile-direct`, guard);
  app.use(`${base}/tasks/:id/live-status`, guard);
  app.use(`${base}/tasks/:id/send`, guard);
  app.use(`${base}/tasks/:id/apply-closeout`, guard);
  app.use(`${base}/tasks/:id/waive-ui-verify`, guard);
  app.use(`${base}/tasks/:id/mark-done`, guard);
  app.use(`${base}/tasks/:id/stop`, guard);
  app.use(`${base}/tasks/:id/close-tab`, guard);
  app.use(`${base}/tasks/:id/focus-workspace`, guard);
  app.use(`${base}/tasks/:id/dispatch-herdr`, guard);

  app.get(`${base}/executors`, async (c) => {
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const result = await service.scanExecutors(refresh);
    return c.json(result);
  });

  app.post(`${base}/reconcile-direct`, async (c) => {
    const result = await service.reconcileActiveDispatches();
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/dispatch-herdr`, async (c) => {
    const body = await readJsonBody(c, true);
    const result = await service.dispatchTask(c.req.param("id"), {
      executorId: typeof body.executorId === "string" ? body.executorId : undefined,
      herdrFlow: asRecord(body.herdrFlow) ? (body.herdrFlow as HerdrFlowDispatchParams) : undefined,
      cwd: typeof body.cwd === "string" ? body.cwd : undefined,
      newWorkspace: body.newWorkspace === true,
      expectedWorkspace: typeof body.expectedWorkspace === "string" ? body.expectedWorkspace : undefined,
    });
    return c.json(result);
  });

  app.get(`${base}/tasks/:id/live-status`, async (c) => {
    const result = await service.readLiveStatus(c.req.param("id"));
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/send`, async (c) => {
    const body = await readJsonBody(c);
    const message = typeof body.message === "string" ? body.message : typeof body.text === "string" ? body.text : "";
    const result = await service.sendFollowup(c.req.param("id"), message, typeof body.expectedWorkspace === "string" ? body.expectedWorkspace : undefined);
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/apply-closeout`, async (c) => {
    const body = await readJsonBody(c, true);
    const result = await service.applyCloseout(c.req.param("id"), {
      push: typeof body.push === "boolean" ? body.push : undefined,
      skipVerify: typeof body.skipVerify === "boolean" ? body.skipVerify : undefined,
      approveDeliver: typeof body.approveDeliver === "boolean" ? body.approveDeliver : undefined,
      resumeDeliveryId: typeof body.resumeDeliveryId === "string" ? body.resumeDeliveryId : undefined,
      triggeredBy: "user",
    });
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/waive-ui-verify`, async (c) => {
    const body = await readJsonBody(c, true);
    const result = await service.waiveUiVerify(
      c.req.param("id"),
      typeof body.reason === "string" ? body.reason : "",
    );
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/mark-done`, async (c) => {
    const body = await readJsonBody(c, true);
    const summary = typeof body.summary === "string" ? body.summary : undefined;
    const result = await service.markDone(c.req.param("id"), summary);
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/stop`, async (c) => {
    const result = await service.stopTask(c.req.param("id"));
    return c.json(result);
  });

  app.post(`${base}/tasks/:id/focus-workspace`, async (c) => {
    const body = await readJsonBody(c, true);
    return c.json(await service.focusWorkspace(c.req.param("id"), String(body.expectedWorkspace ?? "")));
  });
  app.post(`${base}/tasks/:id/close-tab`, async (c) => {
    const body = await readJsonBody(c, true);
    return c.json(await service.closeTaskHerdrTab(c.req.param("id"), {
      force: true, expectedWorkspace: typeof body.expectedWorkspace === "string" ? body.expectedWorkspace : undefined,
    }));
  });

  // Per-task authenticated reverse-hook endpoint (outside /api/opc/pipeline/* browser-cookie guard)
  app.post("/api/opc/pipeline-hooks/tasks/:id/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    const authHeader = c.req.header("authorization") ?? "";
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? "";
    const token = bearer || (c.req.header("x-opc-callback-token") ?? "").trim();
    const body = await readJsonBody(c);
    const result = await service.handleCallback(c.req.param("id"), token, body);
    return c.json(result);
  });
}
