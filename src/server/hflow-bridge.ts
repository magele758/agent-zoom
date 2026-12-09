/**
 * OPC OS control plane ↔ hflow v2 execution plane.
 * Writes an ExecutionSpec, launches `hflow run --json-events`, and folds
 * NDJSON into the planning task so the board can observe fleet work.
 */
import { execFile, spawn } from "node:child_process";
import { createReadStream, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import {
  FORMATION_MODES,
  TASK_RISK_TIERS,
  extractTaskPipelineMetadata,
  type CloseoutPolicyMode,
  type CloseoutState,
  type ExecutionSpec,
  type FleetNodeSummary,
  type FormationMode,
  type HflowExecutionSnapshot,
  type HflowGraphResponse,
  type HflowGraphSnapshot,
  type HflowWorkerSnapshot,
  type QaAuditState,
  type TaskRiskTier,
} from "../execution-pipeline-types.ts";
import type {
  HflowDeliverySummary,
  HflowDeliveryStatus,
  HflowV3RunProjection,
  UiVerifyGateSummary,
} from "../hflow-v3-fusion-types.ts";
import type { PlanningTask, PlanningTaskStatus } from "../task-planning-types.ts";
import type { PpengTargetContext } from "../ppeng-eval-gate-types.ts";
import type { LoadBalanceStrategy, ReferenceRepoContext } from "../unified-dispatch-types.ts";
import { ApiError } from "./logic.ts";
import { redactScreenLine } from "./herdr-control.ts";
import type { HflowV3LedgerService } from "./hflow-v3-ledger.ts";
import { parseSshHostAliases, readHubMachines } from "./ops-fleet.ts";
import { checkPpengCapabilityGate, isPpengAgentCoreTarget, isPpengDegradedVerdict, ppengTaskTarget, readPpengGateBaseSha, type PpengGateEvaluator } from "./ppeng-eval-gate.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

const DEFAULT_MAX_FIX_ROUNDS = 10;
const DEFAULT_MAX_DURATION_SECS = 3600;
const DEFAULT_MAX_COST_USD = 25;
const LOG_TAIL_LIMIT = 40;
const PERSIST_DEBOUNCE_MS = 200;
const FLEET_CACHE_MS = 60_000;
const NODE_PROBE_TIMEOUT_MS = 15_000;
const SYNC_TIMEOUT_MS = 120_000;
const TAIL_TIMEOUT_MS = 8_000;
const GRAPH_TIMEOUT_MS = 4_000;

interface HflowGraphOptions {
  ifRevision?: string;
  live?: boolean;
}

interface HflowGraphQuery extends HflowGraphOptions {
  runId?: string;
  batchId?: string;
  repoPath?: string;
}

const LOAD_BALANCE_STRATEGIES: readonly LoadBalanceStrategy[] = [
  "balanced",
  "least_loaded",
  "quota_first",
  "pinned",
];

const WORKER_ROLES = ["driver", "navigator", "racer", "shard", "relay", "auditor", "solo"] as const;

const CLOSEOUT_STATUSES = ["pending", "committed", "merged", "pr_open", "cleaned", "failed"] as const;

const IMMEDIATE_EVENTS = new Set([
  "formation_resolved",
  "worker_spawned",
  "worker_completed",
  "qa_round_start",
  "verify_result",
  "audit_result",
  "qa_fix_dispatched",
  "qa_escalation",
  "qa_passed",
  "qa_exhausted",
  "closeout_started",
  "closeout_completed",
  "execution_finished",
  "ui_verify_result",
  "ui_verify.finished",
  "delivery.started",
  "delivery.judged",
  "delivery.escalated",
  "delivery.shipped",
  "delivery.failed",
  "verdict.submitted",
]);

export interface HflowProcessHandle {
  pid?: number;
  onLine: (cb: (line: string) => void) => void;
  onExit: (cb: (code: number | null, stderr: string) => void) => void;
  kill: () => void;
}

export interface HflowBridgeDeps {
  taskPlanning: TaskPlanningStore;
  hflowBin?: string;
  specDir?: string;
  vizDir?: string;
  resolveRepoPath?: (project: string) => string | null;
  evaluatePpengGate?: PpengGateEvaluator;
  getRepoPolicy?: (project: string) => { protectedRepo: boolean; autoPush: boolean; defaultHost: string };
  spawnHflow?: (bin: string, args: string[], cwd: string) => HflowProcessHandle;
  execHflow?: (bin: string, args: string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  ledger?: HflowV3LedgerService;
  stopDirectTask?: (taskId: string) => Promise<unknown>;
  hcBin?: string;
  execHc?: (bin: string, args: string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  onExecutionFinished?: (evt: {
    taskId: string;
    ok: boolean;
    execution: HflowExecutionSnapshot;
    awaitingCloseout?: boolean;
  }) => Promise<void> | void;
}

export interface HflowLaunchOptions {
  formation?: FormationMode;
  riskTier?: TaskRiskTier;
  targetHost?: string;
  skipAudit?: boolean;
  maxFixRounds?: number;
  strategy?: LoadBalanceStrategy;
  pinnedRunner?: string | null;
  referenceRepos?: ReferenceRepoContext[];
  autoCreatePr?: boolean;
}

type HflowExecutionSpec = Omit<ExecutionSpec, "closeoutPolicy"> & {
  closeoutPolicy: Omit<ExecutionSpec["closeoutPolicy"], "mode"> & { mode: CloseoutPolicyMode | "manual" };
};

export interface HflowTailView {
  taskId: string;
  worker: string | null;
  batchId: string | null;
  active: boolean;
  logTail: string[];
  output: string;
  exitCode: number | null;
}

export interface HflowSyncNodesResult {
  ok: true;
  exitCode: number;
  stdout: string;
  stderr: string;
  result: unknown;
}

interface ActiveRun {
  handle: HflowProcessHandle;
  repoPath: string;
  ppengTarget: PpengTargetContext | null;
  baseSha: string | null;
  finalized: boolean;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function spawnHflowProcess(bin: string, args: string[], cwd: string): HflowProcessHandle {
  const child = spawn(bin, args, {
    cwd,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lineCbs: Array<(line: string) => void> = [];
  const exitCbs: Array<(code: number | null, stderr: string) => void> = [];
  const pendingLines: string[] = [];
  let pendingExit: { code: number | null; stderr: string } | null = null;
  let stderr = "";
  let buffer = "";
  let settled = false;

  const emitLine = (line: string) => {
    if (lineCbs.length === 0) {
      pendingLines.push(line);
      if (pendingLines.length > 500) pendingLines.shift();
      return;
    }
    for (const cb of lineCbs) {
      try {
        cb(line);
      } catch {
        // A bad observer must not tear down the child stream.
      }
    }
  };

  const emitExit = (code: number | null, text: string) => {
    if (settled) return;
    settled = true;
    if (exitCbs.length === 0) {
      pendingExit = { code, stderr: text };
      return;
    }
    for (const cb of exitCbs) {
      try {
        cb(code, text);
      } catch {
        // Same isolation for exit observers.
      }
    }
  };

  const consume = (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1_000_000) {
      emitLine(buffer.slice(0, 2000));
      buffer = "";
      return;
    }
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      emitLine(buffer.slice(0, nl).replace(/\r$/, ""));
      buffer = buffer.slice(nl + 1);
    }
  };

  const asText = (chunk: string | Buffer) => (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string | Buffer) => consume(asText(chunk)));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string | Buffer) => {
    stderr += asText(chunk);
    if (stderr.length > 16_000) stderr = stderr.slice(-16_000);
  });
  child.on("error", (error) => {
    stderr = stderr ? `${stderr}\n${error.message}` : error.message;
    emitExit(null, stderr);
  });
  child.on("close", (code) => {
    if (buffer.trim()) emitLine(buffer.replace(/\r$/, ""));
    buffer = "";
    emitExit(code, stderr);
  });

  return {
    pid: child.pid,
    onLine(cb) {
      lineCbs.push(cb);
      if (pendingLines.length === 0) return;
      const queued = pendingLines.splice(0);
      for (const line of queued) emitLine(line);
    },
    onExit(cb) {
      exitCbs.push(cb);
      if (!pendingExit) return;
      const queued = pendingExit;
      pendingExit = null;
      try {
        cb(queued.code, queued.stderr);
      } catch {
        // Exit observers are isolated from the child lifecycle.
      }
    },
    kill() {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    },
  };
}

export function execHflowCommand(bin: string, args: string[], timeoutMs = 8000, cwd?: string): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        cwd,
      },
      (error, stdout, stderr) => {
        const err = error as NodeJS.ErrnoException | null;
        const exitCode = !err ? 0 : typeof err.code === "number" ? err.code : 1;
        const out = typeof stdout === "string" ? stdout : "";
        const errText = typeof stderr === "string" && stderr.trim() ? stderr : err?.message ?? "";
        resolvePromise({ stdout: out, stderr: errText, exitCode });
      },
    );
  });
}

export class HflowBridgeService {
  private readonly live = new Map<string, HflowExecutionSnapshot>();
  private readonly runs = new Map<string, ActiveRun>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly desiredStatus = new Map<string, PlanningTaskStatus>();
  private readonly desiredPrUrl = new Map<string, string>();
  private readonly terminalFailure = new Set<string>();
  private readonly pendingEscalations = new Map<string, string[]>();
  private readonly pendingLogSeed = new Map<string, string[]>();
  private readonly lastOpts = new Map<string, HflowLaunchOptions>();
  private fleetCache: { at: number; nodes: FleetNodeSummary[] } | null = null;
  private fleetInflight: Promise<FleetNodeSummary[]> | null = null;
  private specSeq = 0;
  private disposed = false;

  constructor(private readonly deps: HflowBridgeDeps) {}

  buildExecutionSpec(task: PlanningTask, opts?: HflowLaunchOptions): HflowExecutionSpec {
    this.assertLaunchOptions(opts);
    const repoPath = this.deps.resolveRepoPath?.(task.project)?.trim() || "";
    if (!repoPath) {
      throw new ApiError(400, "missing_repo_path", `项目「${task.project || "unknown"}」没有可执行的仓库路径`);
    }
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const policy = this.repoPolicy(task.project);
    const riskTier = opts?.riskTier ?? pipe.riskTier;
    const formation = opts?.formation ?? pipe.formation;
    const targetHost =
      nonempty(opts?.targetHost) ?? storedTargetHost(task.metadata) ?? nonempty(policy.defaultHost) ?? "auto";
    const requiresCapabilityGate = isPpengAgentCoreTarget(ppengTaskTarget(task, repoPath));
    const mode = requiresCapabilityGate
      ? "manual"
      : policy.protectedRepo || opts?.autoCreatePr ? "open_pr" : "auto_merge";
    const strategy = opts?.strategy ?? "balanced";
    return {
      version: "2.0",
      taskId: task.id,
      project: task.project,
      repoPath,
      title: task.title,
      description: task.description ?? "",
      formation,
      complexity: pipe.complexity,
      riskTier,
      verifyCommand: task.verifyCommand?.trim() ?? "",
      designDocPath: pipe.design?.designDocPath?.trim() || null,
      referenceRepos: opts?.referenceRepos ? [...opts.referenceRepos] : [],
      qaPolicy: {
        skipAudit: opts?.skipAudit ?? riskTier === "trivial",
        maxFixRounds: clampRounds(opts?.maxFixRounds),
        enableAutoEscalation: true,
        maxDurationSecs: DEFAULT_MAX_DURATION_SECS,
        maxCostUsd: DEFAULT_MAX_COST_USD,
      },
      closeoutPolicy: {
        mode,
        autoPush: !requiresCapabilityGate && policy.autoPush,
        protectedRepo: policy.protectedRepo,
        cleanupAll: true,
      },
      fleet: {
        targetHost,
        preferredNodes: targetHost !== "auto" ? [targetHost] : [],
        gitHubHost: this.gitHubHost(),
        loadBalanceStrategy: strategy,
        pinnedRunner: opts?.pinnedRunner ?? null,
      },
    };
  }

  async launchExecution(
    taskId: string,
    opts?: HflowLaunchOptions,
  ): Promise<{ taskId: string; specPath: string; execution: HflowExecutionSnapshot }> {
    this.assertActive();
    const task = this.deps.taskPlanning.getTask(taskId);
    const spec = this.buildExecutionSpec(task, opts);
    const specPath = this.writeSpec(taskId, spec);
    const now = nowIso();
    const seeded = this.pendingEscalations.get(taskId) ?? [];
    const logSeed = this.pendingLogSeed.get(taskId) ?? [];
    this.pendingEscalations.delete(taskId);
    this.pendingLogSeed.delete(taskId);
    this.terminalFailure.delete(taskId);
    this.lastOpts.set(taskId, cloneOptions(opts));

    const execution = initialExecution(spec, seeded, logSeed, now);
    this.live.set(taskId, execution);
    this.desiredStatus.set(taskId, "in_progress");
    this.schedulePersist(taskId, true);
    this.stopRun(taskId);

    const target = ppengTaskTarget(task, spec.repoPath);
    const ppengTarget = isPpengAgentCoreTarget(target) ? target : null;
    const baseSha = ppengTarget ? readPpengGateBaseSha(spec.repoPath) : null;
    const bin = this.hflowBinary();
    const args = ["run", "--spec-file", specPath, "--json-events"];
    let handle: HflowProcessHandle;
    try {
      handle = (this.deps.spawnHflow ?? spawnHflowProcess)(bin, args, spec.repoPath);
    } catch (error) {
      this.failStart(taskId, execution, error);
      throw new ApiError(502, "hflow_spawn_failed", messageOf(error));
    }

    const run: ActiveRun = {
      handle,
      repoPath: spec.repoPath,
      ppengTarget,
      baseSha,
      finalized: false,
    };
    this.runs.set(taskId, run);
    handle.onLine((line) => {
      if (run.finalized || this.runs.get(taskId) !== run || this.disposed) return;
      try {
        this.ingestLine(taskId, line);
      } catch {
        this.appendLog(taskId, line);
      }
    });
    handle.onExit((code, stderr) => {
      if (run.finalized || this.runs.get(taskId) !== run || this.disposed) return;
      run.finalized = true;
      void this.settle(taskId, run, code, stderr).catch((error) => {
        if (this.runs.get(taskId) !== run || this.disposed) return;
        this.rejectCapabilityCompletion(taskId, execution, messageOf(error));
        this.finishRun(taskId, false, execution);
      });
    });

    return { taskId, specPath, execution: cloneJson(this.live.get(taskId) ?? execution) };
  }

  async probeFleetNodes(forceRefresh = false): Promise<FleetNodeSummary[]> {
    this.assertActive();
    const startRefresh = (): Promise<FleetNodeSummary[]> => {
      if (this.fleetInflight) return this.fleetInflight;
      const pending = this.loadFleetNodes()
        .then((nodes) => {
          this.fleetCache = { at: Date.now(), nodes };
          return nodes;
        })
        .finally(() => {
          if (this.fleetInflight === pending) this.fleetInflight = null;
        });
      this.fleetInflight = pending;
      return pending;
    };
    if (!forceRefresh && this.fleetCache) {
      if (Date.now() - this.fleetCache.at >= FLEET_CACHE_MS) {
        void startRefresh().catch(() => {});
      }
      return cloneJson(this.fleetCache.nodes);
    }
    const nodes = await startRefresh();
    return cloneJson(nodes);
  }

  async syncHflowToNodes(): Promise<HflowSyncNodesResult> {
    this.assertActive();
    await this.assertHflowV3Binary();
    const result = await this.runHflow(["sync-nodes", "--json"], SYNC_TIMEOUT_MS);
    let parsed: unknown = null;
    if (result.stdout.trim()) {
      try {
        parsed = parseJsonValue(result.stdout);
      } catch {
        parsed = null;
      }
    }
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout || `hflow sync-nodes 退出码 ${result.exitCode}`).trim().slice(0, 500);
      throw new ApiError(502, "hflow_sync_failed", detail);
    }
    this.fleetCache = null;
    return { ok: true, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, result: parsed };
  }

  async tailWorker(taskId: string, workerName?: string): Promise<HflowTailView> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const execution = this.live.get(taskId) ?? extractTaskPipelineMetadata(task.metadata, task.sourceRef).execution;
    const worker = workerName?.trim() || null;
    const batchId = execution?.batchId ?? null;
    const logTail = [...(execution?.logTail ?? [])];
    const active = this.runs.get(taskId)?.finalized === false;
    if (!batchId) {
      return { taskId, worker, batchId: null, active, logTail, output: "", exitCode: null };
    }
    const args = ["tail", "--batch", batchId, "-n", String(LOG_TAIL_LIMIT)];
    if (worker) args.push("-j", worker);
    const cwd = this.deps.resolveRepoPath?.(task.project)?.trim() || undefined;
    try {
      const result = await this.runHflow(args, TAIL_TIMEOUT_MS, cwd);
      const output = (result.exitCode === 0 ? result.stdout : result.stderr || result.stdout).trimEnd();
      return { taskId, worker, batchId, active, logTail, output, exitCode: result.exitCode };
    } catch (error) {
      return { taskId, worker, batchId, active, logTail, output: messageOf(error), exitCode: 1 };
    }
  }

  async getTaskGraph(taskId: string, opts?: HflowGraphOptions): Promise<HflowGraphResponse> {
    try {
      const task = this.deps.taskPlanning.getTask(taskId);
      const pipeline = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const execution = this.live.get(taskId) ?? pipeline.execution;
      const repoPath = str(pipeline.directDispatch?.repoPath) ?? str(pipeline.herdrFlow?.cwd)
        ?? str(this.deps.resolveRepoPath?.(task.project));
      const runId = str(execution?.runId)
        ?? str(pipeline.directDispatch?.activeRunId)
        ?? str(pipeline.directDispatch?.delivery?.activeRunId)
        ?? str(pipeline.directDispatch?.delivery?.pendingRunId)
        ?? str(this.deps.ledger?.resolveRunForTask({
          taskId,
          herdrTerminal: pipeline.directDispatch?.herdrTerminal,
          repoPath,
          dispatchedAt: pipeline.directDispatch?.dispatchedAt,
        }));
      if (runId) return this.readHflowGraph({ ...opts, runId });
      return this.readHflowGraph({
        ...opts,
        batchId: nonempty(execution?.batchId),
        repoPath: repoPath ?? undefined,
      });
    } catch {
      return graphUnavailable("无法读取该任务的执行记录。");
    }
  }

  async readHflowGraph(query: HflowGraphQuery): Promise<HflowGraphResponse> {
    const runId = nonempty(query.runId);
    const repoPath = nonempty(query.repoPath);
    const batchId = repoPath ? nonempty(query.batchId) : undefined;
    const ifRevision = nonempty(query.ifRevision);
    const args = ["graph"];
    if (runId) {
      args.push("--run", runId);
    } else if (repoPath) {
      args.push("--repo", repoPath);
      if (batchId) args.push("--batch", batchId);
    } else {
      return graphUnavailable("暂无关联的 hflow Run 或仓库。");
    }
    args.push("--format", "json");
    if (query.live) args.push("--live");
    if (runId && ifRevision) args.push("--if-revision", ifRevision);

    const kind = runId ? "run" : batchId ? "batch" : "repo";
    const id = runId ?? batchId;
    try {
      const result = await this.runHflow(args, GRAPH_TIMEOUT_MS);
      if (result.exitCode === 0) {
        const snapshot = parseGraphSnapshot(JSON.parse(result.stdout), runId ? ifRevision : undefined);
        if (snapshot && graphSnapshotAccepted(snapshot, { kind, id, repoScoped: !runId && Boolean(repoPath) })) {
          return graphResponse("cli", snapshot, ifRevision);
        }
      }
    } catch {
      // Older installations and unavailable ledgers can still have a published snapshot.
    }

    const home = nonempty(process.env.HFLOW_HOME) ?? join(homedir(), ".herdr", "hflow");
    const vizDir = this.deps.vizDir ?? join(expandHomePath(home), "viz");
    const snapshot = id ? await readVizSnapshot(vizDir, runId ? "run" : "batch", id)
      : repoPath ? await readLatestRepoVizSnapshot(vizDir, repoPath) : null;
    return snapshot ? graphResponse("viz_cache", snapshot, ifRevision)
      : graphUnavailable("暂无可用的 hflow 拓扑快照。");
  }

  readRunSummary(runId: string): { ok: true; run: HflowV3RunProjection } {
    const id = runId?.trim();
    if (!id) throw new ApiError(400, "run_id_required", "缺少 run id");
    const run = this.deps.ledger?.readRunSummary(id) ?? null;
    if (!run) throw new ApiError(404, "run_not_found", "未找到该 hflow run");
    return { ok: true, run };
  }

  async openRunVideo(runId: string, rangeHeader: string | undefined): Promise<HflowVideoBody> {
    const id = runId?.trim();
    if (!id) throw new ApiError(400, "run_id_required", "缺少 run id");
    const media = this.deps.ledger?.resolveValidatedVideoForRun(id) ?? null;
    if (!media?.filePath) throw new ApiError(404, "video_not_found", "未找到该 run 的录像");
    let fileStat;
    try {
      fileStat = await stat(media.filePath);
    } catch {
      throw new ApiError(404, "video_not_found", "录像文件不存在或不可读");
    }
    if (!fileStat.isFile()) throw new ApiError(404, "video_not_found", "录像文件不存在或不可读");
    const size = fileStat.size;
    const headers: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Content-Type": safeMime(media.mimeType),
    };
    const range = parseByteRange(rangeHeader, size);
    if (range === "invalid") {
      return { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` }, stream: null };
    }
    if (range === "all") {
      const stream = Readable.toWeb(createReadStream(media.filePath)) as ReadableStream<Uint8Array>;
      return { status: 200, headers: { ...headers, "Content-Length": String(size) }, stream };
    }
    const stream = Readable.toWeb(createReadStream(media.filePath, { start: range.start, end: range.end })) as ReadableStream<Uint8Array>;
    return {
      status: 206,
      headers: {
        ...headers,
        "Content-Length": String(range.end - range.start + 1),
        "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      },
      stream,
    };
  }

  async readWorkerTail(rawTerminalId: string): Promise<{ ok: true; terminalId: string; output: string }> {
    let terminalId = rawTerminalId?.trim() ?? "";
    try {
      terminalId = decodeURIComponent(terminalId);
    } catch {
      throw new ApiError(400, "invalid_terminal_id", "Worker 终端 id 格式无效");
    }
    if (!/^[a-zA-Z0-9/_-]+$/.test(terminalId)) {
      throw new ApiError(400, "invalid_terminal_id", "Worker 终端 id 格式无效");
    }
    const bin = this.deps.hcBin?.trim() || process.env.HC_BIN?.trim() || "hc";
    const args = ["read", "--lines", "80", terminalId];
    let result: ExecResult;
    try {
      result = this.deps.execHc
        ? await this.deps.execHc(bin, args, TAIL_TIMEOUT_MS)
        : await execHflowCommand(bin, args, TAIL_TIMEOUT_MS);
    } catch {
      throw new ApiError(502, "worker_tail_failed", `无法读取 Worker 终端 ${terminalId}`);
    }
    if (result.exitCode !== 0) {
      throw new ApiError(502, "worker_tail_failed", `无法读取 Worker 终端 ${terminalId}`);
    }
    return { ok: true, terminalId, output: redactScreenLine(result.stdout.replace(/\r/g, "")) };
  }

  async escalateTask(
    taskId: string,
    nextMode: FormationMode,
  ): Promise<{ taskId: string; specPath: string; execution: HflowExecutionSnapshot }> {
    if (!isFormationMode(nextMode)) {
      throw new ApiError(400, "invalid_formation", "nextMode 必须是合法队形");
    }
    const task = this.deps.taskPlanning.getTask(taskId);
    const prev = this.live.get(taskId) ?? extractTaskPipelineMetadata(task.metadata, task.sourceRef).execution;
    const note = `${nowIso()} 队形升级为 ${nextMode}`;
    const notes = [...(prev?.qa.escalations ?? []), note].slice(-40);
    this.pendingEscalations.set(taskId, notes);
    this.pendingLogSeed.set(taskId, [note]);
    const prevOpts = this.lastOpts.get(taskId) ?? {};
    try {
      return await this.launchExecution(taskId, { ...prevOpts, formation: nextMode });
    } catch (error) {
      if (this.pendingEscalations.get(taskId) === notes) this.pendingEscalations.delete(taskId);
      this.pendingLogSeed.delete(taskId);
      throw error;
    }
  }

  async abortTask(taskId: string): Promise<{ taskId: string; execution: HflowExecutionSnapshot }> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const hadLocalRun = this.runs.has(taskId);
    const directStatus = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch?.status;
    this.stopRun(taskId);
    this.clearTimer(taskId);
    const execution = this.ensureExecution(task);
    execution.subphase = "blocked";
    execution.lastError = "已中止执行";
    execution.updatedAt = nowIso();
    this.terminalFailure.add(taskId);
    this.desiredStatus.set(taskId, "failed");
    this.flush(taskId);
    this.emitFinished(taskId, false, execution);
    const snapshot = cloneJson(execution);
    const directActive = directStatus === "queued" || directStatus === "dispatched"
      || directStatus === "running" || directStatus === "blocked";
    if (!hadLocalRun && directActive && this.deps.stopDirectTask) {
      await this.deps.stopDirectTask(taskId);
    }
    return { taskId, execution: snapshot };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const [taskId, run] of this.runs) {
      this.stopRun(taskId);
      const execution = this.live.get(taskId);
      if (!execution) continue;
      if (execution.closeout?.status === "pr_open" || execution.subphase === "awaiting_pr") {
        execution.subphase = "awaiting_pr";
        this.desiredStatus.set(taskId, "pr_open");
        const prUrl = cleanPr(execution.closeout?.prUrl);
        if (prUrl) this.desiredPrUrl.set(taskId, prUrl);
      } else if ((execution.closeout?.status === "merged" || run.finalized) &&
          this.completionTarget(taskId, run, execution)) {
        this.rejectCapabilityCompletion(taskId, execution, "能力评估门禁未通过：执行桥已关闭，交付评估尚未完成");
      } else if (execution.closeout?.status === "merged") {
        execution.subphase = "closing";
        this.desiredStatus.set(taskId, "done");
      } else {
        execution.subphase = "blocked";
        execution.lastError = execution.lastError?.trim() || "执行桥已关闭";
        this.desiredStatus.set(taskId, "failed");
      }
      execution.updatedAt = nowIso();
      this.flush(taskId);
    }
    this.runs.clear();
    this.fleetInflight = null;
  }

  applyHflowEvent(taskId: string, parsedEvent: unknown): HflowExecutionSnapshot {
    const event = asRecord(parsedEvent);
    if (!event) throw new ApiError(400, "invalid_event", "hflow 事件必须是 JSON 对象");
    const name = eventName(event);
    if (!name) throw new ApiError(400, "invalid_event", "hflow 事件缺少 event");
    const execution = this.live.get(taskId);
    if (!execution) throw new ApiError(409, "execution_not_started", "任务还没有执行快照");
    const foreign = str(event.taskId ?? event.task_id);
    if (foreign && foreign !== taskId) return cloneJson(execution);

    const bag = eventBag(event);
    const now = nowIso();
    this.absorbEnvelope(execution, bag);

    switch (name) {
      case "formation_resolved":
        this.applyFormation(execution, bag);
        break;
      case "worker_spawned":
        this.upsertWorker(execution, bag, true);
        break;
      case "worker_completed":
        this.upsertWorker(execution, bag, false);
        break;
      case "qa_round_start":
      case "verify_result":
      case "audit_result":
        this.applyQa(name, execution, bag, now);
        execution.subphase = "qa_auditing";
        break;
      case "qa_fix_dispatched":
      case "qa_escalation":
        this.applyQa(name, execution, bag, now);
        execution.subphase = "fixing";
        this.pushEscalation(execution, escalationNote(bag) ?? `${name} @ ${now}`);
        break;
      case "qa_passed":
        this.applyQa("audit_result", execution, { ...bag, verdict: bag.verdict ?? "pass" }, now);
        this.terminalFailure.delete(taskId);
        break;
      case "qa_exhausted":
        this.applyQa("audit_result", execution, bag, now);
        execution.subphase = "blocked";
        execution.qa.lastVerdict = execution.qa.lastVerdict ?? "error";
        execution.qa.lastSummary = execution.qa.lastSummary ?? "QA 轮次已用尽";
        execution.lastError = str(bag.reason ?? bag.message ?? bag.summary) ?? execution.qa.lastSummary ?? "QA 轮次已用尽";
        this.terminalFailure.add(taskId);
        break;
      case "closeout_started":
        execution.subphase = "closing";
        if (!execution.closeout) execution.closeout = initialCloseout("auto_merge", now);
        break;
      case "closeout_completed":
        this.assignCloseout(execution, bag, true);
        break;
      case "execution_finished":
        this.applyFinished(taskId, execution, bag, now);
        break;
      case "ui_verify_result":
      case "ui_verify.finished":
        this.applyUiVerify(taskId, execution, bag, now);
        break;
      case "delivery.started":
      case "delivery.judged":
      case "delivery.escalated":
      case "delivery.shipped":
      case "delivery.failed":
        this.applyDeliveryEvent(taskId, name, execution, bag, now);
        break;
      case "verdict.submitted":
        this.applyVerdictSubmitted(execution, bag, now);
        break;
      default:
        this.pushLog(execution, `${name} ${compactEvent(bag)}`);
        break;
    }

    execution.updatedAt = now;
    this.schedulePersist(taskId, IMMEDIATE_EVENTS.has(name));
    return cloneJson(execution);
  }

  private applyFormation(execution: HflowExecutionSnapshot, bag: Record<string, unknown>): void {
    const mode = str(bag.resolvedMode ?? bag.resolved_mode ?? bag.mode ?? bag.formation);
    if (mode && isFormationMode(mode) && mode !== "auto") execution.resolvedMode = mode;
    const nodes = bag.activeNodes ?? bag.active_nodes ?? bag.nodes ?? bag.hosts;
    if (!Array.isArray(nodes)) return;
    execution.activeNodes = uniqueStrings(
      nodes.flatMap((node) => {
        const name = nodeName(node);
        return name ? [name] : [];
      }),
      32,
    );
  }

  private applyQa(name: string, execution: HflowExecutionSnapshot, bag: Record<string, unknown>, now: string): void {
    const round = intOrNull(bag.round ?? bag.round_idx ?? bag.qa_round);
    if (round !== null) execution.qa.round = Math.max(0, round);
    else if (name === "qa_round_start") execution.qa.round += 1;
    const maxRounds = intOrNull(bag.maxRounds ?? bag.max_rounds);
    if (maxRounds !== null) execution.qa.maxRounds = clampRounds(maxRounds);
    if (name === "verify_result") {
      const passed = boolOrNull(bag.verifyPassed ?? bag.verify_passed ?? bag.passed ?? bag.ok);
      if (passed !== null) execution.qa.verifyPassed = passed;
      const tail = str(bag.verifyOutputTail ?? bag.verify_output_tail ?? bag.output_tail ?? bag.output);
      if (tail) execution.qa.verifyOutputTail = tail.slice(0, 4000);
    }
    if (name === "audit_result") {
      const verdict = verdictOf(bag);
      if (verdict) execution.qa.lastVerdict = verdict;
      const agent = str(bag.auditAgent ?? bag.audit_agent ?? bag.auditor ?? bag.auditor_runner ?? bag.runner);
      if (agent) execution.qa.auditAgent = agent;
      const defects = stringList(bag.defects ?? bag.issues, 30);
      if (defects) execution.qa.defects = defects;
    }
    const summary = str(bag.summary ?? bag.lastSummary ?? bag.last_summary ?? bag.message);
    if (summary) execution.qa.lastSummary = summary.slice(0, 2000);
    execution.qa.updatedAt = now;
  }

  private applyUiVerify(
    taskId: string,
    execution: HflowExecutionSnapshot,
    bag: Record<string, unknown>,
    now: string,
  ): void {
    const blockedFlag = boolOrNull(bag.blocked);
    const state = uiVerifyState(bag, blockedFlag === true);
    const blocked = blockedFlag === true || state === "blocked";
    const videoPath = str(bag.videoPath ?? bag.video_path);
    const summary: UiVerifyGateSummary = {
      state,
      blocked,
      verdictId: str(bag.verdictId ?? bag.verdict_id),
      subjectSha: str(bag.subjectSha ?? bag.subject_sha),
      p0Count: Math.max(0, intOrNull(bag.p0Count ?? bag.p0_count) ?? 0),
      p1Count: Math.max(0, intOrNull(bag.p1Count ?? bag.p1_count) ?? 0),
      videoPath,
      videoAvailable: boolOrNull(bag.videoAvailable ?? bag.video_available) ?? Boolean(videoPath),
      durationMs: intOrNull(bag.durationMs ?? bag.duration_ms),
      manifestId: str(bag.manifestId ?? bag.manifest_id),
      waivedBy: str(bag.waivedBy ?? bag.waived_by),
      waiveReason: str(bag.waiveReason ?? bag.waive_reason),
      reason: str(bag.reason ?? bag.summary ?? bag.message),
      findings: uiFindings(bag.findings),
    };
    v3Execution(execution).uiVerify = summary;
    execution.qa.updatedAt = now;
    if (summary.reason) execution.qa.lastSummary = summary.reason.slice(0, 2000);
    if (blocked || state === "inconclusive") {
      execution.qa.verifyPassed = false;
      execution.subphase = "blocked";
      execution.lastError = summary.reason ?? (state === "inconclusive" ? "UI 验收结论不足" : "UI 视觉验收未通过");
      this.terminalFailure.add(taskId);
      if (state === "inconclusive") rememberVerdict(execution, "inconclusive");
    } else if (state === "pass") {
      execution.qa.verifyPassed = true;
      rememberVerdict(execution, "pass");
    }
    this.pushLog(execution, `ui_verify ${state}${summary.reason ? ` ${summary.reason}` : ""}`);
  }

  private applyDeliveryEvent(
    taskId: string,
    name: string,
    execution: HflowExecutionSnapshot,
    bag: Record<string, unknown>,
    now: string,
  ): void {
    const decision = str(bag.decision)?.toLowerCase() ?? null;
    const status = deliveryStatusOf(name, str(bag.status), decision);
    const prUrl = cleanPr(bag.prUrl ?? bag.pr_url);
    const commitSha = str(bag.commitSha ?? bag.commit_sha);
    const summaryText = str(bag.summary ?? bag.reason ?? bag.message ?? bag.rationale);
    const escalation = name === "delivery.escalated" || status === "needs_human" || status === "aborted"
      ? deliveryEscalation(bag, summaryText)
      : deliveryEscalation(bag, null);
    const delivery: HflowDeliverySummary = {
      deliveryId: str(bag.deliveryId ?? bag.delivery_id) ?? `delivery:${str(bag.runId ?? bag.run_id) ?? taskId}`,
      runId: str(bag.runId ?? bag.run_id) ?? execution.runId ?? "",
      repoPath: str(bag.repoPath ?? bag.repo_path) ?? "",
      subjectSha: str(bag.subjectSha ?? bag.subject_sha) ?? "",
      autonomy: deliveryAutonomyOf(bag.autonomy),
      target: deliveryTargetOf(bag.target),
      targetBranch: str(bag.targetBranch ?? bag.target_branch),
      status,
      decision,
      confidence: numOrNull(bag.confidence),
      judgeRunner: str(bag.judgeRunner ?? bag.judge_runner),
      rulePack: str(bag.rulePack ?? bag.rule_pack),
      prUrl,
      commitSha,
      summary: summaryText ? summaryText.slice(0, 4000) : null,
      inboxNotified: boolOrNull(bag.inboxNotified ?? bag.inbox_notified) ?? false,
      inboxMessageId: str(bag.inboxMessageId ?? bag.inbox_message_id),
      escalation,
      updatedAt: str(bag.updatedAt ?? bag.updated_at) ?? now,
    };
    v3Execution(execution).delivery = delivery;
    if (decision === "inconclusive") rememberVerdict(execution, "inconclusive");
    else if (decision === "ship" || decision === "pass") rememberVerdict(execution, "pass");
    else if (decision === "fix" || decision === "abort" || decision === "fail" || decision === "reject") {
      rememberVerdict(execution, "fail");
    }
    if (summaryText) execution.qa.lastSummary = summaryText.slice(0, 2000);
    execution.qa.updatedAt = now;

    if (name === "delivery.failed" || status === "failed" || status === "aborted") {
      execution.subphase = "blocked";
      execution.lastError = delivery.summary ?? "交付失败";
      if (!execution.closeout) execution.closeout = initialCloseout("auto_merge", now);
      execution.closeout.status = "failed";
      if (delivery.summary) execution.closeout.summary = delivery.summary;
      this.terminalFailure.add(taskId);
    } else if (name === "delivery.escalated" || status === "needs_human") {
      execution.subphase = "blocked";
      execution.lastError = delivery.summary ?? escalation?.prompt ?? "交付需要人工确认";
      this.pushEscalation(execution, execution.lastError);
      this.terminalFailure.add(taskId);
    } else if (name === "delivery.shipped" || status === "delivered") {
      this.terminalFailure.delete(taskId);
      if (!execution.closeout) execution.closeout = initialCloseout(prUrl ? "open_pr" : "auto_merge", now);
      if (commitSha) execution.closeout.commitSha = commitSha;
      if (delivery.targetBranch) execution.closeout.targetBranch = delivery.targetBranch;
      if (delivery.summary) execution.closeout.summary = delivery.summary;
      if (prUrl) {
        execution.closeout.prUrl = prUrl;
        execution.closeout.status = "pr_open";
        execution.subphase = "awaiting_pr";
      } else {
        execution.closeout.status = delivery.target === "local_merge" ? "merged" : "committed";
        execution.subphase = "closing";
        execution.lastError = null;
      }
    } else if (name === "delivery.judged" && (decision === "fix" || decision === "ask_human" || decision === "abort")) {
      execution.subphase = decision === "fix" ? "fixing" : "blocked";
      if (decision !== "fix") this.terminalFailure.add(taskId);
      if (delivery.summary) this.pushEscalation(execution, delivery.summary);
    } else if (name === "delivery.started" || name === "delivery.judged") {
      if (execution.subphase === "executing" || execution.subphase === "qa_auditing") execution.subphase = "closing";
    }
    this.pushLog(execution, `${name} ${delivery.summary ?? delivery.status}`);
  }

  private applyVerdictSubmitted(
    execution: HflowExecutionSnapshot,
    bag: Record<string, unknown>,
    now: string,
  ): void {
    const decision = explicitVerdictDecision(bag);
    if (decision) rememberVerdict(execution, decision);
    const summary = str(bag.summary ?? bag.rationale ?? bag.message);
    if (summary) execution.qa.lastSummary = summary.slice(0, 2000);
    const agent = str(bag.auditorRunner ?? bag.auditor_runner ?? bag.auditor ?? bag.runner);
    if (agent) execution.qa.auditAgent = agent;
    const defects = stringList(bag.defects, 30);
    if (defects && defects.length > 0) execution.qa.defects = defects;
    const verifyPassed = boolOrNull(bag.verifyPassed ?? bag.verify_passed);
    if (verifyPassed !== null) execution.qa.verifyPassed = verifyPassed;
    else if (decision === "fail" || decision === "inconclusive") execution.qa.verifyPassed = false;
    else if (decision === "pass") execution.qa.verifyPassed = execution.qa.verifyPassed ?? true;
    execution.qa.updatedAt = now;
    if (decision === "fail") execution.subphase = execution.subphase === "blocked" ? "blocked" : "qa_auditing";
    v3Execution(execution).verdictDetail = {
      decision: decision ?? "inconclusive",
      verdictId: str(bag.verdictId ?? bag.verdict_id),
      summary: summary ? summary.slice(0, 2000) : null,
      defects: defects ?? [],
      auditorRunner: agent,
      subjectSha: str(bag.subjectSha ?? bag.subject_sha),
      kind: str(bag.kind),
    };
    this.pushLog(execution, `verdict.submitted ${decision ?? "unknown"}${summary ? ` ${summary}` : ""}`);
  }

  private applyFinished(
    taskId: string,
    execution: HflowExecutionSnapshot,
    bag: Record<string, unknown>,
    now: string,
  ): void {
    const explicitFailure =
      bag.ok === false || bag.success === false || bag.passed === false || str(bag.status) === "failed";
    this.assignCloseout(execution, bag, !explicitFailure);
    const status = execution.closeout?.status ?? null;
    if (!explicitFailure && status === "pr_open") {
      execution.subphase = "awaiting_pr";
      this.terminalFailure.delete(taskId);
    } else if (explicitFailure || status === "failed") {
      if (execution.closeout && status !== "pr_open") execution.closeout.status = "failed";
      execution.subphase = "blocked";
      execution.lastError = str(bag.error ?? bag.message ?? bag.reason) ?? execution.lastError ?? "执行失败";
      this.terminalFailure.add(taskId);
    } else {
      execution.subphase = "closing";
      this.terminalFailure.delete(taskId);
    }
    execution.updatedAt = now;
  }

  private assignCloseout(execution: HflowExecutionSnapshot, source: Record<string, unknown>, completed: boolean): void {
    const nestedCloseout = asRecord(source.closeout) ?? asRecord(source.closeout_result);
    const nested = nestedCloseout ? { ...source, ...nestedCloseout } : source;
    const now = nowIso();
    const current = execution.closeout ?? initialCloseout("auto_merge", now);
    const commitSha = str(nested.commitSha ?? nested.commit_sha ?? nested.sha);
    const prUrl = cleanPr(nested.prUrl ?? nested.pr_url ?? nested.pullRequestUrl ?? nested.pull_request_url);
    const explicit = closeoutStatusOf(nested.status ?? nested.closeoutStatus ?? nested.closeout_status);
    let status = explicit;
    if (!status && completed && (prUrl || current.prUrl)) status = "pr_open";
    else if (!status && completed && (commitSha || current.commitSha)) status = "committed";
    const summary = str(nested.summary ?? nested.message);
    const policy = closeoutModeOf(nested.policy ?? nested.mode) ?? current.policy;
    execution.closeout = {
      policy,
      status: status ?? current.status,
      commitSha: commitSha ?? current.commitSha,
      targetBranch: str(nested.targetBranch ?? nested.target_branch) ?? current.targetBranch,
      workBranch: str(nested.workBranch ?? nested.work_branch) ?? current.workBranch,
      prUrl: prUrl ?? current.prUrl,
      cleanedWorktrees: boolField(nested, ["cleanedWorktrees", "cleaned_worktrees"]) ?? current.cleanedWorktrees,
      cleanedBranches: boolField(nested, ["cleanedBranches", "cleaned_branches"]) ?? current.cleanedBranches,
      cleanedTempDirs: boolField(nested, ["cleanedTempDirs", "cleaned_temp_dirs"]) ?? current.cleanedTempDirs,
      cleanedTerminals: boolField(nested, ["cleanedTerminals", "cleaned_terminals"]) ?? current.cleanedTerminals,
      summary: summary ? summary.slice(0, 4000) : current.summary,
      completedAt: completed ? str(nested.completedAt ?? nested.completed_at) ?? current.completedAt ?? now : current.completedAt,
    };
  }

  private upsertWorker(execution: HflowExecutionSnapshot, event: Record<string, unknown>, spawned: boolean): void {
    const bag = asRecord(event.worker) ?? event;
    const name = str(bag.name ?? bag.workerName ?? bag.worker_name ?? bag.job) ?? (typeof event.worker === "string" ? str(event.worker) : null);
    if (!name) return;
    const existing = execution.workers.find((worker) => worker.name === name);
    const next: HflowWorkerSnapshot = {
      name,
      role: workerRole(bag.role ?? existing?.role),
      runner: str(bag.runner) ?? existing?.runner ?? "",
      host: str(bag.host ?? bag.node ?? bag.hostAlias ?? bag.host_alias) ?? existing?.host ?? "",
      status: str(bag.status) ?? (spawned ? "running" : "completed"),
      updatedAt: nowIso(),
    };
    const branch = str(bag.branch ?? bag.workBranch ?? bag.work_branch);
    if (branch) next.branch = branch;
    else if (existing?.branch) next.branch = existing.branch;
    const changed = intOrNull(bag.changedFiles ?? bag.changed_files);
    if (changed !== null) next.changedFiles = changed;
    else if (existing?.changedFiles !== undefined) next.changedFiles = existing.changedFiles;
    const terminal = str(bag.terminal ?? bag.tid ?? bag.terminalId ?? bag.terminal_id);
    if (terminal) next.terminal = terminal;
    else if (existing?.terminal) next.terminal = existing.terminal;
    execution.workers = existing
      ? execution.workers.map((worker) => (worker.name === name ? next : worker))
      : [...execution.workers, next];
    if (next.host) execution.activeNodes = uniqueStrings([...execution.activeNodes, next.host], 32);
  }

  private completionTarget(taskId: string, run: ActiveRun, execution: HflowExecutionSnapshot): PpengTargetContext | null {
    if (run.ppengTarget) return run.ppengTarget;
    let task: PlanningTask;
    try {
      task = this.deps.taskPlanning.getTask(taskId);
    } catch {
      return null;
    }
    const target = ppengTaskTarget(task, run.repoPath, execution.closeout?.prUrl);
    return isPpengAgentCoreTarget(target) ? target : null;
  }

  private rejectCapabilityCompletion(taskId: string, execution: HflowExecutionSnapshot, reason: string): void {
    execution.subphase = "blocked";
    execution.lastError = reason;
    execution.qa.verifyPassed = false;
    execution.qa.lastVerdict = "reject";
    execution.qa.lastSummary = reason;
    execution.updatedAt = execution.qa.updatedAt = nowIso();
    this.terminalFailure.add(taskId);
    this.desiredStatus.set(taskId, "failed");
  }

  private async settle(taskId: string, run: ActiveRun, exitCode: number | null, stderr: string): Promise<void> {
    const execution = this.live.get(taskId);
    if (!execution) {
      this.runs.delete(taskId);
      return;
    }
    this.clearTimer(taskId);
    const closeoutStatus = execution.closeout?.status ?? null;
    const blocked = this.terminalFailure.has(taskId) || execution.subphase === "blocked" || closeoutStatus === "failed";
    const prOpen = !blocked && (closeoutStatus === "pr_open" || execution.subphase === "awaiting_pr");
    const succeeded = !blocked && exitCode === 0 && !prOpen;
    const prUrl = cleanPr(execution.closeout?.prUrl);
    execution.updatedAt = nowIso();

    if (succeeded) {
      const target = this.completionTarget(taskId, run, execution);
      if (target) {
        if (run.ppengTarget && (closeoutStatus !== "merged" || !execution.closeout?.commitSha)) {
          if (execution.qa.verifyPassed === false || isPpengDegradedVerdict(execution.qa.lastVerdict)) {
            this.rejectCapabilityCompletion(taskId, execution, "能力评估门禁未通过：执行回执明确失败");
            this.finishRun(taskId, false, execution);
            return;
          }
          execution.subphase = "closing";
          execution.lastError = null;
          if (execution.closeout) execution.closeout.status = "pending";
          this.desiredStatus.delete(taskId);
          this.finishRun(taskId, true, execution, true);
          return;
        }
        const reason = await checkPpengCapabilityGate({
          ...target,
          baseSha: run.baseSha,
          targetSha: execution.closeout?.commitSha ?? null,
          explicitCallbackVerdict:
            execution.qa.verifyPassed === false || execution.qa.lastVerdict === "reject"
              ? "capability_eval_degraded"
              : execution.qa.lastVerdict,
        }, this.deps.evaluatePpengGate);
        if (this.disposed || this.runs.get(taskId) !== run) return;
        if (reason) {
          this.rejectCapabilityCompletion(taskId, execution, reason);
          this.finishRun(taskId, false, execution);
          return;
        }
      }
      execution.subphase = "closing";
      execution.lastError = null;
      execution.updatedAt = nowIso();
      this.desiredStatus.set(taskId, "done");
      if (prUrl) this.desiredPrUrl.set(taskId, prUrl);
      this.finishRun(taskId, true, execution);
      return;
    }
    if (prOpen && exitCode === 0) {
      execution.subphase = "awaiting_pr";
      execution.lastError = null;
      this.desiredStatus.set(taskId, "pr_open");
      if (prUrl) this.desiredPrUrl.set(taskId, prUrl);
      this.finishRun(taskId, true, execution);
      return;
    }
    execution.subphase = "blocked";
    const stderrText = stderr.trim().slice(0, 2000);
    execution.lastError = execution.lastError?.trim() || stderrText || `hflow 退出码 ${String(exitCode)}`;
    if (stderrText) this.pushLog(execution, stderrText);
    this.desiredStatus.set(taskId, "failed");
    this.finishRun(taskId, false, execution);
  }

  private finishRun(taskId: string, ok: boolean, execution: HflowExecutionSnapshot, awaitingCloseout?: boolean): void {
    this.runs.delete(taskId);
    this.flush(taskId);
    this.emitFinished(taskId, ok, execution, awaitingCloseout);
  }

  private failStart(taskId: string, execution: HflowExecutionSnapshot, error: unknown): void {
    execution.subphase = "blocked";
    execution.lastError = messageOf(error);
    execution.updatedAt = nowIso();
    this.terminalFailure.add(taskId);
    this.desiredStatus.set(taskId, "failed");
    this.flush(taskId);
  }

  private ensureExecution(task: PlanningTask): HflowExecutionSnapshot {
    const live = this.live.get(task.id);
    if (live) return live;
    const existing = extractTaskPipelineMetadata(task.metadata, task.sourceRef).execution;
    if (existing) {
      const copy = cloneJson(existing);
      this.live.set(task.id, copy);
      return copy;
    }
    const now = nowIso();
    const created: HflowExecutionSnapshot = {
      batchId: null,
      mode: "auto",
      resolvedMode: null,
      subphase: "blocked",
      activeNodes: [],
      workers: [],
      qa: emptyQa(now),
      closeout: null,
      logTail: [],
      lastError: null,
      startedAt: null,
      updatedAt: now,
    };
    this.live.set(task.id, created);
    return created;
  }

  private ingestLine(taskId: string, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const event = asRecord(parsed);
        if (event && eventName(event)) {
          this.applyHflowEvent(taskId, event);
          return;
        }
      } catch {
        // Keep unreadable text in the rolling log.
      }
    }
    this.appendLog(taskId, trimmed);
  }

  private appendLog(taskId: string, line: string): void {
    const execution = this.live.get(taskId);
    if (!execution) return;
    this.pushLog(execution, line);
    this.schedulePersist(taskId, false);
  }

  private pushLog(execution: HflowExecutionSnapshot, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    execution.logTail = [...(execution.logTail ?? []), trimmed.slice(0, 2000)].slice(-LOG_TAIL_LIMIT);
  }

  private pushEscalation(execution: HflowExecutionSnapshot, note: string): void {
    const text = note.trim().slice(0, 500);
    if (!text) return;
    const prev = execution.qa.escalations.at(-1);
    if (prev === text) return;
    execution.qa.escalations = [...execution.qa.escalations, text].slice(-40);
  }

  private absorbEnvelope(execution: HflowExecutionSnapshot, event: Record<string, unknown>): void {
    const batch = str(event.batchId ?? event.batch_id ?? event.batch);
    if (batch) execution.batchId = batch;
    const run = str(event.run_id) ?? str(event.runId);
    if (run) execution.runId = run;
    const remote = str(event.gitHubRemote ?? event.git_hub_remote ?? event.hub_remote);
    if (remote) execution.gitHubRemote = remote;
  }

  private schedulePersist(taskId: string, immediate: boolean): void {
    this.clearTimer(taskId);
    if (immediate) {
      this.flush(taskId);
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(taskId);
      this.flush(taskId);
    }, PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this.timers.set(taskId, timer);
  }

  private clearTimer(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(taskId);
  }

  private flush(taskId: string): void {
    const execution = this.live.get(taskId);
    if (!execution) return;
    let fresh: PlanningTask;
    try {
      fresh = this.deps.taskPlanning.getTask(taskId);
    } catch {
      return;
    }
    const patch: { metadata: Record<string, unknown>; status?: PlanningTaskStatus; prUrl?: string } = {
      metadata: { ...fresh.metadata, execution: cloneJson(execution) },
    };
    const status = this.desiredStatus.get(taskId);
    if (status) patch.status = status;
    const prUrl = this.desiredPrUrl.get(taskId);
    if (prUrl) patch.prUrl = prUrl;
    try {
      this.deps.taskPlanning.updateTask(taskId, patch);
    } catch {
      // The in-memory snapshot remains the source for a later flush.
    }
  }

  private emitFinished(taskId: string, ok: boolean, execution: HflowExecutionSnapshot, awaitingCloseout?: boolean): void {
    const hook = this.deps.onExecutionFinished;
    if (!hook) return;
    const snapshot = cloneJson(execution);
    void Promise.resolve()
      .then(() => hook({ taskId, ok, execution: snapshot, awaitingCloseout }))
      .catch(() => {
        // The task row is already persisted; hook errors stay isolated.
      });
  }

  private stopRun(taskId: string): void {
    const run = this.runs.get(taskId);
    if (!run) return;
    this.runs.delete(taskId);
    if (run.finalized) return;
    try {
      run.handle.kill();
    } catch {
      // Already exited.
    }
  }

  private async loadFleetNodes(): Promise<FleetNodeSummary[]> {
    try {
      const result = await this.runHflow(["nodes", "--json"], NODE_PROBE_TIMEOUT_MS);
      if (result.exitCode === 0 && result.stdout.trim()) {
        const list = extractNodeList(parseJsonValue(result.stdout));
        if (list) {
          const nodes = list
            .map((item) => coerceFleetNode(item))
            .filter((item): item is FleetNodeSummary => item !== null);
          if (list.length === 0 || nodes.length > 0) return sortNodes(nodes);
        }
      }
    } catch {
      // `hflow nodes` is optional until the v2 CLI is installed.
    }
    return this.fallbackFleetNodes();
  }

  private fallbackFleetNodes(): FleetNodeSummary[] {
    try {
      return sortNodes(fallbackFleetNodes(join(homedir(), ".ssh", "config"), join(homedir(), ".agent-hub", "hub.db")));
    } catch {
      return [localFleetNode()];
    }
  }

  private async runHflow(args: string[], timeoutMs: number, cwd?: string): Promise<ExecResult> {
    const bin = this.hflowBinary();
    if (this.deps.execHflow) return this.deps.execHflow(bin, args, timeoutMs);
    return execHflowCommand(bin, args, timeoutMs, cwd);
  }

  private writeSpec(taskId: string, spec: HflowExecutionSpec): string {
    const dir = this.specDirectory();
    mkdirSync(dir, { recursive: true });
    const safeId = taskId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "task";
    const file = join(dir, `${safeId}-${Date.now()}-${++this.specSeq}.json`);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
    return file;
  }

  private specDirectory(): string {
    const configured = this.deps.specDir?.trim() || "data/hflow-specs";
    return isAbsolute(configured) ? configured : resolve(process.cwd(), configured);
  }

  private hflowBinary(): string {
    return this.deps.hflowBin?.trim() || process.env.HFLOW_BIN?.trim() || join(homedir(), ".local", "bin", "hflow");
  }

  private repoPolicy(project: string): { protectedRepo: boolean; autoPush: boolean; defaultHost: string } {
    const policy = this.deps.getRepoPolicy?.(project);
    return {
      protectedRepo: Boolean(policy?.protectedRepo),
      autoPush: Boolean(policy?.autoPush),
      defaultHost: policy?.defaultHost?.trim() || "auto",
    };
  }

  private assertLaunchOptions(opts?: HflowLaunchOptions): void {
    if (opts?.formation !== undefined && !isFormationMode(opts.formation)) {
      throw new ApiError(400, "invalid_formation", "formation 不合法");
    }
    if (opts?.riskTier !== undefined && !(TASK_RISK_TIERS as readonly string[]).includes(opts.riskTier)) {
      throw new ApiError(400, "invalid_risk_tier", "riskTier 不合法");
    }
    if (opts?.strategy !== undefined && !LOAD_BALANCE_STRATEGIES.includes(opts.strategy)) {
      throw new ApiError(400, "invalid_strategy", "strategy 不合法");
    }
    if (opts?.referenceRepos !== undefined && !Array.isArray(opts.referenceRepos)) {
      throw new ApiError(400, "invalid_reference_repos", "referenceRepos 必须是数组");
    }
  }

  private assertActive(): void {
    if (this.disposed) throw new ApiError(503, "bridge_disposed", "执行桥已关闭");
  }

  private async assertHflowV3Binary(): Promise<void> {
    let stdout = "";
    let stderr = "";
    try {
      const result = await this.runHflow(["--version"], 8_000);
      stdout = result.stdout ?? "";
      stderr = result.stderr ?? "";
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return;
    }
    const head = `${stdout}\n${stderr}`.trim();
    if (head.startsWith("hflow 1.") || head.startsWith("hflow 2.")) {
      throw new ApiError(409, "hflow_version_mismatch", "检测到旧版 hflow 二进制，已拒绝覆盖远端 v3 节点");
    }
  }

  private gitHubHost(): string {
    const fromEnv = process.env.OPC_HFLOW_GIT_HUB_HOST?.trim();
    if (fromEnv) return fromEnv;
    const fromLedger = this.deps.ledger?.readGitHubHost()?.trim();
    if (fromLedger) return fromLedger;
    return "ubuntu1";
  }
}

export function registerHflowBridgeRoutes(
  app: Hono,
  service: HflowBridgeService,
  requireUser: (c: Context) => unknown,
): void {
  app.get("/api/opc/fleet/nodes", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    const refresh = c.req.query("refresh");
    const nodes = await service.probeFleetNodes(refresh === "1" || refresh === "true");
    return c.json({ nodes });
  });

  app.post("/api/opc/fleet/sync-hflow", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    return c.json(await service.syncHflowToNodes());
  });

  app.get("/api/opc/pipeline/tasks/:id/tail", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    const worker = c.req.query("worker")?.trim() || undefined;
    return c.json(await service.tailWorker(taskIdFrom(c), worker));
  });

  app.get("/api/opc/pipeline/tasks/:id/graph", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    return c.json(await service.getTaskGraph(taskIdFrom(c), graphOptions(c)));
  });

  app.get("/api/opc/hflow/graph", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    return c.json(await service.readHflowGraph({
      ...graphOptions(c),
      runId: c.req.query("runId"),
      batchId: c.req.query("batchId"),
      repoPath: c.req.query("repoPath"),
    }));
  });

  app.post("/api/opc/pipeline/tasks/:id/escalate", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    const body = asRecord(await readJson(c)) ?? {};
    const mode = body.nextMode ?? body.formation ?? body.mode;
    if (!isFormationMode(mode)) {
      throw new ApiError(400, "invalid_formation", "nextMode 必须是合法队形");
    }
    return c.json(await service.escalateTask(taskIdFrom(c), mode));
  });

  app.post("/api/opc/pipeline/tasks/:id/abort", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    return c.json(await service.abortTask(taskIdFrom(c)));
  });

  app.get("/api/opc/hflow/runs/:runId/summary", (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    return c.json(service.readRunSummary(c.req.param("runId")));
  });

  app.get("/api/opc/hflow/runs/:runId/video", async (c) => {
    requireUser(c);
    const opened = await service.openRunVideo(c.req.param("runId"), c.req.header("range"));
    if (!opened.stream) return c.body(null, opened.status, opened.headers);
    return c.body(opened.stream, opened.status, opened.headers);
  });

  app.get("/api/opc/hflow/workers/*", async (c) => {
    requireUser(c);
    c.header("Cache-Control", "no-store");
    const prefix = "/api/opc/hflow/workers/";
    const path = c.req.path;
    if (!path.startsWith(prefix) || !path.endsWith("/tail")) {
      throw new ApiError(404, "not_found", "未找到 Worker tail");
    }
    return c.json(await service.readWorkerTail(decodeURIComponent(path.slice(prefix.length, -"/tail".length))));
  });
}

function graphOptions(c: Context): HflowGraphOptions {
  return { ifRevision: c.req.query("ifRevision"), live: c.req.query("live") === "1" };
}

function graphUnavailable(error: string): HflowGraphResponse {
  return { available: false, source: "unavailable", snapshot: null, error };
}

function graphResponse(
  source: "cli" | "viz_cache",
  snapshot: HflowGraphSnapshot,
  ifRevision: string | undefined,
): HflowGraphResponse {
  if (snapshot.revision === ifRevision) {
    snapshot = { ...snapshot, unchanged: true, nodes: [], edges: [] };
  }
  return { available: true, source, snapshot };
}

interface HflowVideoBody {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  stream: ReadableStream<Uint8Array> | null;
}

interface V3LiveExecution extends HflowExecutionSnapshot {
  uiVerify?: UiVerifyGateSummary | null;
  delivery?: HflowDeliverySummary | null;
  verdictDetail?: {
    decision: "pass" | "fail" | "inconclusive";
    verdictId: string | null;
    summary: string | null;
    defects: string[];
    auditorRunner: string | null;
    subjectSha: string | null;
    kind: string | null;
  } | null;
}

const UI_VERIFY_STATES = new Set(["off", "pass", "blocked", "missing", "stale", "waived", "inconclusive"]);
const DELIVERY_STATUSES = new Set<HflowDeliveryStatus>([
  "pending", "judging", "closing_out", "pr_waiting", "shipping", "post_verifying",
  "delivered", "needs_fix", "needs_human", "aborted", "failed",
]);

function v3Execution(execution: HflowExecutionSnapshot): V3LiveExecution {
  return execution as V3LiveExecution;
}

function graphSnapshotAccepted(
  snapshot: HflowGraphSnapshot,
  expected: { kind: string; id?: string; repoScoped: boolean },
): boolean {
  const liveRepoSnapshot = expected.repoScoped && (snapshot.scope.kind === "run" || snapshot.scope.kind === "repo");
  const kindOk = snapshot.scope.kind === expected.kind || liveRepoSnapshot;
  const idOk = !expected.id || snapshot.scope.id === expected.id
    || (liveRepoSnapshot && snapshot.scope.kind !== expected.kind);
  return kindOk && idOk;
}

function rememberVerdict(execution: HflowExecutionSnapshot, decision: "pass" | "fail" | "inconclusive"): void {
  if (decision === "pass") execution.qa.lastVerdict = "pass";
  else if (decision === "fail") execution.qa.lastVerdict = "reject";
  else execution.qa.lastVerdict = "inconclusive" as QaAuditState["lastVerdict"];
}

function explicitVerdictDecision(bag: Record<string, unknown>): "pass" | "fail" | "inconclusive" | null {
  const raw = str(bag.decision ?? bag.verdict ?? bag.lastVerdict ?? bag.last_verdict)?.toLowerCase() ?? "";
  if (raw === "inconclusive") return "inconclusive";
  if (raw === "pass" || raw === "passed" || raw === "ok") return "pass";
  if (raw === "fail" || raw === "failed" || raw === "reject" || raw === "rejected") return "fail";
  if (!raw) {
    const passed = boolOrNull(bag.passed ?? bag.ok);
    if (passed === true) return "pass";
    if (passed === false) return "fail";
  }
  return null;
}

function uiVerifyState(bag: Record<string, unknown>, blocked: boolean): UiVerifyGateSummary["state"] {
  const tokens = [str(bag.state), str(bag.decision), str(bag.status)].map((item) => item?.toLowerCase() ?? "");
  for (const token of tokens) {
    if (token === "passed") return "pass";
    if (token === "fail" || token === "failed" || token === "block") return "blocked";
    if (UI_VERIFY_STATES.has(token)) return token as UiVerifyGateSummary["state"];
  }
  return blocked ? "blocked" : "off";
}

function uiFindings(value: unknown): UiVerifyGateSummary["findings"] {
  if (!Array.isArray(value)) return [];
  const findings: UiVerifyGateSummary["findings"] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    const summary = str(rec.summary ?? rec.title ?? rec.message);
    if (!summary) continue;
    const severityRaw = str(rec.severity)?.toLowerCase();
    const severity = severityRaw === "p0" || severityRaw === "p1" ? severityRaw : "info";
    findings.push({
      severity,
      category: str(rec.category),
      summary: summary.slice(0, 500),
      timestampSec: numOrNull(rec.timestampSec ?? rec.timestamp_sec),
      fixSuggestion: str(rec.fixSuggestion ?? rec.fix_suggestion),
    });
    if (findings.length >= 30) break;
  }
  return findings;
}

function deliveryStatusOf(name: string, explicit: string | null, decision: string | null): HflowDeliveryStatus {
  if (decision === "ask_human") return "needs_human";
  if (decision === "abort") return "aborted";
  if (decision === "fix") return "needs_fix";
  if (explicit && DELIVERY_STATUSES.has(explicit as HflowDeliveryStatus)) return explicit as HflowDeliveryStatus;
  if (name === "delivery.started") return "pending";
  if (name === "delivery.judged") return decision === "ship" ? "closing_out" : "judging";
  if (name === "delivery.escalated") return "needs_human";
  if (name === "delivery.shipped") return "delivered";
  return "failed";
}

function deliveryAutonomyOf(value: unknown): HflowDeliverySummary["autonomy"] {
  const token = str(value);
  if (token === "manual" || token === "judge" || token === "strict") return token;
  return "manual";
}

function deliveryTargetOf(value: unknown): HflowDeliverySummary["target"] {
  const token = str(value);
  if (
    token === "local_commit" || token === "local_merge" || token === "push_branch"
    || token === "open_pr" || token === "pr_auto_merge" || token === "custom_ship"
  ) return token;
  return "local_commit";
}

function deliveryEscalation(
  bag: Record<string, unknown>,
  fallbackPrompt: string | null,
): HflowDeliverySummary["escalation"] {
  const raw = asRecord(bag.escalation) ?? asRecord(bag.human_question) ?? asRecord(bag.humanQuestion);
  const reasons = stringList(
    bag.reasons ?? bag.escalation_reasons ?? bag.escalationReasons ?? raw?.reasons,
    20,
  ) ?? [];
  const prompt = str(raw?.prompt ?? bag.prompt) ?? fallbackPrompt;
  if (!raw && reasons.length === 0 && !prompt) return null;
  const options = (Array.isArray(raw?.options) ? raw.options : []).flatMap((item) => {
    if (typeof item === "string" && item.trim()) return [{ label: item.trim() }];
    const rec = asRecord(item);
    const label = str(rec?.label ?? rec?.action);
    return label ? [{ label, detail: str(rec?.detail) }] : [];
  });
  return {
    prompt: prompt ?? "交付需要人工确认",
    context: str(raw?.context),
    reasons,
    options,
    recommended: str(raw?.recommended ?? raw?.recommended_action),
    stakes: str(raw?.stakes),
    stopped: str(raw?.stopped),
    why: str(raw?.why ?? bag.reason),
  };
}

function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "all" | "invalid" {
  const raw = header?.trim() ?? "";
  if (!raw) return "all";
  const match = /^bytes=(\d+)-(\d+)$/i.exec(raw);
  if (!match) return "invalid";
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "invalid";
  if (start < 0 || end < start || start >= size || end >= size) return "invalid";
  return { start, end };
}

function safeMime(value: string | null | undefined): string {
  const mime = value?.split(";", 1)[0]?.trim() || "application/octet-stream";
  return /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream";
}

function parseGraphSnapshot(input: unknown, ifRevision?: string): HflowGraphSnapshot | null {
  const graph = asRecord(input);
  const scope = asRecord(graph?.scope);
  const cursors = asRecord(graph?.event_cursors);
  if (graph?.schema_version !== 1 || typeof scope?.kind !== "string" || typeof scope.id !== "string"
      || typeof graph.revision !== "string" || !graph.revision || !cursors
      || !Object.values(cursors).every(Number.isSafeInteger)) return null;

  if (graph.unchanged === true && graph.revision !== ifRevision) return null;
  // hflow omits both arrays on a revision hit. The bridge keeps the shared TS shape.
  const nodes = graph.unchanged === true ? graph.nodes ?? [] : graph.nodes;
  const edges = graph.unchanged === true ? graph.edges ?? [] : graph.edges;
  if (!Array.isArray(nodes) || !nodes.every((value: unknown) => {
    const node = asRecord(value);
    return typeof node?.id === "string" && typeof node.kind === "string"
      && (node.owner === null || typeof node.owner === "string")
      && typeof node.label === "string" && typeof node.status === "string" && asRecord(node.data);
  }) || !Array.isArray(edges) || !edges.every((value: unknown) => {
    const edge = asRecord(value);
    return typeof edge?.id === "string" && typeof edge.kind === "string"
      && typeof edge.from === "string" && typeof edge.to === "string"
      && (edge.data == null || asRecord(edge.data));
  })) return null;

  const live = asRecord(graph.live);
  const terminals = asRecord(live?.terminals);
  if (graph.live != null && (typeof live?.status !== "string" || typeof live.observed_at !== "string"
      || !terminals || !Object.values(terminals).every((value) => {
        const terminal = asRecord(value);
        return typeof terminal?.address === "string" && typeof terminal.status === "string"
          && (terminal.pane_id === undefined || typeof terminal.pane_id === "string")
          && (terminal.tab_id === undefined || typeof terminal.tab_id === "string");
      }))) return null;

  return { ...graph, nodes, edges } as unknown as HflowGraphSnapshot;
}

function expandHomePath(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function vizSnapshotPath(kind: "run" | "batch", id: string): string {
  const encoded = encodeURIComponent(id).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind === "run" ? "runs" : "batches"}/${encoded}.json`;
}

async function readVizSnapshot(dir: string, kind: "run" | "batch", id: string): Promise<HflowGraphSnapshot | null> {
  try {
    const snapshot = parseGraphSnapshot(JSON.parse(await readFile(join(dir, vizSnapshotPath(kind, id)), "utf8")));
    return snapshot?.scope.kind === kind && snapshot.scope.id === id ? snapshot : null;
  } catch {
    return null;
  }
}

async function readLatestRepoVizSnapshot(dir: string, repoPath: string): Promise<HflowGraphSnapshot | null> {
  try {
    const absolute = resolve(expandHomePath(repoPath));
    const repo = await realpath(absolute).catch(() => absolute);
    const index = asRecord(JSON.parse(await readFile(join(dir, "index.json"), "utf8")));
    if (index?.schema_version !== 1 || !Array.isArray(index.items)) return null;
    for (const entry of index.items) {
      const row = asRecord(entry);
      if (row?.repo_path !== repo || (row.kind !== "run" && row.kind !== "batch") || typeof row.id !== "string"
          || row.snapshot_path !== vizSnapshotPath(row.kind, row.id)) continue;
      const snapshot = await readVizSnapshot(dir, row.kind, row.id);
      if (snapshot) return snapshot;
    }
  } catch {
    // The cache is optional, including when its index is unreadable.
  }
  return null;
}

function initialExecution(
  spec: HflowExecutionSpec,
  escalations: string[],
  logSeed: string[],
  now: string,
): HflowExecutionSnapshot {
  const resolvedMode: HflowExecutionSnapshot["resolvedMode"] = spec.formation === "auto" ? null : spec.formation;
  return {
    batchId: null,
    mode: spec.formation,
    resolvedMode,
    subphase: "executing",
    activeNodes: [],
    gitHubRemote: null,
    workers: [],
    qa: {
      ...emptyQa(now),
      riskTier: spec.riskTier,
      skipAudit: spec.qaPolicy.skipAudit,
      maxRounds: spec.qaPolicy.maxFixRounds,
      escalations: [...escalations],
    },
    closeout: spec.closeoutPolicy.mode === "manual" ? null : initialCloseout(spec.closeoutPolicy.mode, now),
    logTail: logSeed.slice(-LOG_TAIL_LIMIT),
    lastError: null,
    startedAt: now,
    updatedAt: now,
  };
}

function emptyQa(now: string): QaAuditState {
  return {
    riskTier: "medium",
    skipAudit: false,
    round: 0,
    maxRounds: DEFAULT_MAX_FIX_ROUNDS,
    escalations: [],
    lastVerdict: null,
    lastSummary: null,
    verifyPassed: null,
    auditAgent: null,
    defects: [],
    updatedAt: now,
  };
}

function initialCloseout(mode: CloseoutPolicyMode, now: string): CloseoutState {
  return {
    policy: mode,
    status: "pending",
    commitSha: null,
    targetBranch: null,
    workBranch: null,
    prUrl: null,
    cleanedWorktrees: false,
    cleanedBranches: false,
    cleanedTempDirs: false,
    cleanedTerminals: false,
    summary: null,
    completedAt: null,
  };
}

function fallbackFleetNodes(sshConfigPath: string, hubDbPath: string): FleetNodeSummary[] {
  let aliases = new Map<string, string>();
  try {
    aliases = parseSshHostAliases(readFileSync(sshConfigPath, "utf8"));
  } catch {
    aliases = new Map();
  }
  const machines = readHubMachines(hubDbPath);
  const used = new Set<string>();
  const nodes: FleetNodeSummary[] = [];
  for (const machine of machines) {
    let ip: string | null = null;
    let alias = machine.label || machine.id;
    for (const [hostIp, hostAlias] of aliases) {
      const matched =
        norm(hostAlias) === norm(machine.id) ||
        norm(hostAlias) === norm(machine.label) ||
        hostIp === machine.id;
      if (!matched) continue;
      ip = hostIp;
      alias = hostAlias;
      used.add(hostAlias);
      break;
    }
    const isLocal = isLocalIdentity(machine.id, machine.label, ip);
    nodes.push({
      id: machine.id,
      hostAlias: alias,
      ip,
      os: isLocal && process.platform === "darwin" ? "macOS" : null,
      online: machine.online,
      isLocal,
      executorKind: isLocal ? "herdr" : "ssh_tmux",
      load1: machine.load1,
      ncpu: machine.ncpu,
      memFreeMb: machine.memFreeMb,
      gpus: machine.gpus.map((gpu) => ({ name: gpu.name, utilPct: gpu.utilPct })),
      availableClis: [],
      activeHflowJobs: machine.tmuxSessions.filter((session) => session.startsWith("hf-")).length,
    });
  }
  for (const [ip, alias] of aliases) {
    if (used.has(alias)) continue;
    const isLocal = isLocalIdentity(alias, alias, ip);
    nodes.push({
      id: alias,
      hostAlias: alias,
      ip,
      os: isLocal && process.platform === "darwin" ? "macOS" : null,
      online: isLocal,
      isLocal,
      executorKind: isLocal ? "herdr" : "ssh_tmux",
      load1: null,
      ncpu: null,
      memFreeMb: null,
      gpus: [],
      availableClis: [],
      activeHflowJobs: 0,
    });
  }
  if (!nodes.some((node) => node.isLocal)) nodes.unshift(localFleetNode());
  return nodes;
}

function localFleetNode(): FleetNodeSummary {
  return {
    id: "local",
    hostAlias: hostname(),
    ip: "127.0.0.1",
    os: process.platform === "darwin" ? "macOS" : process.platform,
    online: true,
    isLocal: true,
    executorKind: "herdr",
    load1: null,
    ncpu: null,
    memFreeMb: null,
    gpus: [],
    availableClis: [],
    activeHflowJobs: 0,
  };
}

function sortNodes(nodes: FleetNodeSummary[]): FleetNodeSummary[] {
  return [...nodes].sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostAlias.localeCompare(b.hostAlias);
  });
}

function coerceFleetNode(raw: unknown): FleetNodeSummary | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const hostAlias = str(rec.hostAlias ?? rec.host_alias ?? rec.alias ?? rec.name ?? rec.id);
  const id = str(rec.id ?? hostAlias);
  if (!id || !hostAlias) return null;
  const isLocal = boolOrNull(rec.isLocal ?? rec.is_local) ?? false;
  const kind = str(rec.executorKind ?? rec.executor_kind);
  const gitHub = boolOrNull(rec.gitHubReady ?? rec.git_hub_ready);
  const node: FleetNodeSummary = {
    id,
    hostAlias,
    ip: str(rec.ip ?? rec.tailscaleIp ?? rec.tailscale_ip),
    os: str(rec.os),
    online: boolOrNull(rec.online) ?? true,
    isLocal,
    executorKind: kind === "herdr" ? "herdr" : kind === "ssh_tmux" ? "ssh_tmux" : isLocal ? "herdr" : "ssh_tmux",
    load1: numOrNull(rec.load1 ?? rec.load_1),
    ncpu: intOrNull(rec.ncpu ?? rec.n_cpu),
    memFreeMb: intOrNull(rec.memFreeMb ?? rec.mem_free_mb),
    gpus: Array.isArray(rec.gpus)
      ? rec.gpus.flatMap((gpu) => {
          const record = asRecord(gpu);
          if (!record) return [];
          return [{ name: str(record.name) ?? "GPU", utilPct: numOrNull(record.utilPct ?? record.util_pct ?? record.util) }];
        })
      : [],
    availableClis: stringList(rec.availableClis ?? rec.available_clis, 20) ?? [],
    activeHflowJobs: Math.max(0, intOrNull(rec.activeHflowJobs ?? rec.active_jobs ?? rec.activeJobs) ?? 0),
  };
  if (gitHub !== null) node.gitHubReady = gitHub;
  return node;
}

function extractNodeList(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  const rec = asRecord(payload);
  if (!rec) return null;
  for (const key of ["nodes", "machines", "fleet", "hosts"]) {
    if (Array.isArray(rec[key])) return rec[key];
  }
  return null;
}

function parseJsonValue(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("empty json");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") || line.startsWith("["));
    if (lines.length === 1) return JSON.parse(lines[0] ?? "") as unknown;
    if (lines.length > 1 && lines.every((line) => line.startsWith("{"))) {
      return lines.map((line) => JSON.parse(line) as unknown);
    }
    throw new Error("invalid json");
  }
}

function storedTargetHost(metadata: Record<string, unknown> | null | undefined): string | undefined {
  const top = asRecord(metadata) ?? {};
  const nested = asRecord(top.pipeline);
  const source = nested ?? top;
  return nonempty(typeof source.targetHost === "string" ? source.targetHost : undefined);
}

function eventBag(event: Record<string, unknown>): Record<string, unknown> {
  const nested = asRecord(event.payload) ?? asRecord(event.data) ?? asRecord(event.result);
  return nested ? { ...nested, ...event } : event;
}

function eventName(event: Record<string, unknown>): string | null {
  const raw = str(event.event ?? event.type ?? event.kind);
  return raw ? raw.toLowerCase() : null;
}

function escalationNote(event: Record<string, unknown>): string | null {
  const round = intOrNull(event.round ?? event.round_idx);
  const parts = [
    round !== null ? `round ${round}` : "",
    str(event.action) ?? "",
    str(event.nextMode ?? event.next_mode) ? `mode=${str(event.nextMode ?? event.next_mode)}` : "",
    str(event.nextRunner ?? event.next_runner) ? `runner=${str(event.nextRunner ?? event.next_runner)}` : "",
    str(event.reason ?? event.note ?? event.message ?? event.summary) ?? "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function compactEvent(event: Record<string, unknown>): string {
  const summary = str(event.summary ?? event.message ?? event.reason ?? event.status);
  return summary ?? "";
}

function verdictOf(event: Record<string, unknown>): QaAuditState["lastVerdict"] {
  const raw = str(event.verdict ?? event.lastVerdict ?? event.last_verdict)?.toLowerCase() ?? "";
  if (raw === "pass" || raw === "passed" || raw === "ok") return "pass";
  if (raw === "reject" || raw === "rejected" || raw === "fail" || raw === "failed") return "reject";
  if (raw === "error") return "error";
  const passed = boolOrNull(event.passed ?? event.ok);
  if (passed === true) return "pass";
  if (passed === false) return "reject";
  return null;
}

function closeoutStatusOf(value: unknown): CloseoutState["status"] | null {
  if (typeof value !== "string") return null;
  const token = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (token === "open_pr" || token === "pr_opened" || token === "pull_request") return "pr_open";
  if (token === "merge" || token === "merged") return "merged";
  if (token === "commit" || token === "committed") return "committed";
  if (token === "cleanup" || token === "cleaned" || token === "cleaned_up") return "cleaned";
  if (token === "error" || token === "failure" || token === "failed") return "failed";
  if ((CLOSEOUT_STATUSES as readonly string[]).includes(token)) return token as CloseoutState["status"];
  return null;
}

function closeoutModeOf(value: unknown): CloseoutPolicyMode | null {
  const token = str(value);
  if (token === "open_pr" || token === "auto_merge") return token;
  return null;
}

function workerRole(value: unknown): HflowWorkerSnapshot["role"] {
  if (typeof value === "string" && (WORKER_ROLES as readonly string[]).includes(value)) {
    return value as HflowWorkerSnapshot["role"];
  }
  return "solo";
}

function nodeName(value: unknown): string | null {
  if (typeof value === "string") return str(value);
  const rec = asRecord(value);
  if (!rec) return null;
  return str(rec.hostAlias ?? rec.host_alias ?? rec.id ?? rec.name ?? rec.host);
}

function isFormationMode(value: unknown): value is FormationMode {
  return typeof value === "string" && (FORMATION_MODES as readonly string[]).includes(value);
}

function isLocalIdentity(id: string, label: string, ip: string | null): boolean {
  if (ip === "127.0.0.1" || ip === "::1") return true;
  const names = new Set([norm(hostname()), "local", "mac", "self", "mymac"]);
  return names.has(norm(id)) || names.has(norm(label));
}

function norm(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function clampRounds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_FIX_ROUNDS;
  return Math.min(20, Math.max(1, Math.trunc(value)));
}

function cleanPr(value: unknown): string | null {
  const text = str(value);
  return text ? text.slice(0, 500) : null;
}

function nonempty(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function str(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function numOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function intOrNull(value: unknown): number | null {
  const num = numOrNull(value);
  return num === null ? null : Math.trunc(num);
}

function boolOrNull(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return null;
}

function boolField(source: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    if (!(key in source)) continue;
    const parsed = boolOrNull(source[key]);
    if (parsed !== null) return parsed;
  }
  return undefined;
}

function stringList(value: unknown, limit: number): string[] | null {
  if (typeof value === "string" && value.trim()) return [value.trim().slice(0, 500)];
  if (!Array.isArray(value)) return null;
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().slice(0, 500))
    .slice(0, limit);
}

function uniqueStrings(values: string[], limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneOptions(opts?: HflowLaunchOptions): HflowLaunchOptions {
  if (!opts) return {};
  return {
    ...opts,
    referenceRepos: opts.referenceRepos ? [...opts.referenceRepos] : undefined,
  };
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim().slice(0, 500);
  return "hflow 启动失败";
}

function nowIso(): string {
  return new Date().toISOString();
}

function taskIdFrom(c: Context): string {
  const id = c.req.param("id")?.trim();
  if (!id) throw new ApiError(400, "task_id_required", "缺少任务 id");
  return id;
}

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
  }
}
