import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type {
  HerdrChildWorkerView,
  HflowAttemptSummaryView,
  HflowDeliveryAutonomy,
  HflowDeliveryEscalationView,
  HflowDeliveryStatus,
  HflowDeliverySummary,
  HflowDeliveryTarget,
  HflowModelSlotStatus,
  HflowModelStackSnapshot,
  HflowRaceWinnerView,
  HflowRelayCheckpointView,
  HflowRepoRuleDeliveryView,
  HflowSlotHealthStatus,
  HflowVerdictDetailView,
  HflowV3RunProjection,
  UiVerifyFindingView,
  UiVerifyGateSummary,
} from "../hflow-v3-fusion-types.ts";

const execFileAsync = promisify(execFile);
const STACK_CACHE_MS = 15_000;
const TELEMETRY_WINDOW_SECS = 7 * 24 * 60 * 60;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const DELIVERY_AUTONOMY = new Set<HflowDeliveryAutonomy>(["manual", "judge", "strict"]);
const DELIVERY_TARGETS = new Set<HflowDeliveryTarget>([
  "local_commit",
  "local_merge",
  "push_branch",
  "open_pr",
  "pr_auto_merge",
  "custom_ship",
]);
const DELIVERY_STATUSES = new Set<HflowDeliveryStatus>([
  "pending",
  "judging",
  "closing_out",
  "pr_waiting",
  "shipping",
  "post_verifying",
  "delivered",
  "needs_fix",
  "needs_human",
  "aborted",
  "failed",
]);

type SqlRow = Record<string, unknown>;
type SqlValue = string | number | null | bigint;

export interface HflowV3LedgerOptions {
  hflowHome?: string;
  ledgerPath?: string;
  configPath?: string;
  rulesDir?: string;
  hflowBin?: string;
  now?: () => number;
  execFn?: (
    file: string,
    args: string[],
    opts?: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string },
  ) => Promise<{ stdout: string; stderr: string }>;
}

export interface ResolveRunForTaskInput {
  taskId?: string | null;
  herdrTerminal?: string | null;
  repoPath?: string | null;
  dispatchedAt?: string | null;
  explicitRunId?: string | null;
  liveTerminals?: HerdrChildWorkerView[];
}

export interface ValidatedArtifactMedia {
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256?: string | null;
}

export function normalizeCanonicalHostAlias(rawHost: string | null | undefined): string {
  const trimmed = (rawHost ?? "").trim();
  if (!trimmed) return "local";
  const lower = trimmed.toLowerCase();
  if (lower === "local" || lower === "localhost" || lower === "mac" || lower === "mymac") return "local";
  if (lower === "win4090" || lower === "4090") return "Win4090";
  if (lower === "h20" || lower === "h20-u2" || lower === "h20-direct") return "H20";
  return trimmed;
}

export function extractChildWorkersFromHcJson(
  hcTerminals: readonly Record<string, unknown>[],
  openPaneTerminals?: ReadonlySet<string>,
): HerdrChildWorkerView[] {
  const openSet = openPaneTerminals ?? new Set<string>();
  const result: HerdrChildWorkerView[] = [];
  for (const raw of hcTerminals) {
    const address = typeof raw.address === "string" ? raw.address : "";
    if (!address) continue;
    const name = typeof raw.name === "string" ? raw.name : "";
    const parent = typeof raw.parent === "string" && raw.parent.trim() ? raw.parent.trim() : null;
    const argv = Array.isArray(raw.argv) ? raw.argv.filter((v): v is string => typeof v === "string") : [];
    const labels =
      raw.labels && typeof raw.labels === "object" && !Array.isArray(raw.labels)
        ? (raw.labels as Record<string, unknown>)
        : {};
    let runId = typeof labels["hflow.run"] === "string" ? labels["hflow.run"] : null;
    let attemptId = typeof labels["hflow.attempt"] === "string" ? labels["hflow.attempt"] : null;
    let taskId = typeof labels["opc.task"] === "string" ? labels["opc.task"] : null;
    for (const arg of argv) {
      if (!runId && arg.startsWith("HFLOW_RUN_ID=")) runId = arg.slice("HFLOW_RUN_ID=".length) || null;
      if (!attemptId && arg.startsWith("HFLOW_ATTEMPT_ID=")) attemptId = arg.slice("HFLOW_ATTEMPT_ID=".length) || null;
      if (!taskId && arg.startsWith("HFLOW_TASK_ID=")) taskId = arg.slice("HFLOW_TASK_ID=".length) || null;
    }
    if (!parent && !name.startsWith("hf-") && !runId) continue;
    const rawState = typeof raw.state === "string" ? raw.state : "";
    const state: HerdrChildWorkerView["state"] =
      rawState === "live" ? "live" : rawState === "exited" || rawState === "finished" || rawState === "dead" ? "ended" : "unknown";
    const statusObj = raw.status;
    const rawStatus =
      typeof statusObj === "string"
        ? statusObj
        : statusObj && typeof statusObj === "object" && typeof (statusObj as Record<string, unknown>).state === "string"
          ? String((statusObj as Record<string, unknown>).state)
          : null;
    result.push({
      address,
      name,
      parent,
      runId,
      attemptId,
      taskId,
      state,
      rawStatus,
      hidden: state === "live" && !openSet.has(address),
    });
  }
  return result;
}

interface RawSlot {
  slot: string;
  cli: string;
  tier: string;
  effectiveModel: string;
  modelFamily: string;
  quotaBucket: string;
  pinned: boolean;
}

interface VideoCandidate {
  filePath: string;
  sha256: string | null;
  manifestId: string | null;
  durationMs: number | null;
}

interface HealthRow {
  runnerId: string;
  status: string;
  failureDomain: string | null;
  reason: string | null;
  retryAfter: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value.trim()) return asRecord(value);
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function parseJsonValue(textValue: string): unknown {
  try {
    return JSON.parse(textValue);
  } catch {
    const start = textValue.indexOf("{");
    const end = textValue.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(textValue.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function cell(row: SqlRow, key: string): unknown {
  return row[key];
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathHasEscapingSymlink(filePath: string): boolean {
  const absolute = resolve(filePath);
  const parts = absolute.split(sep).filter(Boolean);
  let current = absolute.startsWith(sep) ? sep : "";
  for (const part of parts) {
    current = join(current, part);
    let linked: ReturnType<typeof lstatSync>;
    try {
      linked = lstatSync(current);
    } catch {
      return true;
    }
    if (!linked.isSymbolicLink()) continue;
    try {
      const target = realpathSync(current);
      const parentReal = realpathSync(dirname(current));
      if (!isInside(parentReal, target)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function canonicalRepoPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  try {
    if (existsSync(trimmed)) return realpathSync(trimmed);
  } catch {
    // Missing or looping paths fall back to a lexical absolute path.
  }
  return resolve(trimmed);
}

function onOrAfter(created: string, dispatched: string): boolean {
  const left = Date.parse(created);
  const right = Date.parse(dispatched);
  if (Number.isFinite(left) && Number.isFinite(right)) return left >= right;
  return created >= dispatched;
}

function inferCli(slot: string): string {
  const name = slot.toLowerCase();
  if (name.startsWith("cursor")) return "cursor-agent";
  if (name.startsWith("claude")) return "claude";
  if (name.startsWith("codex")) return "codex";
  if (name.startsWith("agy") || name.startsWith("gemini")) return "agy";
  if (name.startsWith("omp")) return "omp";
  if (name.startsWith("grok")) return "grok";
  return name;
}

function videoSuffix(filePath: string): ".mp4" | ".webm" | null {
  const ext = extname(filePath).toLowerCase();
  return ext === ".mp4" || ext === ".webm" ? ext : null;
}

function fileUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    const url = new URL(uri);
    return decodeURIComponent(url.pathname);
  } catch {
    return uri.slice("file://".length);
  }
}

function deliveryStatus(value: string): HflowDeliveryStatus {
  return DELIVERY_STATUSES.has(value as HflowDeliveryStatus) ? value as HflowDeliveryStatus : "pending";
}

function mapEscalation(value: unknown): HflowDeliveryEscalationView | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const options = (Array.isArray(rec.options) ? rec.options : []).flatMap((item) => {
    if (typeof item === "string" && item.trim()) return [{ label: item.trim(), detail: null }];
    const row = asRecord(item);
    const label = text(row?.label);
    if (!label) return [];
    return [{ label, detail: text(row?.detail) || null }];
  });
  return {
    prompt: text(rec.prompt),
    context: text(rec.context) || null,
    reasons: stringList(rec.reasons),
    options,
    recommended: text(rec.recommended) || null,
    stakes: text(rec.stakes) || null,
    stopped: text(rec.stopped) || null,
    why: text(rec.why) || null,
  };
}

function mapDelivery(row: SqlRow): HflowDeliverySummary | null {
  const data = parseJson(cell(row, "data")) ?? {};
  const verdict = asRecord(data.verdict);
  const deliveryId = text(data.delivery_id) || text(cell(row, "delivery_id"));
  const runId = text(data.run_id) || text(cell(row, "run_id"));
  if (!deliveryId || !runId) return null;
  const autonomyRaw = text(data.autonomy);
  const targetRaw = text(data.target) || text(cell(row, "target"));
  const confidence = finiteNumber(data.confidence) ?? finiteNumber(verdict?.confidence) ?? finiteNumber(verdict?.score);
  return {
    deliveryId,
    runId,
    repoPath: text(data.repo_path) || text(cell(row, "repo_path")),
    subjectSha: text(data.subject_sha) || text(cell(row, "subject_sha")),
    autonomy: DELIVERY_AUTONOMY.has(autonomyRaw as HflowDeliveryAutonomy) ? autonomyRaw as HflowDeliveryAutonomy : "manual",
    target: DELIVERY_TARGETS.has(targetRaw as HflowDeliveryTarget) ? targetRaw as HflowDeliveryTarget : "local_commit",
    targetBranch: text(data.target_branch) || text(data.targetBranch) || null,
    status: deliveryStatus(text(data.status) || text(cell(row, "status"))),
    decision: text(data.decision) || null,
    confidence,
    judgeRunner: text(data.judge_runner) || text(data.judgeRunner) || text(verdict?.auditor_runner) || text(verdict?.runner) || null,
    rulePack: text(data.rule_pack) || text(data.rulePack) || null,
    prUrl: text(data.pr_url) || text(cell(row, "pr_url")) || null,
    commitSha: text(data.commit_sha) || text(data.commitSha) || null,
    summary: text(data.summary) || null,
    inboxNotified: data.inbox_notified === true || data.inboxNotified === true,
    inboxMessageId: text(data.inbox_message_id) || text(data.inboxMessageId) || null,
    escalation: mapEscalation(data.escalation),
    updatedAt: text(data.updated_at) || text(cell(row, "updated_at")),
  };
}

function findingTimestamp(finding: Record<string, unknown>): number | null {
  const seconds = finiteNumber(finding.timestamp_sec ?? finding.timestampSec);
  if (seconds != null) return seconds;
  const millis = finiteNumber(finding.t_ms ?? finding.tMs);
  return millis == null ? null : millis / 1000;
}

function mapFindings(value: unknown): UiVerifyFindingView[] {
  if (!Array.isArray(value)) return [];
  const findings: UiVerifyFindingView[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (!row) continue;
    const kind = text(row.type).toLowerCase();
    if (kind.includes("telemetry") && !text(row.severity)) continue;
    const severityRaw = text(row.severity).toLowerCase();
    const severity: UiVerifyFindingView["severity"] = severityRaw === "p0" || severityRaw === "p1" ? severityRaw : "info";
    const summary = text(row.summary) || text(row.title) || text(row.evidence);
    if (!summary && !text(row.severity)) continue;
    findings.push({
      severity,
      category: text(row.category) || null,
      summary,
      timestampSec: findingTimestamp(row),
      fixSuggestion: text(row.fix_suggestion) || text(row.fixSuggestion) || text(row.suggested_fix) || null,
    });
  }
  return findings;
}

function mapVerdict(row: SqlRow): HflowVerdictDetailView {
  const data = parseJson(cell(row, "data")) ?? {};
  const decisionRaw = text(data.decision).toLowerCase();
  const decision = decisionRaw || (data.passed === true ? "pass" : data.passed === false ? "fail" : "inconclusive");
  return {
    verdictId: text(cell(row, "verdict_id")) || text(data.verdict_id),
    runId: text(cell(row, "run_id")) || text(data.run_id),
    subjectSha: text(cell(row, "subject_sha")) || text(data.subject_sha),
    kind: text(cell(row, "kind")) || text(data.kind) || "independent_audit",
    decision,
    auditorRunner: text(data.auditor_runner) || text(data.auditorRunner) || null,
    modelFamily: text(data.model_family) || text(data.modelFamily) || null,
    score: finiteNumber(data.score),
    summary: text(data.summary) || null,
    defects: stringList(data.defects),
    findings: mapFindings(data.findings).map((finding) => ({
      severity: finding.severity,
      summary: finding.summary,
      timestampSec: finding.timestampSec,
    })),
    evidenceRefs: stringList(data.evidence_refs ?? data.evidenceRefs),
    createdAt: text(data.created_at) || text(data.createdAt) || null,
  };
}

function mapAttempt(row: SqlRow): HflowAttemptSummaryView {
  return {
    attemptId: text(cell(row, "attempt_id")),
    taskId: text(cell(row, "task_id")),
    runner: text(cell(row, "runner")),
    role: text(cell(row, "role")),
    host: text(cell(row, "host")),
    workDir: text(cell(row, "work_dir")),
    branch: text(cell(row, "branch")),
    terminalId: text(cell(row, "terminal_id")),
    status: text(cell(row, "status")),
    subjectSha: text(cell(row, "subject_sha")),
    error: text(cell(row, "error")),
    updatedAt: text(cell(row, "updated_at")) || text(cell(row, "created_at")),
  };
}

function mapCheckpoint(row: SqlRow): HflowRelayCheckpointView {
  const data = parseJson(cell(row, "data")) ?? {};
  const verify = data.verify_passed ?? data.verifyPassed;
  return {
    checkpointId: text(data.checkpoint_id) || text(data.checkpointId) || text(cell(row, "checkpoint_id")),
    round: finiteNumber(data.round) ?? 0,
    snapshotSha: text(data.snapshot_sha) || text(data.snapshotSha),
    summary: text(data.summary) || text(data.next_instructions) || text(data.verified_delta),
    verifyPassed: typeof verify === "boolean" ? verify : null,
    createdAt: text(data.created_at) || text(data.createdAt),
  };
}

function mapRace(row: SqlRow): HflowRaceWinnerView | null {
  const envelope = parseJson(cell(row, "envelope")) ?? {};
  const payload = asRecord(envelope.payload) ?? envelope;
  const audit = asRecord(payload.audit);
  const attemptId = text(payload.attempt_id) || text(payload.attemptId) || null;
  const runner = text(payload.runner) || null;
  const outcome = text(payload.outcome) || text(payload.rank) || null;
  const summary = text(payload.summary) || text(payload.reason) || text(audit?.summary) || null;
  if (!attemptId && !runner && !outcome && !summary) return null;
  return {
    attemptId,
    runner,
    score: finiteNumber(payload.score) ?? finiteNumber(audit?.score),
    outcome,
    summary,
  };
}

function videoPathsFromData(data: Record<string, unknown>): VideoCandidate[] {
  const found: VideoCandidate[] = [];
  const push = (raw: unknown, sha: unknown, duration: unknown) => {
    const filePath = fileUriToPath(text(raw));
    if (!filePath || !videoSuffix(filePath)) return;
    found.push({
      filePath,
      sha256: text(sha) || null,
      manifestId: null,
      durationMs: finiteNumber(duration),
    });
  };
  push(data.video_path ?? data.videoPath, data.video_sha256 ?? data.videoSha256 ?? data.sha256, data.duration_ms ?? data.durationMs);
  const video = asRecord(data.video);
  if (video) push(video.path ?? video.uri ?? video.file ?? video.file_path, video.sha256 ?? video.sha, video.duration_ms);
  for (const ref of stringList(data.evidence_refs ?? data.evidenceRefs)) {
    if (videoSuffix(ref)) push(ref, null, null);
  }
  return found;
}

function videosFromManifest(row: SqlRow): VideoCandidate[] {
  const data = parseJson(cell(row, "data")) ?? {};
  const manifestId = text(cell(row, "manifest_id")) || text(data.manifest_id) || null;
  const entries = Array.isArray(data.entries) ? data.entries : [];
  const found: VideoCandidate[] = [];
  for (const entry of entries) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const uri = fileUriToPath(text(rec.uri) || text(rec.path) || text(rec.file) || text(rec.file_path));
    const kind = text(rec.kind);
    if (!uri || (!videoSuffix(uri) && kind !== "ui_video")) continue;
    if (!videoSuffix(uri)) continue;
    found.push({
      filePath: uri,
      sha256: text(rec.sha256) || text(rec.sha) || null,
      manifestId,
      durationMs: finiteNumber(rec.duration_ms),
    });
  }
  return found;
}

function manifestIdFromVerdict(data: Record<string, unknown>): string | null {
  const direct = text(data.manifest_id) || text(data.manifestId);
  if (direct) return direct;
  for (const ref of stringList(data.evidence_refs ?? data.evidenceRefs)) {
    if (ref.startsWith("artifact:")) return ref.slice("artifact:".length) || null;
  }
  return null;
}

function mapShowSlot(value: unknown): RawSlot | null {
  const row = asRecord(value);
  if (!row) return null;
  const slot = text(row.slot);
  const cli = text(row.cli) || (slot ? inferCli(slot) : "");
  if (!slot || !cli) return null;
  return {
    slot,
    cli,
    tier: text(row.tier) || "mid",
    effectiveModel: text(row.effective_model) || text(row.effectiveModel) || text(row.model_id) || text(row.modelId) || "",
    modelFamily: text(row.model_family) || text(row.modelFamily) || text(row.family) || "",
    quotaBucket: text(row.quota_bucket) || text(row.quotaBucket) || "",
    pinned: row.pinned === true,
  };
}

function slotsFromModelStack(modelStack: unknown): RawSlot[] {
  const ms = asRecord(modelStack);
  if (!ms) return [];
  const pins = asRecord(ms.pins) ?? {};
  const out: RawSlot[] = [];
  if (Array.isArray(ms.slots)) {
    for (const item of ms.slots) {
      const mapped = mapShowSlot(item);
      if (mapped) out.push(mapped);
    }
  } else {
    const table = asRecord(ms.slots) ?? {};
    for (const [name, ruleValue] of Object.entries(table)) {
      const rule = asRecord(ruleValue) ?? {};
      const pin = text(pins[name]);
      out.push({
        slot: name,
        cli: text(rule.cli) || inferCli(name),
        tier: text(rule.tier) || "mid",
        effectiveModel: pin || text(rule.effective_model) || text(rule.effectiveModel) || text(rule.model_id) || text(rule.model) || "",
        modelFamily: text(rule.model_family) || text(rule.modelFamily) || text(rule.family) || "",
        quotaBucket: text(rule.quota_bucket) || text(rule.quotaBucket) || "",
        pinned: Boolean(pin) || rule.pinned === true,
      });
    }
  }
  for (const [name, model] of Object.entries(pins)) {
    if (out.some((slot) => slot.slot === name)) {
      const existing = out.find((slot) => slot.slot === name);
      if (existing && !existing.effectiveModel && text(model)) {
        existing.effectiveModel = text(model);
        existing.pinned = true;
      }
      continue;
    }
    out.push({
      slot: name,
      cli: inferCli(name),
      tier: "mid",
      effectiveModel: text(model),
      modelFamily: "",
      quotaBucket: "",
      pinned: true,
    });
  }
  return out;
}

function disabledSlotNames(modelStack: unknown): string[] {
  const ms = asRecord(modelStack);
  if (!ms) return [];
  return [...stringList(ms.disabled_slots), ...stringList(ms.disabledSlots), ...stringList(ms.disabled)];
}

function configNumbers(config: Record<string, unknown>): Pick<HflowModelStackSnapshot, "gitHubHost" | "defaultMaxConcurrent" | "machineConcurrency"> {
  const fleet = asRecord(config.fleet) ?? {};
  const gitHubHost = text(config.git_hub_host) || text(config.gitHubHost) || text(fleet.git_hub_host) || text(fleet.gitHubHost) || "ubuntu1";
  const maxRaw = finiteNumber(config.default_max_concurrent ?? config.defaultMaxConcurrent ?? fleet.default_max_concurrent ?? fleet.defaultMaxConcurrent);
  const machineRaw = asRecord(config.machine_concurrency) ?? asRecord(config.machineConcurrency) ?? asRecord(fleet.machine_concurrency) ?? asRecord(fleet.machineConcurrency) ?? {};
  const machineConcurrency: Record<string, number> = {};
  for (const [key, value] of Object.entries(machineRaw)) {
    const parsed = finiteNumber(value);
    if (parsed != null) machineConcurrency[key] = parsed;
  }
  return {
    gitHubHost,
    defaultMaxConcurrent: maxRaw != null && maxRaw > 0 ? maxRaw : 16,
    machineConcurrency,
  };
}

function extraArgsForCli(config: Record<string, unknown>, cli: string): string[] {
  const executors = asRecord(config.executors);
  if (!executors) return [];
  const direct = executors[cli] ?? executors[cli.toLowerCase()];
  const matched = direct ?? Object.entries(executors).find(([key]) => key.toLowerCase() === cli.toLowerCase())?.[1];
  const rec = asRecord(matched);
  const args = rec?.extra_args ?? rec?.extraArgs;
  return Array.isArray(args) ? args.filter((item): item is string => typeof item === "string") : [];
}

function forbiddenCursorSlot(cli: string, slot: HflowModelSlotStatus): boolean {
  if (cli !== "cursor-agent" && cli !== "cursor") return false;
  const name = slot.slot.trim().toLowerCase();
  const model = slot.effectiveModel.trim().toLowerCase();
  return name === "auto" || model === "auto" || name.startsWith("composer") || model.startsWith("composer");
}

function slotPreference(slot: HflowModelSlotStatus): number {
  if (slot.healthStatus === "healthy" && !slot.degraded) return 0;
  if (slot.healthStatus === "healthy") return 1;
  if (slot.healthStatus !== "blocked") return 2;
  return 3;
}

async function defaultHflowExec(file: string, args: string[], opts?: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string }) {
  const result = await execFileAsync(file, args, {
    timeout: opts?.timeout ?? 8_000,
    env: opts?.env ?? process.env,
    cwd: opts?.cwd,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
  });
  return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

export class HflowV3LedgerService {
  private stackCache: { at: number; value: HflowModelStackSnapshot } | null = null;

  constructor(private readonly opts: HflowV3LedgerOptions = {}) {}

  getHflowHome(): string {
    return this.home();
  }

  resolveRunForTask(input: ResolveRunForTaskInput): string | null {
    const explicit = text(input.explicitRunId);
    if (explicit) return explicit;
    const fromTerminal = this.resolveRunFromTerminal(input);
    if (fromTerminal) return fromTerminal;
    const taskId = text(input.taskId);
    if (taskId) {
      const byTask = this.withDb((db) => this.firstRunId(db, `
        SELECT run_id FROM runs
        WHERE request_id = ?
           OR json_extract(spec, '$.task_id') = ?
           OR json_extract(spec, '$.taskId') = ?
        ORDER BY created_at DESC
        LIMIT 1
      `, [taskId, taskId, taskId]), null);
      if (byTask) return byTask;
    }
    const repoPath = text(input.repoPath);
    const dispatchedAt = text(input.dispatchedAt);
    if (repoPath && dispatchedAt) {
      const wanted = canonicalRepoPath(repoPath);
      const match = this.withDb((db) => {
        const rows = this.query(db, "SELECT run_id, repo_path, created_at FROM runs ORDER BY created_at DESC");
        return rows.find((row) => {
          const created = text(cell(row, "created_at"));
          const repo = text(cell(row, "repo_path"));
          return Boolean(created && repo) && onOrAfter(created, dispatchedAt) && canonicalRepoPath(repo) === wanted;
        }) ?? null;
      }, null);
      const runId = text(match ? cell(match, "run_id") : "");
      if (runId) return runId;
    }
    return null;
  }

  readRunSummary(runId: string): HflowV3RunProjection | null {
    const id = text(runId);
    if (!id) return null;
    return this.withDb((db) => {
      const rows = this.query(db, "SELECT * FROM runs WHERE run_id = ? LIMIT 1", [id]);
      const row = rows[0];
      if (!row) return null;
      const spec = parseJson(cell(row, "spec")) ?? {};
      const attempts = this.safeQuery(db, "SELECT * FROM attempts WHERE run_id = ? ORDER BY created_at ASC, attempt_id ASC", [id]).map(mapAttempt);
      const verdicts = this.safeQuery(db, "SELECT rowid AS _rowid, * FROM verdicts WHERE run_id = ?", [id])
        .sort((left, right) => text(mapVerdict(left).createdAt).localeCompare(text(mapVerdict(right).createdAt)) || Number(cell(left, "_rowid") ?? 0) - Number(cell(right, "_rowid") ?? 0))
        .map(mapVerdict);
      const events = this.safeQuery(db, `
        SELECT seq, type, envelope FROM events
        WHERE run_id = ? AND type IN ('selection.decided', 'race_winner_selected')
        ORDER BY seq DESC
        LIMIT 1
      `, [id]);
      const checkpoints = this.safeQuery(db, "SELECT * FROM next_checkpoints WHERE run_id = ?", [id])
        .map(mapCheckpoint)
        .sort((left, right) => left.round - right.round || left.createdAt.localeCompare(right.createdAt));
      return {
        runId: text(cell(row, "run_id")) || id,
        requestId: text(cell(row, "request_id")) || null,
        taskId: text(spec.task_id) || text(spec.taskId) || text(cell(row, "request_id")) || null,
        repoPath: text(cell(row, "repo_path")),
        baseSha: text(cell(row, "base_sha")),
        resolvedMode: text(cell(row, "resolved_mode")),
        status: text(cell(row, "status")),
        createdAt: text(cell(row, "created_at")),
        updatedAt: text(cell(row, "updated_at")),
        attempts,
        verdicts,
        uiVerify: this.readUiVerifyForRun(id),
        delivery: this.readLatestDeliveryForRun(id),
        nextCheckpoints: checkpoints,
        raceWinner: events[0] ? mapRace(events[0]) : null,
      };
    }, null);
  }

  readLatestDeliveryForRun(runId: string): HflowDeliverySummary | null {
    const id = text(runId);
    if (!id) return null;
    return this.withDb((db) => {
      const rows = this.query(db, "SELECT * FROM deliveries WHERE run_id = ? ORDER BY updated_at DESC LIMIT 1", [id]);
      return rows[0] ? mapDelivery(rows[0]) : null;
    }, null);
  }

  listOpenHumanDeliveries(): HflowDeliverySummary[] {
    return this.withDb((db) => {
      const rows = this.query(db, `
        SELECT * FROM deliveries
        WHERE status = 'needs_human' OR json_extract(data, '$.status') = 'needs_human'
        ORDER BY updated_at DESC
      `);
      return rows.flatMap((row) => {
        const delivery = mapDelivery(row);
        return delivery?.status === "needs_human" ? [delivery] : [];
      });
    }, []);
  }

  readUiVerifyForRun(runId: string): UiVerifyGateSummary | null {
    const id = text(runId);
    if (!id) return null;
    return this.withDb((db) => {
      const rows = this.query(db, "SELECT rowid AS _rowid, * FROM verdicts WHERE run_id = ? AND kind = 'ui_visual'", [id]);
      if (rows.length === 0) return null;
      const latest = [...rows].sort((left, right) => {
        const leftData = parseJson(cell(left, "data")) ?? {};
        const rightData = parseJson(cell(right, "data")) ?? {};
        const byTime = text(leftData.created_at || leftData.createdAt).localeCompare(text(rightData.created_at || rightData.createdAt));
        return byTime || Number(cell(left, "_rowid") ?? 0) - Number(cell(right, "_rowid") ?? 0);
      }).at(-1);
      if (!latest) return null;
      const data = parseJson(cell(latest, "data")) ?? {};
      const findings = mapFindings(data.findings);
      const explicitP0 = finiteNumber(data.p0_count ?? data.p0Count);
      const explicitP1 = finiteNumber(data.p1_count ?? data.p1Count);
      const p0Count = explicitP0 ?? findings.filter((finding) => finding.severity === "p0").length;
      const p1Count = explicitP1 ?? findings.filter((finding) => finding.severity === "p1").length;
      const decision = text(data.decision).toLowerCase();
      const auditor = (text(data.auditor_runner) || text(data.auditorRunner)).toLowerCase();
      let state: UiVerifyGateSummary["state"] = "inconclusive";
      let blocked = false;
      if (auditor === "human" && decision === "pass") {
        state = "waived";
      } else if (p0Count > 0 || decision === "fail") {
        state = "blocked";
        blocked = true;
      } else if (decision === "pass") {
        state = "pass";
      }
      const manifestRows = this.query(db, "SELECT rowid AS _rowid, * FROM manifests WHERE run_id = ? ORDER BY rowid DESC", [id]);
      const candidates = [
        ...videoPathsFromData(data),
        ...manifestRows.flatMap(videosFromManifest),
      ];
      const playable = candidates.find((candidate) => this.assessVideo(candidate.filePath, null).ok);
      const videoPath = playable?.filePath ?? candidates[0]?.filePath ?? null;
      const durationMs = finiteNumber(data.duration_ms ?? data.durationMs) ?? candidates.find((candidate) => candidate.durationMs != null)?.durationMs ?? null;
      return {
        state,
        blocked,
        verdictId: text(cell(latest, "verdict_id")) || text(data.verdict_id) || null,
        subjectSha: text(cell(latest, "subject_sha")) || text(data.subject_sha) || null,
        p0Count,
        p1Count,
        videoPath,
        videoAvailable: Boolean(playable),
        durationMs,
        manifestId: manifestIdFromVerdict(data) ?? playable?.manifestId ?? candidates.find((candidate) => candidate.manifestId)?.manifestId ?? null,
        waivedBy: state === "waived" ? (text(data.waived_by) || text(data.waivedBy) || text(data.auditor_runner) || "human") : null,
        waiveReason: state === "waived" ? (text(data.waive_reason) || text(data.waiveReason) || text(data.reason) || text(data.summary) || null) : null,
        reason: text(data.reason) || text(data.summary) || null,
        findings,
      };
    }, null);
  }

  resolveValidatedVideoForRun(runId: string): ValidatedArtifactMedia | null {
    const id = text(runId);
    if (!id) return null;
    return this.withDb((db) => {
      const verdicts = this.query(db, "SELECT rowid AS _rowid, * FROM verdicts WHERE run_id = ? AND kind = 'ui_visual' ORDER BY rowid DESC", [id]);
      const manifests = this.query(db, "SELECT rowid AS _rowid, * FROM manifests WHERE run_id = ? ORDER BY rowid DESC", [id]);
      const candidates = [
        ...verdicts.flatMap((row) => videoPathsFromData(parseJson(cell(row, "data")) ?? {})),
        ...manifests.flatMap(videosFromManifest),
      ];
      for (const candidate of candidates) {
        const assessed = this.assessVideo(candidate.filePath, candidate.sha256);
        if (assessed.media) return assessed.media;
      }
      return null;
    }, null);
  }

  async readModelStackSnapshot(forceRefresh = false): Promise<HflowModelStackSnapshot> {
    const now = this.nowMs();
    if (!forceRefresh && this.stackCache && now - this.stackCache.at < STACK_CACHE_MS) {
      return structuredClone(this.stackCache.value);
    }
    const snapshot = await this.loadModelStack();
    this.stackCache = { at: now, value: snapshot };
    return structuredClone(snapshot);
  }

  pickSlotForCli(cli: string, stack: HflowModelStackSnapshot): HflowModelSlotStatus | null {
    const needle = text(cli).toLowerCase().replace(/^agent:/, "");
    if (!needle) return null;
    const usable = stack.slots.filter((slot) => {
      const slotCli = slot.cli.trim().toLowerCase();
      const slotName = slot.slot.trim().toLowerCase();
      return (slotCli === needle || slotName === needle) && !forbiddenCursorSlot(needle, slot);
    });
    usable.sort((left, right) => {
      const rank = slotPreference(left) - slotPreference(right);
      if (rank) return rank;
      if (needle === "cursor-agent" || needle === "cursor") {
        const leftMid = left.slot.trim().toLowerCase() === "cursor-mid" ? 0 : 1;
        const rightMid = right.slot.trim().toLowerCase() === "cursor-mid" ? 0 : 1;
        if (leftMid !== rightMid) return leftMid - rightMid;
      }
      const reliability = (right.reliability ?? -1) - (left.reliability ?? -1);
      if (reliability) return reliability;
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      return left.slot.localeCompare(right.slot);
    });
    return usable[0] ?? null;
  }

  readRepoRuleDelivery(projectOrRepoPath: string): HflowRepoRuleDeliveryView | null {
    const needle = text(projectOrRepoPath);
    if (!needle) return null;
    const aliases = new Set([needle.toLowerCase(), basename(needle).toLowerCase()]);
    try {
      if (existsSync(needle)) aliases.add(basename(realpathSync(needle)).toLowerCase());
    } catch {
      // A missing path still matches on its literal basename.
    }
    const matched = this.loadRulePacks().find((pack) => pack.repoNames.some((name) => aliases.has(name.toLowerCase()) || aliases.has(basename(name).toLowerCase())));
    return matched?.view ?? null;
  }

  readGitHubHost(): string {
    return configNumbers(this.readConfig()).gitHubHost;
  }

  private home(): string {
    return text(this.opts.hflowHome) || text(process.env.HFLOW_HOME) || join(homedir(), ".herdr", "hflow");
  }

  private ledgerFile(): string {
    return text(this.opts.ledgerPath) || join(this.home(), "ledger.db");
  }

  private configFile(): string {
    return text(this.opts.configPath) || join(this.home(), "config.json");
  }

  private rulesDirectory(): string {
    return text(this.opts.rulesDir) || join(this.home(), "rules");
  }

  private nowMs(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private withDb<T>(fn: (db: DatabaseSync) => T, fallback: T): T {
    const ledgerPath = this.ledgerFile();
    if (!existsSync(ledgerPath)) return fallback;
    let db: DatabaseSync | null = null;
    try {
      const stat = lstatSync(ledgerPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return fallback;
      db = new DatabaseSync(ledgerPath, { readOnly: true });
      try {
        db.exec("PRAGMA query_only = ON");
      } catch {
        // readOnly already rejects writes; a rejected pragma must not hide the ledger.
      }
      return fn(db);
    } catch {
      return fallback;
    } finally {
      try {
        db?.close();
      } catch {
        // Closing a failed handle must not surface as a ledger outage.
      }
    }
  }

  private query(db: DatabaseSync, sql: string, params: SqlValue[] = []): SqlRow[] {
    const statement = db.prepare(sql);
    const rows = params.length > 0 ? statement.all(...params) : statement.all();
    return rows as SqlRow[];
  }

  private safeQuery(db: DatabaseSync, sql: string, params: SqlValue[] = []): SqlRow[] {
    try {
      return this.query(db, sql, params);
    } catch {
      return [];
    }
  }

  private firstRunId(db: DatabaseSync, sql: string, params: SqlValue[]): string | null {
    const row = this.query(db, sql, params)[0];
    return text(row ? cell(row, "run_id") : "") || null;
  }

  private resolveRunFromTerminal(input: ResolveRunForTaskInput): string | null {
    const terminal = text(input.herdrTerminal);
    if (!terminal) return null;
    for (const worker of input.liveTerminals ?? []) {
      if (text(worker.parent) === terminal && text(worker.runId)) return text(worker.runId);
    }
    return this.withDb((db) => this.firstRunId(db, `
      SELECT run_id FROM attempts
      WHERE terminal_id = ?
      ORDER BY updated_at DESC, created_at DESC
      LIMIT 1
    `, [terminal]), null);
  }

  private assessVideo(filePath: string, expectedSha: string | null): { ok: boolean; media: ValidatedArtifactMedia | null } {
    const suffix = videoSuffix(filePath);
    if (!suffix) return { ok: false, media: null };
    let fileStat: ReturnType<typeof statSync>;
    try {
      if (!existsSync(filePath) || pathHasEscapingSymlink(filePath)) return { ok: false, media: null };
      fileStat = statSync(realpathSync(filePath));
    } catch {
      return { ok: false, media: null };
    }
    if (!fileStat.isFile() || fileStat.size > MAX_VIDEO_BYTES) return { ok: false, media: null };
    const realPath = realpathSync(filePath);
    const sha256 = createHash("sha256").update(readFileSync(realPath)).digest("hex");
    if (expectedSha && expectedSha.toLowerCase() !== sha256.toLowerCase()) return { ok: false, media: null };
    return {
      ok: true,
      media: {
        filePath: realPath,
        mimeType: suffix === ".mp4" ? "video/mp4" : "video/webm",
        sizeBytes: fileStat.size,
        sha256,
      },
    };
  }

  private readConfig(): Record<string, unknown> {
    try {
      const parsed = parseJson(readFileSync(this.configFile(), "utf8"));
      return parsed ?? {};
    } catch {
      return {};
    }
  }

  private loadRulePacks(): Array<{ priority: number; packId: string; repoNames: string[]; view: HflowRepoRuleDeliveryView }> {
    let entries: string[] = [];
    try {
      entries = readdirSync(this.rulesDirectory());
    } catch {
      return [];
    }
    const packs: Array<{ priority: number; packId: string; repoNames: string[]; view: HflowRepoRuleDeliveryView }> = [];
    for (const entry of entries) {
      const rulePath = join(this.rulesDirectory(), entry, "rule.json");
      if (!existsSync(rulePath)) continue;
      try {
        const raw = parseJson(readFileSync(rulePath, "utf8"));
        if (!raw || raw.enabled === false) continue;
        const match = asRecord(raw.match) ?? {};
        const delivery = asRecord(raw.delivery) ?? asRecord(raw.delivery_policy) ?? asRecord(raw.deliveryPolicy) ?? {};
        const autonomy = text(delivery.autonomy);
        const target = text(delivery.target);
        packs.push({
          priority: finiteNumber(raw.priority) ?? 100,
          packId: text(raw.pack_id) || entry,
          repoNames: stringList(match.repo_names ?? match.repoNames),
          view: {
            packId: text(raw.pack_id) || entry,
            title: text(raw.title) || entry,
            autonomy: DELIVERY_AUTONOMY.has(autonomy as HflowDeliveryAutonomy) ? autonomy as HflowDeliveryAutonomy : null,
            target: DELIVERY_TARGETS.has(target as HflowDeliveryTarget) ? target as HflowDeliveryTarget : null,
            targetBranch: text(delivery.target_branch) || text(delivery.targetBranch) || null,
            shipSteps: stringList(delivery.ship_steps ?? delivery.shipSteps),
            requiredGates: stringList(delivery.required_gates ?? delivery.requiredGates),
            defaultVerifyCommand: text(raw.default_verify_command) || text(raw.defaultVerifyCommand) || null,
          },
        });
      } catch {
        // One bad rule pack does not hide the rest.
      }
    }
    packs.sort((left, right) => left.priority - right.priority || left.packId.localeCompare(right.packId));
    return packs;
  }

  private async loadModelStack(): Promise<HflowModelStackSnapshot> {
    const config = this.readConfig();
    const settings = configNumbers(config);
    const modelStack = config.model_stack ?? config.modelStack;
    let catalogPresent = false;
    let catalogUpdatedAt: string | null = null;
    let rawSlots: RawSlot[] = [];
    const shown = await this.readShownSlots();
    if (shown) {
      catalogPresent = shown.catalogPresent;
      catalogUpdatedAt = shown.catalogUpdatedAt;
      rawSlots = shown.slots;
    } else {
      rawSlots = slotsFromModelStack(modelStack);
      catalogPresent = rawSlots.length > 0 || asRecord(modelStack) != null;
    }
    const disabled = new Set(disabledSlotNames(modelStack).map((slot) => slot.toLowerCase()));
    const active = rawSlots.filter((slot) => !disabled.has(slot.slot.toLowerCase()));
    const health = this.readRunnerHealth();
    const telemetry = this.readTelemetry();
    const slots = active.map((slot) => this.decorateSlot(slot, config, health, telemetry));
    return {
      catalogPresent,
      catalogUpdatedAt,
      slots,
      disabledSlots: [...disabled],
      ...settings,
      fetchedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private async readShownSlots(): Promise<{ catalogPresent: boolean; catalogUpdatedAt: string | null; slots: RawSlot[] } | null> {
    try {
      const exec = this.opts.execFn ?? defaultHflowExec;
      const { stdout } = await exec(text(this.opts.hflowBin) || "hflow", ["models", "show", "--json"], { timeout: 8_000 });
      const parsed = asRecord(parseJsonValue(stdout));
      if (!parsed || !Array.isArray(parsed.slots)) return null;
      const slots = parsed.slots.flatMap((item) => {
        const mapped = mapShowSlot(item);
        return mapped ? [mapped] : [];
      });
      const updated = text(parsed.catalog_updated_at) || text(parsed.catalogUpdatedAt);
      return {
        catalogPresent: parsed.catalog_present === true || parsed.catalogPresent === true || slots.length > 0,
        catalogUpdatedAt: updated || null,
        slots,
      };
    } catch {
      return null;
    }
  }

  private readRunnerHealth(): HealthRow[] {
    return this.withDb((db) => this.safeQuery(db, "SELECT runner_id, host_id, data FROM runner_health").map((row) => {
      const data = parseJson(cell(row, "data")) ?? {};
      return {
        runnerId: text(cell(row, "runner_id")),
        status: text(data.status).toLowerCase(),
        failureDomain: text(data.failure_domain) || text(data.failureDomain) || null,
        reason: text(data.reason) || null,
        retryAfter: finiteNumber(data.retry_after ?? data.retryAfter),
      };
    }), []);
  }

  private runnerHealthFor(slot: RawSlot, rows: HealthRow[]): HealthRow | null {
    const specific = rows.filter((row) => row.runnerId === slot.slot);
    const pool = specific.length > 0 ? specific : rows.filter((row) => row.runnerId === slot.cli);
    if (pool.length === 0) return null;
    const nowSec = this.nowMs() / 1000;
    const blocked = pool.find((row) => this.healthIsBlocked(row, nowSec));
    if (blocked) return blocked;
    return pool.find((row) => row.status === "degraded") ?? pool[0] ?? null;
  }

  private healthIsBlocked(row: HealthRow, nowSec: number): boolean {
    if (row.status !== "blocked") return false;
    const retry = row.retryAfter ?? 0;
    const retrySec = retry > 1e11 ? retry / 1000 : retry;
    return retrySec === 0 || retrySec > nowSec;
  }

  private readTelemetry(): Array<{ runnerId: string; cli: string; modelId: string; ok: boolean; at: number }> {
    const since = this.nowMs() / 1000 - TELEMETRY_WINDOW_SECS;
    return this.withDb((db) => this.query(db, `
      SELECT runner_id, cli, model_id, ok, recorded_at
      FROM runner_telemetry
      WHERE recorded_at >= ?
      ORDER BY recorded_at DESC
    `, [since]).map((row) => ({
      runnerId: text(cell(row, "runner_id")),
      cli: text(cell(row, "cli")),
      modelId: text(cell(row, "model_id")),
      ok: Number(cell(row, "ok")) !== 0,
      at: finiteNumber(cell(row, "recorded_at")) ?? 0,
    })), []);
  }

  private decorateSlot(
    slot: RawSlot,
    config: Record<string, unknown>,
    healthRows: HealthRow[],
    telemetry: Array<{ runnerId: string; cli: string; modelId: string; ok: boolean; at: number }>,
  ): HflowModelSlotStatus {
    const health = this.runnerHealthFor(slot, healthRows);
    const nowSec = this.nowMs() / 1000;
    let healthStatus: HflowSlotHealthStatus = "healthy";
    if (health && this.healthIsBlocked(health, nowSec)) healthStatus = "blocked";
    else if (health?.status === "degraded") healthStatus = "degraded";
    else if (health?.status === "healthy" || health?.status === "blocked" || !health) healthStatus = "healthy";
    const samples = telemetry.filter((row) =>
      row.runnerId === slot.slot
      || row.runnerId === slot.cli
      || (row.cli === slot.cli && slot.effectiveModel && row.modelId === slot.effectiveModel),
    );
    const total = samples.length;
    const successes = samples.filter((row) => row.ok).length;
    const reliability = total > 0 ? successes / total : null;
    const recent5Failures = samples.slice(0, 5).filter((row) => !row.ok).length;
    const degraded = healthStatus === "degraded" || (total >= 5 && (reliability ?? 1) < 0.45 && recent5Failures >= 3);
    return {
      slot: slot.slot,
      cli: slot.cli,
      tier: slot.tier,
      effectiveModel: slot.effectiveModel,
      modelFamily: slot.modelFamily,
      quotaBucket: slot.quotaBucket,
      pinned: slot.pinned,
      reliability,
      sampleCount: total,
      degraded,
      healthStatus,
      failureDomain: health?.failureDomain ?? null,
      retryAfter: health?.retryAfter ?? null,
      reason: health?.reason ?? null,
      extraArgs: extraArgsForCli(config, slot.cli),
    };
  }
}
