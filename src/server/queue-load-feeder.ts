import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import {
  extractTaskPipelineMetadata,
  isArchivedTaskStatus,
  isCompletedFinishStatus,
  mapTaskStatusToPipelineStage,
  type TaskPipelineMetadata,
  type TaskRepoResolution,
} from "../execution-pipeline-types.ts";
import { isDigestOrNonActionableNoise } from "../kernel/admission-filter.ts";
import {
  DEFAULT_QUEUE_LOAD_FEEDER_CONFIG,
  QueueLoadFeederPatchSchema,
  type FeederCandidateItem,
  type FeederSkippedItem,
  type MachineLoadSnapshot,
  type QueueLoadFeederConfig,
  type QueueLoadFeederStatusView,
  type QueueLoadFeederTickResult,
} from "../queue-load-feeder-types.ts";
import type { PlanningTask, PlanningTaskWithSubtasks } from "../task-planning-types.ts";

const CONFIG_KEY = "queue_load_feeder";
const LAST_TICK_KEY = "queue_load_feeder_last_tick";
const ACTIVE_DISPATCH_STATES = new Set(["queued", "dispatched", "running"]);
const OCCUPIED_TASK_STATES = new Set(["assigned", "in_progress", "pr_open", "review"]);
const ACTIVE_EXECUTION_PHASES = new Set(["queued", "executing", "qa_auditing", "fixing", "closing", "awaiting_pr"]);
const BLOCKED_TRIAGE_STATUSES = new Set(["needs_scope", "rejected", "triaging", "blocked"]);
const execFileAsync = promisify(execFile);

type TickInput = Pick<QueueLoadFeederTickResult, "trigger" | "dryRun">;
type FeederTask = PlanningTask & Partial<Pick<PlanningTaskWithSubtasks, "subtasks" | "subtaskStats">>;
type MachineSnapshotReader = (config: QueueLoadFeederConfig) => readonly MachineLoadSnapshot[];
type MachineSnapshotSample = readonly MachineLoadSnapshot[] | MachineSnapshotReader;

export interface QueueLoadAutoFeederDeps {
  db: Pick<DatabaseSync, "exec" | "prepare">;
  /** Read all task states, including children, without synchronizing or changing tasks. */
  listTasks: () => readonly FeederTask[] | Promise<readonly FeederTask[]>;
  /** A reader can reuse sampled telemetry while refreshing live dispatch occupancy. */
  getMachineSnapshots: (config: QueueLoadFeederConfig) => MachineSnapshotSample | Promise<MachineSnapshotSample>;
  resolveTaskRepo?: (task: PlanningTask) => TaskRepoResolution | null;
  getLaunchReservationRepo?: (taskId: string) => string | undefined;
  isTaskRepoPaused?: (task: PlanningTask, repoPath: string) => boolean;
  /** Queue-only adapter. The adapter owns atomic admission and must not launch the task. */
  dispatchTask: (taskId: string, options: {
    herdrFlow: { isolation: QueueLoadFeederConfig["defaultIsolation"]; host: string };
    shouldAbort: () => boolean;
  }) =>
    { queued?: boolean; dispatch: { status: string } } | Promise<{ queued?: boolean; dispatch: { status: string } }>;
  now?: () => Date;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function localTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function validTimeZone(timeZone: string): boolean {
  try {
    localTimeFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

const configPatchSchema = QueueLoadFeederPatchSchema.refine(
  (patch) => !patch.timeZone || validTimeZone(patch.timeZone),
  { path: ["timeZone"], message: "无效的时区" },
);
const manualTickSchema = z.strictObject({ dryRun: z.boolean().default(true) });

export function isWithinFeederWindow(config: QueueLoadFeederConfig, now: Date): boolean {
  if (config.scheduleMode === "all_day") return true;
  try {
    const localTime = localTimeFormatter(config.timeZone).format(now);
    const { windowStart, windowEnd } = config;
    return windowStart <= windowEnd
      ? localTime >= windowStart && localTime < windowEnd
      : localTime >= windowStart || localTime < windowEnd;
  } catch {
    return false;
  }
}

async function realPathOrNormalized(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return normalize(path).replace(/\/$/, "") || "/";
  }
}

async function inspectRepo(path: string): Promise<{ root: string; commonDir: string } | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      { encoding: "utf8", timeout: 1500 },
    );
    const [root, commonDir] = stdout.trimEnd().split("\n");
    if (!root || !commonDir) return null;
    const [canonicalRoot, canonicalCommonDir] = await Promise.all([realPathOrNormalized(root), realPathOrNormalized(commonDir)]);
    return { root: canonicalRoot, commonDir: canonicalCommonDir };
  } catch {
    return null;
  }
}

type RepoInspection = { resolvedPath: string; repo: Awaited<ReturnType<typeof inspectRepo>> };

function repoPathFor(task: PlanningTask, pipeline: TaskPipelineMetadata, resolveTaskRepo: QueueLoadAutoFeederDeps["resolveTaskRepo"]): string {
  const pinnedCwd = text(pipeline.herdrFlow?.cwd);
  if (pinnedCwd) return pinnedCwd;
  const raw = record(task.metadata.pipeline);
  const resolved = resolveTaskRepo?.(task);
  if (resolved) return resolved.source === "fallback" ? "" : text(resolved.repoPath);
  if ((raw?.repoMatchSource ?? task.metadata.repoMatchSource) === "fallback") return "";
  return text(raw?.resolvedRepoPath) || text(raw?.repoPath) || text(task.metadata.resolvedRepoPath) ||
    text(task.metadata.repoPath) || text(task.classification?.canonicalWorkspace);
}

function holdsActiveDispatch(task: PlanningTask, pipeline: TaskPipelineMetadata): boolean {
  if (isCompletedFinishStatus(task.status) || isArchivedTaskStatus(task.status)) return false;
  const { directDispatch, execution } = pipeline;
  return ACTIVE_DISPATCH_STATES.has(directDispatch?.status ?? "") ||
    directDispatch?.delivery?.state === "awaiting_closeout" || directDispatch?.delivery?.state === "pr_open" ||
    execution?.closeout?.status === "pending" || execution?.closeout?.status === "pr_open" ||
    Boolean(execution && !execution.closeout && ACTIVE_EXECUTION_PHASES.has(execution.subphase));
}

type RunnableCandidate = {
  item: Omit<FeederCandidateItem, "targetMachine">;
  repoKeys: string[];
  requestedHost: string;
};

function normalizeRepoKey(value: unknown): string {
  return text(value).toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
}

function scanTasks(
  tasks: readonly FeederTask[], config: QueueLoadFeederConfig, now: Date,
  { resolveTaskRepo, isTaskRepoPaused, getLaunchReservationRepo }:
    Pick<QueueLoadAutoFeederDeps, "resolveTaskRepo" | "isTaskRepoPaused" | "getLaunchReservationRepo">,
  repoCache: ReadonlyMap<string, RepoInspection>, onlyTaskId?: string,
) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const parents = new Set(tasks.map((task) => task.parentId));
  const uninspectedPaths = new Set<string>();
  const occupiedRepos = new Set<string>();
  const skipped: FeederSkippedItem[] = [];
  const candidates: RunnableCandidate[] = [];
  const rows = tasks.map((task) => {
    const pipeline = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const launchRepo = getLaunchReservationRepo?.(task.id);
    return { task, pipeline, launchRepo, dispatched: launchRepo !== undefined || holdsActiveDispatch(task, pipeline) };
  });

  function identifyRepo(task: PlanningTask, pipeline: TaskPipelineMetadata, inUse = false, launchRepo?: string) {
    const raw = record(task.metadata.pipeline);
    const repoKey = normalizeRepoKey(raw?.repoKey) || normalizeRepoKey(task.metadata.repoKey);
    const repository = normalizeRepoKey(task.classification?.repository);
    const dispatchedPath = inUse ? text(pipeline.directDispatch?.repoPath) : "";
    const path = launchRepo || dispatchedPath || repoPathFor(task, pipeline, resolveTaskRepo);
    const inspection = repoCache.get(path);
    if (isAbsolute(path) && !inspection) uninspectedPaths.add(path);
    const { resolvedPath = "", repo } = inspection ?? {};
    const keys = [repoKey, repository, resolvedPath, repo?.root, repo?.commonDir].filter((value): value is string => Boolean(value));
    return { repoKey: repoKey || repository || repo?.commonDir || "", repoPath: repo?.root ?? "", keys };
  }

  for (const { task, pipeline, launchRepo, dispatched } of rows) {
    if (!dispatched && !OCCUPIED_TASK_STATES.has(task.status)) continue;
    for (const key of identifyRepo(task, pipeline, true, launchRepo).keys) occupiedRepos.add(key);
  }

  for (const { task, pipeline, dispatched } of rows) {
    if (onlyTaskId && task.id !== onlyTaskId) continue;
    const skip = (reason: FeederSkippedItem["reason"], detail?: string) =>
      skipped.push({ taskId: task.id, title: task.title, reason, ...(detail ? { detail } : {}) });
    if (task.status !== "todo" || mapTaskStatusToPipelineStage(task.status, task.metadata) !== "todo") {
      // Finished and working tasks contributed to occupancy only.
      if (task.status === "todo") skip("not_todo");
      continue;
    }
    if (dispatched) { skip("already_dispatched"); continue; }
    if (task.snoozedUntil && !(Date.parse(task.snoozedUntil) <= now.getTime())) { skip("snoozed"); continue; }
    if (task.type === "epic" || parents.has(task.id) || task.subtasks?.length || task.subtaskStats?.total) { skip("epic_or_parent"); continue; }
    const noise = isDigestOrNonActionableNoise(task.title, task.description);
    if (noise.noisy) { skip("noise_title", noise.reason); continue; }
    const autoQueue = record(task.metadata.pipeline)?.autoQueue;
    if (autoQueue === false) { skip("opt_out"); continue; }
    // Older metadata may still use "rejected" or "blocked", which the triage reader normalizes to "unreviewed".
    const triageStatus = record(task.metadata.triage)?.status;
    if ((typeof triageStatus === "string" && BLOCKED_TRIAGE_STATUSES.has(triageStatus)) ||
      (triageStatus !== "verified" && autoQueue !== true &&
        (config.optInMode === "verified_only" || task.sourceRef?.startsWith("signal://")))) {
      skip("not_verified");
      continue;
    }
    if (autoQueue !== true && config.optInMode === "explicit_only") { skip("not_opted_in"); continue; }
    if ((pipeline.complexity === "complex" || pipeline.design) && pipeline.design?.status !== "approved") {
      skip("design_required");
      continue;
    }
    const unmet = task.dependsOn.filter((id) => !isCompletedFinishStatus(byId.get(id)?.status ?? ""));
    if (unmet.length) { skip("dependency_blocked", unmet.join(", ")); continue; }
    const repo = identifyRepo(task, pipeline);
    if (isTaskRepoPaused?.(task, repo.repoPath)) { skip("not_verified", "目标仓库已暂停"); continue; }
    if (!repo.repoPath) { skip("repo_unresolved"); continue; }
    if (repo.keys.some((key) => occupiedRepos.has(key))) { skip("repo_busy", repo.repoPath); continue; }
    if (!Number.isInteger(task.priority) || task.priority < 1 || task.priority > 10) {
      skip("not_todo", "无效的任务优先级");
      continue;
    }
    const targetHost = pipeline.targetHost.toLowerCase();
    candidates.push({
      item: {
        taskId: task.id, title: task.title, project: task.project, priority: task.priority,
        createdAt: task.createdAt, repoKey: repo.repoKey, repoPath: repo.repoPath,
        verifyCommand: text(task.verifyCommand) || null, autoQueue: autoQueue === true ? true : null,
      },
      repoKeys: repo.keys,
      requestedHost: targetHost === "auto" ? text(pipeline.herdrFlow?.host).toLowerCase() || "auto" : targetHost,
    });
  }

  candidates.sort(({ item: a }, { item: b }) => b.priority - a.priority ||
    a.createdAt.localeCompare(b.createdAt) || a.taskId.localeCompare(b.taskId));
  return { candidates, skipped, uninspectedPaths };
}

function availableMachine(
  machines: readonly MachineLoadSnapshot[],
  requestedHost: string,
  slots: (machine: MachineLoadSnapshot) => number,
) {
  const matching = machines.filter((machine) => requestedHost === "auto" || requestedHost === machine.machine.toLowerCase());
  const permitted = matching.filter((machine) => !machine.blockReasons.includes("machine_not_allowed"));
  const available = permitted.filter((machine) => machine.loadAdmissible && slots(machine) > 0);
  available.sort((a, b) => slots(b) - slots(a) ||
    (a.cpuLoadRatio ?? Infinity) - (b.cpuLoadRatio ?? Infinity) || a.machine.localeCompare(b.machine));
  const reason: FeederSkippedItem["reason"] = !matching.length ? "machine_offline"
    : !permitted.length ? "machine_not_allowed"
    : permitted.find((snapshot) => snapshot.loadAdmissible) ? "queue_full"
    : permitted[0]?.blockReasons[0] ?? "load_unknown";
  return { machine: available[0], reason };
}

export class QueueLoadAutoFeederService {
  private readonly deps: QueueLoadAutoFeederDeps;
  private inFlight = false;
  private runState: "manual" | "running" | "stopped" = "manual";
  private runGeneration = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(deps: QueueLoadAutoFeederDeps) {
    this.deps = deps;
    deps.db.exec(`CREATE TABLE IF NOT EXISTS opc_pipeline_settings (
      key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private readSetting(key: string): { value: unknown; updatedAt: string } | undefined {
    const row = this.deps.db.prepare("SELECT value_json, updated_at FROM opc_pipeline_settings WHERE key = ?")
      .get(key) as { value_json: string; updated_at: string } | undefined;
    if (!row) return undefined;
    try {
      return { value: JSON.parse(row.value_json) as unknown, updatedAt: row.updated_at };
    } catch {
      return { value: null, updatedAt: row.updated_at };
    }
  }

  private writeSetting(key: string, value: unknown, updatedAt: string): void {
    this.deps.db.prepare(`INSERT INTO opc_pipeline_settings (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(value), updatedAt);
  }

  getConfig(): QueueLoadFeederConfig {
    const stored = this.readSetting(CONFIG_KEY);
    const defaults = { ...DEFAULT_QUEUE_LOAD_FEEDER_CONFIG, allowedMachines: [...DEFAULT_QUEUE_LOAD_FEEDER_CONFIG.allowedMachines] };
    if (!stored) return { ...defaults, enabled: process.env.OPC_QUEUE_FEEDER_ENABLED === "1" };
    const { updatedAt: _updatedAt, ...patch } = record(stored.value) ?? {};
    const parsed = configPatchSchema.safeParse(patch);
    return { ...defaults, ...(parsed.success ? parsed.data : {}), updatedAt: stored.updatedAt };
  }

  updateConfig(patch: unknown): QueueLoadFeederConfig {
    const config = { ...this.getConfig(), ...configPatchSchema.parse(patch), updatedAt: this.now().toISOString() };
    this.writeSetting(CONFIG_KEY, config, config.updatedAt);
    if (this.runState === "running") this.scheduleNextTick();
    return config;
  }

  getLastTick(): QueueLoadFeederTickResult | null {
    const value = record(this.readSetting(LAST_TICK_KEY)?.value);
    return typeof value?.tickId === "string" ? value as unknown as QueueLoadFeederTickResult : null;
  }

  async getStatus(): Promise<QueueLoadFeederStatusView> {
    const config = this.getConfig();
    const preview = config.enabled ? await this.runTick({ trigger: "manual", dryRun: true }, config) : null;
    const sample = preview ? null : await this.deps.getMachineSnapshots(config);
    return {
      config,
      inScheduleWindow: preview?.inScheduleWindow ?? isWithinFeederWindow(config, this.now()),
      machines: preview?.machines ?? [...(typeof sample === "function" ? sample(config) : sample ?? [])],
      eligiblePreview: preview?.proposed ?? [],
      lastTick: this.getLastTick(),
    };
  }

  start(): void {
    if (this.runState === "running") return;
    this.runState = "running";
    this.scheduleNextTick();
  }

  isRunning(): boolean {
    // A standalone service accepts manual ticks until explicitly stopped.
    return this.runState !== "stopped";
  }

  stop(): void {
    this.runState = "stopped";
    this.runGeneration += 1;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleNextTick(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { enabled, intervalSec } = this.getConfig();
    if (!enabled) return;
    const generation = this.runGeneration;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick({ trigger: "scheduled", dryRun: false })
        .catch((error: unknown) => console.error("Queue load feeder tick failed", error))
        .finally(() => {
          if (this.runState === "running" && this.runGeneration === generation && !this.timer) this.scheduleNextTick();
        });
    }, intervalSec * 1000);
    this.timer.unref();
  }

  async tick(input: TickInput): Promise<QueueLoadFeederTickResult> {
    return this.runTick(input, this.getConfig());
  }

  private isCurrentRun(generation: number | undefined): boolean {
    return generation === undefined || (this.isRunning() && this.runGeneration === generation);
  }

  private liveConfig(result: QueueLoadFeederTickResult): QueueLoadFeederConfig | undefined {
    const config = this.getConfig();
    result.inScheduleWindow = isWithinFeederWindow(config, this.now());
    if (config.enabled && result.inScheduleWindow) return config;
    result.skipped.push({ taskId: null, reason: config.enabled ? "outside_window" : "disabled" });
  }

  private async runTick(input: TickInput, config: QueueLoadFeederConfig): Promise<QueueLoadFeederTickResult> {
    const now = this.now();
    const generation = input.dryRun ? undefined : this.runGeneration;
    const result: QueueLoadFeederTickResult = {
      tickId: randomUUID(), ...input, inScheduleWindow: isWithinFeederWindow(config, now),
      startedAt: now.toISOString(), finishedAt: now.toISOString(), scannedCount: 0, eligibleCount: 0,
      machines: [], proposed: [], enqueued: [], skipped: [],
    };
    if (!this.isCurrentRun(generation)) {
      result.skipped.push({ taskId: null, reason: "stopped" });
      return result;
    }
    if (!input.dryRun && this.inFlight) {
      result.skipped.push({ taskId: null, reason: "tick_in_flight" });
      return result;
    }

    if (!input.dryRun) this.inFlight = true;
    try {
      const blocked = !config.enabled ? "disabled" : !result.inScheduleWindow ? "outside_window" : null;
      if (blocked) result.skipped.push({ taskId: null, reason: blocked });
      if (input.dryRun || !blocked) await this.fillQueue(result, config, generation);
      result.finishedAt = this.now().toISOString();
      if (!this.isCurrentRun(generation)) result.skipped.push({ taskId: null, reason: "stopped" });
      else if (!input.dryRun) this.writeSetting(LAST_TICK_KEY, result, result.finishedAt);
      return result;
    } finally {
      if (!input.dryRun) this.inFlight = false;
    }
  }

  private async readTaskScan(
    result: QueueLoadFeederTickResult,
    config: QueueLoadFeederConfig,
    generation: number | undefined,
    repoCache: Map<string, RepoInspection>,
    taskId?: string,
    previewTasks?: readonly FeederTask[],
  ) {
    while (this.isCurrentRun(generation)) {
      const taskList = previewTasks ?? this.deps.listTasks();
      previewTasks = undefined;
      const synchronous = !(taskList instanceof Promise);
      const tasks = synchronous ? taskList : await taskList;
      if (!this.isCurrentRun(generation)) return;
      const current = result.dryRun ? config : this.liveConfig(result);
      if (!current) return;
      const scan = scanTasks(tasks, current, this.now(), this.deps, repoCache, taskId);
      if (!scan.uninspectedPaths.size) return { tasks, scan, synchronous };
      for (const path of scan.uninspectedPaths) {
        const resolvedPath = await realPathOrNormalized(path);
        repoCache.set(path, { resolvedPath, repo: await inspectRepo(resolvedPath) });
        if (!this.isCurrentRun(generation)) return;
      }
      // Git probes yielded to task edits. Read the task table again with the inspection cache populated.
    }
  }

  private async fillQueue(
    result: QueueLoadFeederTickResult, config: QueueLoadFeederConfig, generation: number | undefined,
  ): Promise<void> {
    const [sample, previewTasks] = await Promise.all([
      this.deps.getMachineSnapshots(config),
      result.dryRun ? this.deps.listTasks() : undefined,
    ]);
    if (!this.isCurrentRun(generation)) return;
    const repoCache = new Map<string, RepoInspection>();
    const initial = await this.readTaskScan(result, config, generation, repoCache, undefined, previewTasks);
    if (!initial) return;
    const initialConfig = result.dryRun ? config : this.liveConfig(result);
    if (!initialConfig) return;
    result.machines = [...(typeof sample === "function" ? sample(initialConfig) : sample)];
    result.scannedCount = initial.tasks.filter((task) => task.status === "todo").length;
    result.eligibleCount = initial.scan.candidates.length;
    result.skipped.push(...initial.scan.skipped);

    const remainingSlots = new Map<string, number>();
    const reservedRepos = new Set<string>();
    const slots = (machine: MachineLoadSnapshot) => Math.min(
      machine.availableInsertSlots,
      remainingSlots.get(machine.machine) ?? Infinity,
    );
    for (const candidate of initial.scan.candidates) {
      if (!this.isCurrentRun(generation)) break;
      let current = config;
      let selected = candidate;
      let machines: readonly MachineLoadSnapshot[] = result.machines;
      let currentSample = sample;
      let synchronousTasks = initial.synchronous;
      if (!result.dryRun) {
        const beforeScan = this.liveConfig(result);
        if (!beforeScan) break;
        if (result.proposed.length >= beforeScan.maxEnqueuePerTick) {
          result.skipped.push({ taskId: candidate.item.taskId, title: candidate.item.title, reason: "budget_exhausted" });
          continue;
        }
        if (typeof sample !== "function") currentSample = await this.deps.getMachineSnapshots(beforeScan);
        const latest = await this.readTaskScan(result, beforeScan, generation, repoCache, candidate.item.taskId);
        if (!latest || !this.isCurrentRun(generation)) break;
        const afterScan = this.liveConfig(result);
        if (!afterScan) break;
        const freshCandidate = latest.scan.candidates[0];
        if (!freshCandidate) {
          result.skipped.push(latest.scan.skipped[0] ?? {
            taskId: candidate.item.taskId, title: candidate.item.title, reason: "not_todo",
          });
          continue;
        }
        current = afterScan;
        selected = freshCandidate;
        synchronousTasks = latest.synchronous;
        machines = typeof currentSample === "function" ? currentSample(current) : currentSample;
        result.machines = [...machines];
      }
      const { item, requestedHost, repoKeys } = selected;
      const skip = (reason: FeederSkippedItem["reason"], detail?: string) =>
        result.skipped.push({ taskId: item.taskId, title: item.title, reason, ...(detail ? { detail } : {}) });
      if (repoKeys.some((key) => reservedRepos.has(key))) { skip("repo_busy", item.repoPath); continue; }
      if (result.proposed.length >= current.maxEnqueuePerTick) { skip("budget_exhausted"); continue; }
      const { machine, reason } = availableMachine(machines, requestedHost, slots);
      if (!machine) {
        skip(reason, requestedHost === "auto" ? undefined : requestedHost);
        continue;
      }

      result.proposed.push({ ...item, targetMachine: machine.machine });
      remainingSlots.set(machine.machine, slots(machine) - 1);
      for (const key of repoKeys) reservedRepos.add(key);
      if (result.dryRun) continue;
      try {
        const receipt = await this.deps.dispatchTask(item.taskId, {
          herdrFlow: { isolation: current.defaultIsolation, host: machine.machine },
          shouldAbort: () => {
            if (!this.isCurrentRun(generation)) return true;
            const latest = this.getConfig();
            const now = this.now();
            if (!latest.enabled || !isWithinFeederWindow(latest, now) || latest.defaultIsolation !== current.defaultIsolation ||
              result.proposed.length > latest.maxEnqueuePerTick) return true;
            if (synchronousTasks) {
              const tasks = this.deps.listTasks();
              if (tasks instanceof Promise) return true;
              const scan = scanTasks(tasks, latest, now, this.deps, repoCache, item.taskId);
              const eligible = scan.candidates[0];
              if (scan.uninspectedPaths.size || !eligible || eligible.item.repoPath !== item.repoPath ||
                eligible.requestedHost !== requestedHost) return true;
            }
            if (typeof currentSample !== "function") return false;
            return !currentSample(latest).some((snapshot) =>
              snapshot.machine === machine.machine && snapshot.loadAdmissible && snapshot.availableInsertSlots > 0);
          },
        });
        if (receipt.dispatch.status !== "queued" || receipt.queued === false) {
          skip("dispatch_error", `入队回执状态为 ${receipt.dispatch.status}`);
          continue;
        }
        result.enqueued.push({
          taskId: item.taskId, title: item.title, machine: machine.machine, repoPath: item.repoPath,
          queued: true, dispatchStatus: receipt.dispatch.status, at: this.now().toISOString(),
        });
      } catch (error) {
        skip("dispatch_error", error instanceof Error ? error.message : String(error));
      }
    }
  }
}

function badInput(c: Context, message: string): Response {
  return c.json({ error: "invalid_queue_feeder_request", message }, 400);
}

export function registerQueueLoadFeederRoutes(app: Hono, service: QueueLoadAutoFeederService, guard?: MiddlewareHandler): void {
  const base = "/api/opc/pipeline/queue-feeder";
  const tickPath = `${base}/tick`;
  if (guard) {
    app.use(base, guard);
    app.use(tickPath, guard);
  }

  app.get(base, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await service.getStatus());
  });
  app.patch(base, async (c) => {
    c.header("Cache-Control", "no-store");
    let body: unknown;
    try { body = await c.req.json(); } catch { return badInput(c, "请求体不是合法 JSON"); }
    const parsed = configPatchSchema.safeParse(body);
    if (!parsed.success) return badInput(c, parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("，"));
    return c.json(service.updateConfig(parsed.data));
  });
  app.post(tickPath, async (c) => {
    c.header("Cache-Control", "no-store");
    const raw = await c.req.text();
    let body: unknown;
    try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { return badInput(c, "请求体不是合法 JSON"); }
    const parsed = manualTickSchema.safeParse(body);
    if (!parsed.success) return badInput(c, "dryRun 必须是布尔值");
    return c.json(await service.tick({ trigger: "manual", dryRun: parsed.data.dryRun }));
  });
}
