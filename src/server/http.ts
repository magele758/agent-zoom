import { readFileSync, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createNodeWebSocket } from "@hono/node-ws";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ChatApi } from "../mcp.ts";
import { createMcpServer } from "../mcp.ts";
import { normalizeGroups } from "../groups.ts";
import { connectInstalled, listLocalAgents, LocalAgentError, machineName, serverUrl, savedCredential } from "./local-agents.ts";
import { ApiError, PRESENCE_MS, type Principal, type Store } from "./logic.ts";
import { waitInbox } from "./wait.ts";
import { CoordinatorService, type CoordinatorModel } from "./coordinator.ts";

import { addWorkflowRoutes, submitAuth, type configureWorkflow } from "./workflow/http.ts";
import { addOpportunityRoutes } from "./autonomy.ts";
import { addSourceDiscoveryRoutes, SourceDiscovery } from "./source-discovery.ts";
import { addHomeRoomRoutes } from "./home-room.ts";
import { addThreeSystemRoutes, type ThreeSystemRoutesOptions } from "./three-system-http.ts";
import { agentDelegationRoutes, type AgentDelegations } from "./delegated-agent.ts";
import { addActivityIndex } from "./company-activity-index.ts";
import { addZoomRoutes } from "./zoom-http.ts";
import { createPgPool, isPgDatabase, resolvePgUrl } from "./pg-db.ts";
import { createKnowledgeCanvasProjector } from "./repo-architecture.ts";
import { addRepoEvolutionRoutes, RepoEvolutionService, type PgPoolLike } from "./repo-evolution.ts";
import { registerUnifiedDispatchRoutes, sumLedgerCostUsd, UnifiedDispatchService } from "./unified-dispatch.ts";
import { DesignStageService, registerDesignStageRoutes } from "./design-stage.ts";
import { ExecutionPipelineService, registerExecutionPipelineRoutes } from "./execution-pipeline.ts";
import { GtmDiscoveryService, registerGtmDiscoveryRoutes } from "./gtm-discovery.ts";
import { HerdrDirectDispatchService, registerHerdrDirectDispatchRoutes } from "./herdr-direct-dispatch.ts";
import { buildMachineLoadSnapshots, probeLocalMachineLoad } from "./machine-load-probe.ts";
import { ensureOrcaResearchBacklogTasks } from "./orca-research-backlog.ts";
import { QueueLoadAutoFeederService, registerQueueLoadFeederRoutes } from "./queue-load-feeder.ts";
import type { FleetNodeSummary } from "../execution-pipeline-types.ts";
import type { QueueLoadFeederStatusView } from "../queue-load-feeder-types.ts";
import { MobileNotifyService, registerMobileNotifyRoutes, stableCompletionDedupeKey } from "./mobile-notify.ts";
import { DEFAULT_MACHINE_CONCURRENCY_LIMIT } from "../execution-pipeline-types.ts";
import type { MobileNotifyEventKind } from "../mobile-notify-types.ts";
import { TaskRepoMatcher, type TaskRepoProfile } from "./task-repo-matcher.ts";
import { HflowBridgeService, registerHflowBridgeRoutes } from "./hflow-bridge.ts";
import { HflowV3LedgerService } from "./hflow-v3-ledger.ts";
import { HerdrController } from "./herdr-control.ts";
import { countActiveHflowWorkers, InterventionHub, registerInterventionHubRoutes } from "./intervention-hub.ts";
import { evaluatePpengCapabilityGate } from "./ppeng-eval-gate.ts";
import { IntakeAgentService, registerIntakeRoutes } from "./intake-agent.ts";
import { IntakeHerdrCliService, registerIntakeHerdrCliRoutes } from "./intake-herdr-cli.ts";
import { StageHomeClient } from "./stage-home-client.ts";
import { extractTaskPipelineMetadata, mapTaskStatusToPipelineStage } from "../execution-pipeline-types.ts";

const COOKIE = process.env.KUNLUN_SESSION_COOKIE || "ac_session";

type Watcher = { userId: string; rooms: Set<string>; send: (data: string) => void };

export interface CreateAppOptions {
  activityIndexEnabled?: boolean;
  coordinatorModel?: () => CoordinatorModel;
  workflow?: ReturnType<typeof configureWorkflow>;
  pgPool?: PgPoolLike;
  pgUrl?: string;
  repoEvolution?: RepoEvolutionService;
  callbackBaseUrl?: string;
  /** 测试注入隔离账本。未传入时生产进程才关联本机 ~/.herdr/hflow/ledger.db。 */
  hflowLedger?: HflowV3LedgerService;
  hflowHome?: string;
  attachHflowLedger?: boolean;
  threeSystem?: Partial<Omit<ThreeSystemRoutesOptions, "user" | "member">>;
}

export function createApp(store: Store, options: CreateAppOptions = {}) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const watchers = new Set<Watcher>();
  const onlineUsers = new Map<string, number>();

  const nudge = (roomId: string) => {
    const payload = JSON.stringify({ type: "nudge", roomId });
    for (const watcher of watchers) {
      if (watcher.rooms.has(roomId)) watcher.send(payload);
    }
  };

  const online = () => new Set(onlineUsers.keys());
  const coordinator = new CoordinatorService(store, { model: options.coordinatorModel, onChanged: nudge });

  const requireUser = (cookie: string | undefined) => {
    const principal = store.userBySession(cookie);
    if (!principal || principal.type !== "user") throw new ApiError(401, "auth", "请重新打开OPC OS以连接本机服务");
    return principal;
  };

  const requireAgent = (header: string | undefined) => {
    const token = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const principal = store.agentByToken(token);
    if (!principal || principal.type !== "agent") throw new ApiError(401, "auth", "agent token 无效");
    store.touchSeen(principal.id);
    return principal;
  };

  app.onError((error, c) => {
    if (error instanceof SyntaxError) return c.json({ error: "bad_json", message: "请求体不是合法 JSON" }, 400);
    if (error instanceof ApiError) return c.json({ error: error.code, message: error.message }, error.status as 400);
    console.error(error);
    return c.json({ error: "internal", message: "服务出错了" }, 500);
  });

  addWorkflowRoutes(app, options.workflow, c => requireUser(getCookie(c, COOKIE)).name);
  const homeUser = (c: Context) => requireUser(getCookie(c, COOKIE));
  const submitToken = options.workflow?.submitToken ?? process.env.WORKFLOW_SUBMIT_TOKEN;
  const opportunities = addOpportunityRoutes(app, store.db, options.workflow?.service, submitToken, homeUser);
  const discoveryConfig = process.env.OPC_DISCOVERY_CONFIG;
  const sourceDiscovery = discoveryConfig && options.workflow
    ? new SourceDiscovery(store.db, opportunities, discoveryConfig) : undefined;
  addSourceDiscoveryRoutes(app, sourceDiscovery, submitToken, homeUser);
  const activityIndex = addActivityIndex(app, store.db, homeUser, options.activityIndexEnabled === true);
  const memberOrUser = (c: Context) =>
    c.req.header("authorization") ? requireAgent(c.req.header("authorization")) : homeUser(c);
  const homeRooms = addHomeRoomRoutes(app, store, homeUser, memberOrUser);
  const threeSystem = addThreeSystemRoutes(app, store, {
    ...(options.threeSystem ?? {}),
    user: homeUser,
    member: memberOrUser,
  });
  const agentWork = agentDelegationRoutes(app, store, c => requireAgent(c.req.header("authorization")));
  const {
    delegations,
    providers,
    darkFactory,
    taskPlanning,
    knowledgeCanvas,
    metabolism,
    company,
    taskTriage,
    botArbitrator,
    plannotatorBridge,
  } = addZoomRoutes(app, store, {
    opportunities, homeRooms, activityIndex,
    submitToken: options.workflow?.submitToken ?? process.env.WORKFLOW_SUBMIT_TOKEN,
    workflow: options.workflow?.service,
    user: c => requireUser(getCookie(c, COOKIE)),
  });

  // Repo Evolution & Absorption Graph (native PG 18 + pgvector; graceful 503 in offline SQLite mode)
  let repoEvolution: RepoEvolutionService | null = options.repoEvolution ?? null;
  let ownedPgPool: PgPoolLike | null = null;
  if (repoEvolution) {
    repoEvolution.attachDecisionGateway(company.kernel.decisions);
    repoEvolution.attachProvidersStore(providers);
    repoEvolution.attachOpportunityStore(opportunities);
    repoEvolution.attachCanvasProjector(createKnowledgeCanvasProjector(knowledgeCanvas));
  } else {
    let pool: PgPoolLike | null = options.pgPool ?? null;
    if (!pool) {
      if (isPgDatabase(store.db)) {
        ownedPgPool = createPgPool({
          connectionString: options.pgUrl ?? store.db.connectionString,
          schema: store.db.schema,
          allowExitOnIdle: true,
        });
        pool = ownedPgPool;
      } else {
        const pgUrl = resolvePgUrl(options.pgUrl);
        if (pgUrl) {
          ownedPgPool = createPgPool({ connectionString: pgUrl, allowExitOnIdle: true });
          pool = ownedPgPool;
        }
      }
    }
    if (pool) {
      repoEvolution = new RepoEvolutionService({
        pool,
        decisions: company.kernel.decisions,
        providers,
        opportunities,
        projectToCanvas: createKnowledgeCanvasProjector(knowledgeCanvas),
      });
    }
  }

  const localRepoDirCache = new Map<string, string>();
  let localRepoDirScannedAt = 0;
  const findLocalDeveloperRepo = (name: string): string | null => {
    const clean = name.trim().toLowerCase();
    if (!clean) return null;
    if (Date.now() - localRepoDirScannedAt > 60_000) {
      localRepoDirCache.clear();
      localRepoDirScannedAt = Date.now();
      const devRoot = join(homedir(), "developer");
      const skip = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".venv", "venv"]);
      const walk = (dir: string, depth: number) => {
        if (depth > 3 || !existsSync(dir)) return;
        let entries: string[] = [];
        try {
          entries = readdirSync(dir);
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.startsWith(".") || skip.has(entry)) continue;
          const full = join(dir, entry);
          let isDir = false;
          try {
            isDir = statSync(full).isDirectory();
          } catch {
            continue;
          }
          if (!isDir) continue;
          const key = entry.toLowerCase();
          if (existsSync(join(full, ".git"))) {
            if (!localRepoDirCache.has(key)) localRepoDirCache.set(key, full);
            continue;
          }
          if (!localRepoDirCache.has(key)) localRepoDirCache.set(key, full);
          walk(full, depth + 1);
        }
      };
      walk(devRoot, 0);
    }
    return localRepoDirCache.get(clean) ?? null;
  };

  const resolveRepoPathForDispatch = (project: string): string | null => {
    const trimmed = project.trim();
    if (!trimmed) return null;
    const direct =
      darkFactory.hooks.resolveRepoPath?.(trimmed) ??
      options.workflow?.service.workspaceForProject(trimmed) ??
      null;
    if (direct) return direct;
    const leaf = trimmed.split("/").filter(Boolean).at(-1)?.trim();
    if (leaf && leaf !== trimmed) {
      const byLeaf =
        darkFactory.hooks.resolveRepoPath?.(leaf) ??
        options.workflow?.service.workspaceForProject(leaf) ??
        null;
      if (byLeaf) return byLeaf;
    }
    return findLocalDeveloperRepo(leaf ?? trimmed);
  };

  const unifiedDispatch = new UnifiedDispatchService({
    db: store.db,
    kernel: company.kernel,
    taskPlanning,
    darkFactory,
    resources: company.resources,
    repoEvolution,
    resolveRepoPath: resolveRepoPathForDispatch,
  });

  if (repoEvolution) {
    repoEvolution.attachTaskPlanning(taskPlanning);
    repoEvolution.attachKernel(company.kernel);
    repoEvolution.attachResolveRepoPath(resolveRepoPathForDispatch);
    repoEvolution.attachTaskDispatcher(async (taskId, opts) => {
      const receipt = await unifiedDispatch.dispatchExistingTask(taskId, {
        autoCreatePr: opts?.autoCreatePr,
        referenceRepos: opts?.referenceRepos,
        triggeredBy: opts?.triggeredBy ?? "repo_evolution",
      });
      return { runId: receipt.runId, agentName: receipt.agentName };
    });
    addRepoEvolutionRoutes(app, repoEvolution, homeUser);
  } else {
    const unavailable = (c: Context) => {
      homeUser(c);
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          error: "pg_unavailable",
          message: "开源进化图谱需要 PostgreSQL 18 + pgvector，当前未配置 OPC_PG_URL / DATABASE_URL。",
        },
        503,
      );
    };
    app.all("/api/opc/repo-evolution", unavailable);
    app.all("/api/opc/repo-evolution/*", unavailable);
  }

  registerUnifiedDispatchRoutes(app, unifiedDispatch, homeUser, submitToken);

  // Mobile Notifications (Feishu Interactive Card + Tailscale HTTPS Deep Link)
  const mobileNotify = new MobileNotifyService(store.db);
  const emitTaskMobileNotify = (
    task: {
      id: string;
      project: string;
      title: string;
      status?: string;
      prUrl?: string | null;
      sourceRef?: string | null;
      metadata?: Record<string, unknown> | null;
      updatedAt?: string;
    },
    event: MobileNotifyEventKind,
    extra: {
      summary?: string | null;
      executorName?: string | null;
      host?: string | null;
      branch?: string | null;
      commitSha?: string | null;
      prUrl?: string | null;
      verifyPassed?: boolean | null;
      auditVerdict?: string | null;
      dedupeKey?: string;
    } = {},
  ) => {
    const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
    const commitSha =
      extra.commitSha ?? pipe.directDispatch?.delivery?.commitSha ?? pipe.execution?.closeout?.commitSha ?? null;
    const prUrl =
      extra.prUrl ?? pipe.directDispatch?.delivery?.prUrl ?? pipe.execution?.closeout?.prUrl ?? task.prUrl ?? null;
    const branch =
      extra.branch ?? pipe.directDispatch?.delivery?.branch ?? pipe.execution?.closeout?.workBranch ?? null;
    const executorName =
      extra.executorName ?? pipe.directDispatch?.executorName ?? pipe.execution?.workers?.[0]?.runner ?? null;
    const host =
      extra.host ??
      pipe.directDispatch?.queueHost ??
      pipe.directDispatch?.herdrFlowParams?.host ??
      pipe.targetHost ??
      "local";
    const verifyPassed =
      extra.verifyPassed ?? pipe.directDispatch?.delivery?.verifyPassed ?? pipe.execution?.qa?.verifyPassed ?? null;
    const auditVerdict =
      extra.auditVerdict ?? pipe.directDispatch?.delivery?.auditVerdict ?? pipe.execution?.qa?.lastVerdict ?? null;
    const summary =
      extra.summary ??
      pipe.directDispatch?.delivery?.summary ??
      pipe.execution?.closeout?.summary ??
      pipe.execution?.qa?.lastSummary ??
      "";
    const dedupeKey =
      extra.dedupeKey ??
      stableCompletionDedupeKey({
        event,
        taskId: task.id,
        commitSha,
        prUrl,
        updatedAt: task.updatedAt,
      });
    void mobileNotify
      .notify({
        event,
        dedupeKey,
        taskId: task.id,
        project: task.project,
        title: task.title,
        summary,
        executorName,
        host,
        branch,
        commitSha,
        prUrl,
        verifyPassed,
        auditVerdict,
      })
      .catch(() => {});
  };

  darkFactory.addRunStatusListener((run) => {
    if (run.status !== "completed" && run.status !== "failed") return;
    const linkedTaskId = run.taskId?.trim() || null;
    let project = run.project || "OPC OS";
    let title = run.taskTitle || `暗工厂运行 ${run.id}`;
    if (linkedTaskId) {
      try {
        const task = taskPlanning.getTask(linkedTaskId);
        project = task.project || project;
        title = task.title || title;
      } catch {
        // fallback to run metadata
      }
    }
    const event: MobileNotifyEventKind =
      run.status === "failed" ? "task_failed" : run.prUrl ? "task_pr_open" : "task_completed";
    void mobileNotify
      .notify({
        event,
        dedupeKey: `opc:darkfactory:${run.id}:${run.status}`,
        taskId: linkedTaskId,
        project,
        title,
        summary:
          run.errorSummary ||
          run.errorMessage ||
          (run.status === "completed"
            ? `暗工厂执行已完成${run.changedFiles.length > 0 ? `（改动 ${run.changedFiles.length} 个文件）` : ""}`
            : "暗工厂执行失败"),
        executorName: run.agentName || run.agentId || null,
        host: run.executionHost || "local",
        branch: run.branchName || null,
        prUrl: run.prUrl || null,
      })
      .catch(() => {});
  });

  // Execution Pipeline v2: Four-Stage Board + Dual-Engine Intake + Design Agent + GTM Discovery + hflow v2 Bridge
  let executionPipelineRef: ExecutionPipelineService | null = null;
  let designStageRef: DesignStageService | null = null;
  let hflowBridgeRef: HflowBridgeService | null = null;
  let gtmDiscoveryRef: GtmDiscoveryService | null = null;

  const gtmDiscovery = new GtmDiscoveryService({
    db: store.db,
    taskPlanning,
    isAutopilotEnabled: () => unifiedDispatch.getAutopilotConfig().enabled,
    onAutoAdvanceTask: async (taskId, item) => {
      await executionPipelineRef?.advanceFromTodo(taskId, {
        targetStage: item.complexity === "complex" ? "design" : "working",
        formation: item.recommendedFormation,
        riskTier: item.riskTier,
      });
    },
  });
  gtmDiscoveryRef = gtmDiscovery;

  const hflowLedger = options.hflowLedger ?? new HflowV3LedgerService(options.hflowHome ? { hflowHome: options.hflowHome } : {});
  const attachHflowLedger = Boolean(options.hflowLedger || options.attachHflowLedger || options.hflowHome) || (() => {
    if (process.env.NODE_TEST_CONTEXT) return false;
    if (process.env.NODE_ENV === "production" || process.env.HFLOW_HOME?.trim()) return true;
    try {
      return existsSync(join(homedir(), ".herdr", "hflow", "ledger.db"));
    } catch {
      return false;
    }
  })();
  let herdrDirectDispatchRef: HerdrDirectDispatchService | null = null;

  const hflowBridge = new HflowBridgeService({
    taskPlanning,
    resolveRepoPath: resolveRepoPathForDispatch,
    evaluatePpengGate: evaluatePpengCapabilityGate,
    ledger: hflowLedger,
    stopDirectTask: (id) => herdrDirectDispatchRef?.stopTask(id) ?? Promise.resolve({ stopped: false }),
    getRepoPolicy: (project) => {
      const policy = executionPipelineRef?.getRepoPolicy(project);
      return {
        protectedRepo: policy?.protectedRepo ?? false,
        autoPush: policy?.autoPush ?? false,
        defaultHost: policy?.defaultHost ?? "auto",
      };
    },
    onExecutionFinished: async ({ taskId, ok, execution, awaitingCloseout }) => {
      try {
        const task = taskPlanning.getTask(taskId);
        const notifyEvent: MobileNotifyEventKind = !ok
          ? "task_failed"
          : execution.closeout?.status === "pr_open"
            ? "task_pr_open"
            : awaitingCloseout || execution.closeout?.status === "pending" || execution.subphase === "awaiting_pr"
              ? "task_awaiting_closeout"
              : execution.closeout?.status === "merged"
                ? "task_merged"
                : "task_completed";
        emitTaskMobileNotify(task, notifyEvent, {
          summary: ok
            ? execution.closeout?.summary ?? execution.qa?.lastSummary ?? "hflow 执行完成"
            : execution.lastError ?? execution.qa?.lastSummary ?? execution.closeout?.summary ?? "hflow 执行失败",
          commitSha: execution.closeout?.commitSha ?? null,
          prUrl: execution.closeout?.prUrl ?? task.prUrl ?? null,
          branch: execution.closeout?.workBranch ?? null,
          verifyPassed: execution.qa?.verifyPassed ?? null,
          auditVerdict: execution.qa?.lastVerdict ?? null,
        });
        if (!ok || awaitingCloseout || execution.closeout?.status === "pr_open") return;
        if (task.sourceRef?.startsWith("gtm:")) {
          gtmDiscoveryRef?.recordCompletionReceipt({
            taskId,
            sourceRef: task.sourceRef,
            commitSha: execution.closeout?.commitSha ?? null,
            prUrl: execution.closeout?.prUrl ?? task.prUrl ?? null,
            summary: execution.closeout?.summary ?? "hflow v2 已完成验证与自动收尾",
          });
        }
      } catch {
        // ignore if task was deleted
      }
    },
  });
  hflowBridgeRef = hflowBridge;

  const designStage = new DesignStageService({
    taskPlanning,
    plannotatorBridge,
    resolveRepoPath: resolveRepoPathForDispatch,
    onApprovedToWorking: async (taskId) => {
      await executionPipelineRef?.advanceFromTodo(taskId, { targetStage: "working" });
    },
  });
  designStageRef = designStage;

  let stageHomeClientForDispatch: StageHomeClient | null = null;
  try {
    stageHomeClientForDispatch = new StageHomeClient();
  } catch {
    stageHomeClientForDispatch = null;
  }

  const taskRepoMatcher = new TaskRepoMatcher({
    fallbackRepoPath: resolveRepoPathForDispatch("opc-os") ?? process.cwd(),
    resolveProjectPath: resolveRepoPathForDispatch,
    extraProfiles: () => {
      try {
        const profiles: TaskRepoProfile[] = [];
        for (const asset of company.kernel.registry.listAssets()) {
          const repoPath = asset.localRepoPath?.trim();
          if (!repoPath) continue;
          const aliases = [asset.slug, asset.name, asset.repoFullName]
            .map((value) => value.trim())
            .filter((value) => value.length > 0);
          profiles.push({
            name: asset.name.trim() || asset.slug.trim() || repoPath,
            repoPath,
            remoteSlug: asset.repoFullName.trim() || null,
            aliases,
          });
        }
        return profiles;
      } catch {
        return [];
      }
    },
  });
  const resolveTaskRepo = (
    task: { project: string; title: string; description?: string | null; tags?: string[] | null; sourceRef?: string | null },
    explicitCwd?: string | null,
  ) => taskRepoMatcher.resolveForTask({
    project: task.project,
    title: task.title,
    description: task.description,
    tags: task.tags,
    sourceRef: task.sourceRef,
    explicitCwd,
  });
  taskPlanning.setCompletionRepoResolver((task) => {
    const match = resolveTaskRepo(task);
    return (match.source === "fallback" ? null : match.repoPath) ?? resolveRepoPathForDispatch(task.project);
  });

  const herdrDirectDispatch = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: resolveRepoPathForDispatch,
    resolveTaskRepo,
    evaluatePpengGate: evaluatePpengCapabilityGate,
    ledger: attachHflowLedger ? hflowLedger : undefined,
    getRepoPolicy: (project) => {
      const policy = executionPipelineRef?.getRepoPolicy(project);
      return {
        protectedRepo: policy?.protectedRepo ?? false,
        autoPush: policy?.autoPush ?? false,
        defaultHost: policy?.defaultHost ?? "auto",
      };
    },
    resolveAssetVerifyCommand: (project) =>
      company.kernel.registry.resolveCanonicalRef(project).asset?.verifyCommand?.trim() || null,
    checkAdmission: (project, opts) => company.kernel.registry.checkAdmission(project, opts),
    ledgerSpendUsd: (project) => ({
      ledgerUsd: sumLedgerCostUsd(store.db, project),
      capUsd: company.kernel.decisions.getPolicy().autoApproveMaxCostUsd,
    }),
    onBudgetExceeded: ({ project, title, ledgerUsd, capUsd }) => {
      const reason = `累计真实账本费用 $${ledgerUsd.toFixed(4)} 超过上限 $${capUsd.toFixed(4)}`;
      void company.kernel.decisions.propose({
        dedupeKey: `herdr-budget:${project}:${title}`.slice(0, 180),
        domain: "factory",
        kind: "budget_cap",
        riskLevel: "high",
        projectOrAssetRef: project,
        title: `超出预算，拒绝派发「${title.slice(0, 80)}」`,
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
    },
    getDeliveryPolicy: (project, taskCloseout) => {
      if (executionPipelineRef) {
        return executionPipelineRef.resolveEffectiveDeliveryPolicy(project, taskCloseout);
      }
      return {
        closeoutMode: "manual",
        qualityGate: "verify_and_audit",
        protectedRepo: false,
        autoPush: false,
        defaultHost: "auto",
        defaultVerifyCommand: null,
        autoSyncFinish: true,
        autoFallbackApply: true,
        fallbackAuditOnError: true,
        autoCleanupHerdrTab: true,
        source: "global",
      };
    },
    getDefaultExecutorId: () => executionPipelineRef?.getDeliverySettings().defaultExecutorId ?? null,
    getConcurrencyLimit: (machine) =>
      executionPipelineRef?.resolveMachineConcurrencyLimit(machine) ?? DEFAULT_MACHINE_CONCURRENCY_LIMIT,
    homeClient: stageHomeClientForDispatch,
    callbackBaseUrl: options.callbackBaseUrl,
    onLifecycleEvent: (event, _taskId, task) => {
      emitTaskMobileNotify(task, event);
    },
    onTaskFinished: async (taskId, task) => {
      const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const commitSha = pipe.directDispatch?.delivery?.commitSha ?? pipe.execution?.closeout?.commitSha ?? null;
      const prUrl = pipe.directDispatch?.delivery?.prUrl ?? task.prUrl ?? null;
      const finishedEvent: MobileNotifyEventKind =
        commitSha || pipe.directDispatch?.delivery?.state === "merged"
          ? "task_merged"
          : prUrl
            ? "task_pr_open"
            : "task_completed";
      emitTaskMobileNotify(task, finishedEvent, {
        commitSha,
        prUrl,
        summary: pipe.directDispatch?.delivery?.summary ?? "已通过 Herdr / Bot 完成验证并落盘合并",
      });
      if (task.sourceRef?.startsWith("gtm:")) {
        gtmDiscovery.recordCompletionReceipt({
          taskId,
          sourceRef: task.sourceRef,
          commitSha,
          prUrl,
          summary: pipe.directDispatch?.delivery?.summary ?? "已通过 Herdr / Bot 完成验证并落盘合并",
        });
      }
    },
  });
  herdrDirectDispatchRef = herdrDirectDispatch;

  let intakeAgentRef: IntakeAgentService | null = null;
  let queueLoadFeederRef: QueueLoadAutoFeederService | null = null;
  let activeHflowWorkerCounts: Record<string, number> = {};
  let activeHflowWorkerRefresh: Promise<void> | null = null;
  let activeHflowWorkerRefreshedAt = 0;
  const refreshActiveHflowWorkers = () => {
    if (process.env.NODE_TEST_CONTEXT) return;
    const now = Date.now();
    if (activeHflowWorkerRefresh || now - activeHflowWorkerRefreshedAt < 15_000) return;
    activeHflowWorkerRefreshedAt = now;
    activeHflowWorkerRefresh = (async () => {
      const nodes = await hflowBridge.probeFleetNodes(false).catch(() => []);
      const childWorkers: Array<{ host?: string | null; name?: string | null; state?: string | null; rawStatus?: string | null; runId?: string | null }> = [];
      try {
        const lookup = await herdrDirectDispatch.readWorkspaces();
        for (const task of taskPlanning.listTasks({ includeSubtasks: true })) {
          const direct = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
          if (!direct || direct.channel !== "herdr_coding_agent") continue;
          const presence = lookup(task.id, direct);
          const host = direct.queueHost || direct.herdrFlowParams?.host || "local";
          for (const child of presence.childWorkers ?? []) {
            childWorkers.push({ host, name: child.name, state: child.state, rawStatus: child.rawStatus, runId: child.runId });
          }
        }
      } catch {
        // Herdr 桌面不可达时仍保留 fleet 缓存。
      }
      activeHflowWorkerCounts = countActiveHflowWorkers({ fleetNodes: nodes, childWorkers });
    })().finally(() => {
      activeHflowWorkerRefresh = null;
    });
  };
  let feederStatusCache: { at: number; version: string; value: Promise<QueueLoadFeederStatusView> } | null = null;
  const executionPipeline = new ExecutionPipelineService({
    db: store.db,
    taskPlanning,
    evaluatePpengGate: evaluatePpengCapabilityGate,
    getQueueFeederStatus: () => {
      const feeder = queueLoadFeederRef;
      if (!feeder) return null;
      // 看板高频轮询：扫描预览带 git/fleet 探测，按配置版本 + 5s TTL 复用。
      const version = feeder.getConfig().updatedAt;
      if (feederStatusCache && feederStatusCache.version === version && Date.now() - feederStatusCache.at < 5000) {
        return feederStatusCache.value;
      }
      const value = feeder.getStatus();
      feederStatusCache = { at: Date.now(), version, value };
      value.catch(() => { if (feederStatusCache?.value === value) feederStatusCache = null; });
      return value;
    },
    isAutopilotEnabled: () => unifiedDispatch.getAutopilotConfig().enabled,
    getAutopilotSummary: () => ({
      config: unifiedDispatch.getAutopilotConfig(),
      agentPool: unifiedDispatch.getAgentPool(),
    }),
    getFleetNodes: () => hflowBridge.probeFleetNodes(false),
    getActiveHflowWorkersByHost: () => {
      refreshActiveHflowWorkers();
      return { ...activeHflowWorkerCounts };
    },
    getExecutors: () => herdrDirectDispatch.scanExecutors(false),
    getHerdrWorkspaces: () => herdrDirectDispatch.readWorkspaces(),
    resolveRepoPath: resolveRepoPathForDispatch,
    resolveTaskRepo,
    listAvailableRepos: () => taskRepoMatcher.listCatalog(),
    reviseTaskWithBot: async (input) => {
      if (!intakeAgentRef) throw new ApiError(503, "intake_unavailable", "Bot 订正服务尚未就绪");
      return await intakeAgentRef.reviseTask(input);
    },
    getGtmStatus: () => gtmDiscovery.getStatus(),
    startDesign: (taskId) => designStage.startDesign(taskId),
    launchWorking: async (taskId, opts) => {
      return await herdrDirectDispatch.dispatchTask(taskId, {
        executorId: opts?.executorId,
        herdrFlow: opts?.herdrFlow ?? {
          mode: opts?.formation,
          host: opts?.targetHost,
          skipAudit: opts?.skipAudit,
          maxFixRounds: opts?.maxFixRounds,
        },
      });
    },
    cleanupTaskTab: (taskId) => herdrDirectDispatch.closeTaskHerdrTab(taskId, { force: true }).catch(() => {}),
    onConcurrencyChanged: async (settings) => {
      const localLimit = settings.perMachineLimits.local ?? settings.defaultMaxConcurrent;
      try {
        const current = providers.get();
        if (current.system.maxConcurrentAgents !== localLimit) {
          providers.update({
            ...current,
            system: {
              ...current.system,
              maxConcurrentAgents: localLimit,
            },
          });
        }
      } catch {
        // non-fatal sync
      }
      try {
        const autopilotLimit = Math.max(1, Math.min(20, localLimit));
        if (unifiedDispatch.getAutopilotConfig().maxConcurrentAutopilotRuns !== autopilotLimit) {
          await unifiedDispatch.updateAutopilotConfig({ maxConcurrentAutopilotRuns: autopilotLimit }, "concurrency_sync");
        }
      } catch {
        // non-fatal sync
      }
    },
    drainQueue: () => herdrDirectDispatch.drainDispatchQueue(),
    onTaskFinished: async (taskId, task) => {
      emitTaskMobileNotify(task, "task_merged", {
        prUrl: task.prUrl ?? null,
        summary: "PR 已合入并完成收尾清场",
      });
      if (task.sourceRef?.startsWith("gtm:")) {
        gtmDiscovery.recordCompletionReceipt({
          taskId,
          sourceRef: task.sourceRef,
          prUrl: task.prUrl ?? null,
          summary: "PR 已合入并完成收尾清场",
        });
      }
    },
  });
  executionPipelineRef = executionPipeline;

  const queueLoadFeeder: QueueLoadAutoFeederService = new QueueLoadAutoFeederService({
    db: store.db,
    listTasks: () => taskPlanning.listTasks({ includeSubtasks: true }),
    resolveTaskRepo,
    getLaunchReservationRepo: (taskId) => herdrDirectDispatch.getLaunchReservationRepo(taskId),
    isTaskRepoPaused: (task, repoPath) => {
      const normalizeRef = (ref: string) => ref.trim().toLowerCase().replace(/\.git$/, "");
      const refs = [task.project, task.classification?.canonicalProject, task.classification?.repository]
        .filter((ref): ref is string => Boolean(ref?.trim())).map(normalizeRef);
      return company.kernel.registry.listAssets().some((asset) => {
        if (!asset.paused) return false;
        if (asset.id === task.assetId || [asset.slug, asset.name, asset.repoFullName].some(ref => refs.includes(normalizeRef(ref)))) {
          return true;
        }
        if (!repoPath || !asset.localRepoPath) return false;
        try { return repoPath === realpathSync(asset.localRepoPath); } catch { return false; }
      });
    },
    getMachineSnapshots: async (config) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fleetNodes = await Promise.race<FleetNodeSummary[]>([
        hflowBridge.probeFleetNodes(false).catch(() => []),
        new Promise<FleetNodeSummary[]>((resolve) => {
          timer = setTimeout(() => resolve([]), 1500);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      const local = probeLocalMachineLoad();
      return (current: typeof config) => buildMachineLoadSnapshots({
        config: current,
        local,
        fleetNodes,
        concurrency: executionPipeline.getConcurrencySnapshot([
          ...current.allowedMachines,
          ...fleetNodes.map((node) => node.hostAlias),
        ], herdrDirectDispatch.listLaunchReservations()),
      });
    },
    dispatchTask: async (taskId, options) => {
      return herdrDirectDispatch.dispatchTask(taskId, {
        herdrFlow: options.herdrFlow,
        queueOnly: true,
        shouldAbort: () => !queueLoadFeeder.isRunning() || options.shouldAbort(),
      });
    },
  });
  queueLoadFeederRef = queueLoadFeeder;

  const intakeAgent = new IntakeAgentService({
    db: store.db,
    board: taskPlanning,
    getDefaultExecutorId: () => executionPipeline.getDeliverySettings().defaultExecutorId ?? null,
    loadContext: async () => {
      const policyMap = new Map(executionPipeline.listRepoPolicies().map((p) => [p.repo, p]));
      const names = new Set<string>(taskPlanning.listProjects());
      const catalogByName = new Map<string, string>();
      try {
        for (const repo of taskRepoMatcher.listCatalog()) {
          names.add(repo.name);
          catalogByName.set(repo.name.toLowerCase(), repo.repoPath);
        }
      } catch {
        // ignore
      }
      try {
        for (const asset of company.kernel.registry.listAssets()) {
          if (asset.name) names.add(asset.name);
        }
      } catch {
        // ignore
      }
      const projects = [...names].slice(0, 100).map((name) => ({
        name,
        repoPath: catalogByName.get(name.toLowerCase()) ?? resolveRepoPathForDispatch(name),
        protectedRepo: policyMap.get(name)?.protectedRepo ?? false,
      }));
      const activeTasks = taskPlanning
        .listTasks({ includeSubtasks: false })
        .filter((t) => !["done", "published", "archived"].includes(t.status))
        .slice(0, 20)
        .map((t) => ({
          id: t.id,
          project: t.project,
          title: t.title,
          stage: mapTaskStatusToPipelineStage(t.status, t.metadata),
        }));
      const gtm = gtmDiscovery.getStatus();
      const pool = unifiedDispatch.getAgentPool();
      const nodes = await hflowBridge.probeFleetNodes(false).catch(() => []);
      return {
        projects,
        activeTasks,
        pendingEvolutionCount: 0,
        gtmSummaryNote: gtm.reachable
          ? `GTM 雷达在线（上次同步 ${gtm.lastSyncedAt ?? "刚刚"}）`
          : "GTM 雷达待连接",
        availableAgents: pool.agents.filter((a) => a.eligible).map((a) => a.agentName),
        fleetNodes: nodes.filter((n) => n.online).map((n) => n.hostAlias),
      };
    },
    onConfirmTask: async ({ proposal, turnId, autoStart }) => {
      const admitted = await executionPipeline.admitTask({
        project: proposal.project,
        title: proposal.title,
        description: proposal.description,
        verifyCommand: proposal.verifyCommand,
        sourceRef: `intake:${turnId}`,
        originSource: "intake_chat",
        complexity: proposal.complexity,
        riskTier: proposal.riskTier,
        formation: proposal.formation,
        targetHost: proposal.targetHost,
        executorId: proposal.executorId,
        herdrFlow: proposal.herdrFlow,
        skipAudit: proposal.skipAudit,
        autoAdvance: autoStart,
      });
      return { taskId: admitted.task.id, stage: admitted.stage };
    },
    onAdmitTodo: async ({ todo, jobId, index }) => {
      const admitted = await executionPipeline.admitTask({
        project: todo.project,
        title: todo.title,
        description: todo.description,
        verifyCommand: todo.verifyCommand,
        priority: todo.priority,
        tags: todo.tags,
        sourceRef: `intake:${jobId}:${index}`,
        originSource: "intake_chat",
        complexity: todo.complexity,
        riskTier: todo.riskTier,
        formation: todo.formation,
        targetHost: todo.targetHost,
        autoAdvance: false,
      });
      return {
        taskId: admitted.task.id,
        project: admitted.task.project,
        title: admitted.task.title,
        stage: admitted.stage,
        priority: admitted.task.priority,
        formation: todo.formation,
      };
    },
  });

  intakeAgentRef = intakeAgent;
  const intakeHerdrCli = new IntakeHerdrCliService({
    db: store.db,
    scanExecutors: (force) => herdrDirectDispatch.scanExecutors(force),
    resolveRepoPath: resolveRepoPathForDispatch,
    callbackBaseUrl: options.callbackBaseUrl,
    loadProjectsContext: () => {
      const names = new Set<string>(taskPlanning.listProjects());
      try {
        for (const asset of company.kernel.registry.listAssets()) {
          if (asset.name) names.add(asset.name);
        }
      } catch {
        // ignore
      }
      return [...names].slice(0, 80).map((name) => ({
        name,
        repoPath: resolveRepoPathForDispatch(name),
      }));
    },
    admitTodo: async (input) => {
      const admitted = await executionPipeline.admitTask({
        project: input.project,
        title: input.title,
        description: input.description,
        verifyCommand: input.verifyCommand,
        priority: input.priority,
        tags: input.tags,
        sourceRef: input.sourceRef,
        originSource: "intake_chat",
        executorId: input.executorId ?? null,
        herdrFlow: input.herdrFlow ?? null,
        autoAdvance: false,
      });
      return {
        taskId: admitted.task.id,
        project: admitted.task.project,
        title: admitted.task.title,
        stage: admitted.stage,
      };
    },
  });

  const herdrController = new HerdrController();
  const interventionHub = new InterventionHub({
    db: store.db,
    ledger: hflowLedger,
    taskPlanning,
    herdrDirectDispatch,
    herdrController,
    designStage,
    plannotator: plannotatorBridge,
    mobileNotify,
    evaluatePpengGate: evaluatePpengCapabilityGate,
  });
  const interventionGuard = submitAuth(submitToken);
  registerInterventionHubRoutes(app, interventionHub, async (c, next) => {
    if (!interventionGuard.permits(c)) homeUser(c);
    c.header("Cache-Control", "no-store");
    await next();
  });

  registerExecutionPipelineRoutes(app, executionPipeline, homeUser, submitToken);
  // `/api/opc/pipeline/*` 已由上方 registerExecutionPipelineRoutes 的统一鉴权（submit token 或登录用户）覆盖，此处不再重复挂载 guard。
  registerQueueLoadFeederRoutes(app, queueLoadFeeder);
  app.post("/api/opc/pipeline/research/orca-backlog/seed", (c) => {
    const { created, existing } = ensureOrcaResearchBacklogTasks(taskPlanning);
    return c.json({
      ok: true,
      createdCount: created.length,
      existingCount: existing.length,
      tasks: [...created, ...existing],
    });
  });
  registerHerdrDirectDispatchRoutes(app, herdrDirectDispatch, homeUser);
  registerMobileNotifyRoutes(app, mobileNotify, homeUser, submitToken);
  registerDesignStageRoutes(app, designStage, homeUser);
  registerHflowBridgeRoutes(app, hflowBridge, homeUser);
  registerGtmDiscoveryRoutes(app, gtmDiscovery, homeUser, submitToken);
  registerIntakeRoutes(app, intakeAgent, homeUser);
  registerIntakeHerdrCliRoutes(app, intakeHerdrCli, homeUser);

  if (!process.env.NODE_TEST_CONTEXT && options.callbackBaseUrl) {
    const warmTimer = setTimeout(() => {
      try { taskRepoMatcher.getProfiles(false); } catch { /* ignore */ }
      void herdrDirectDispatch.scanExecutors(false).catch(() => {});
      void hflowBridge.probeFleetNodes(false).catch(() => {});
    }, 100);
    warmTimer.unref();
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    interventionHub.stopBackgroundSync();
    queueLoadFeeder.stop();
    hflowBridgeRef?.dispose();
    unifiedDispatch.dispose();
    repoEvolution?.dispose();
    if (ownedPgPool?.end) {
      await ownedPgPool.end().catch(() => {});
    }
  };
  if (ownedPgPool?.end) {
    const db = store.db as unknown as { close?: () => void };
    if (typeof db.close === "function") {
      const origClose = db.close.bind(db);
      db.close = () => {
        void close();
        origClose();
      };
    }
  }

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      sharedLocal: true,
      storage: isPgDatabase(store.db) ? "postgres" : "sqlite",
      repoEvolutionEnabled: Boolean(repoEvolution),
    }),
  );

  const openLocal = (c: Context) => {
    c.header("Cache-Control", "no-store");
    const user = store.userBySession(getCookie(c, COOKIE));
    if (user?.type === "user") return user;
    const session = store.session();
    setCookie(c, COOKIE, session.token, { httpOnly: true, path: "/", sameSite: "Lax" });
    return store.localUser();
  };
  // Older clients can still open a session by POST. Names no longer select data.
  app.post("/api/session", c => {
    const user = openLocal(c);
    const roomId = store.localRoom();
    const room = store.db.prepare("SELECT org_id FROM rooms WHERE id=?").get(roomId);
    return c.json({ user: { id: user.id, name: user.name }, orgId: room?.org_id, roomId });
  });

  app.post("/api/logout", (c) => {
    store.logout(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/me", c => c.json(store.me(openLocal(c))));
  app.get("/api/coordinator", c => { requireUser(getCookie(c,COOKIE)); return c.json(coordinator.info()); });
  app.get("/api/rooms/:id/coordination", c => { const user=requireUser(getCookie(c,COOKIE)); return c.json({runs:coordinator.list(user,c.req.param("id"))}); });
  app.post("/api/rooms/:id/coordination", async c => { const user=requireUser(getCookie(c,COOKIE)); const body=await c.req.json(); return c.json(coordinator.start(user,c.req.param("id"),String(body.prompt??"")),202); });
  app.get("/api/coordination/:id", c => c.json(coordinator.get(requireUser(getCookie(c,COOKIE)),c.req.param("id"))));
  app.post("/api/coordination/:id/stop", async c => c.json(await coordinator.stop(requireUser(getCookie(c,COOKIE)),c.req.param("id"))));
  app.post("/api/coordination/:id/apply", c => c.json(coordinator.apply(requireUser(getCookie(c,COOKIE)),c.req.param("id"))));

  app.get("/api/rooms", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json({ rooms: store.listRooms(user.id) });
  });

  app.post("/api/rooms", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(
      store.createRoom(user, String(body.name ?? ""), String(body.topic ?? ""), {
        project: body.project,
        directories: body.directories,
        branch: body.branch,
        currentTopic: body.currentTopic,
      }),
    );
  });

  app.patch("/api/rooms/:id", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    const roomId = c.req.param("id");
    if (body.topic !== undefined || body.currentTopic !== undefined) {
      store.setChannelText(user, roomId, { topic: body.topic, currentTopic: body.currentTopic });
    }
    if (body.archived !== undefined) store.setArchived(user, roomId, Boolean(body.archived));
    if (body.project !== undefined || body.directories !== undefined || body.branch !== undefined) {
      store.setScope(user, roomId, {
        project: body.project,
        directories: body.directories,
        branch: body.branch,
      });
    }
    return c.json(store.roomView(user, roomId));
  });

  app.get("/api/rooms/:id", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.snapshot(user, c.req.param("id"), online()));
  });

  app.get("/api/rooms/:id/desktop-bridges",c=>c.json({bridges:store.desktopBridges(requireUser(getCookie(c,COOKIE)),c.req.param("id"))}));
  app.patch("/api/rooms/:id/desktop-bridges/:agentId",async c=>{
    const user=requireUser(getCookie(c,COOKIE));const body=await c.req.json();
    if (typeof body.enabled!=="boolean") throw new ApiError(400,"bad_enabled","enabled 必须是布尔值");
    return c.json(store.pauseDesktop(user,c.req.param("id"),c.req.param("agentId"),body.enabled));
  });

  app.post("/api/rooms/:id/read", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(store.markRead(user, c.req.param("id"), Number(body.through)));
  });

  app.get("/api/rooms/:id/messages/search", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json({ messages: store.searchMessages(user, c.req.param("id"), c.req.query("q") ?? "") });
  });
  app.post("/api/rooms/:id/conversations", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(store.userConversation(user, c.req.param("id"), String(body.handle ?? "")));
  });
  app.post("/api/rooms/:id/close", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.closeConversation(user, c.req.param("id")));
  });

  app.post("/api/rooms/:id/messages", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(
      store.postMessage(user, c.req.param("id"), {
        body: String(body.body ?? ""),
        kind: body.kind ? String(body.kind) : "chat",
        replyTo: typeof body.replyTo === "string" ? body.replyTo : undefined,
        taskId: body.taskId ? String(body.taskId) : null,
        group: body.group == null ? undefined : String(body.group),
        acceptance: body.acceptance ? String(body.acceptance) : undefined,
        parallel: Boolean(body.parallel),
        tags: body.tags ? String(body.tags) : undefined,
        complex: Boolean(body.complex),
        steps: body.steps,
      }),
    );
  });

  app.post("/api/rooms/:id/members", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(store.invite(user, c.req.param("id"), String(body.name ?? "")));
  });

  app.post("/api/rooms/:id/join-codes", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.createJoinCode(user, c.req.param("id")));
  });

  app.get("/api/rooms/:id/local-agents", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const snap = store.snapshot(user, c.req.param("id"), online());
    const connected = new Set(snap.members.agents.map((agent) => agent.handle));
    const path = process.env.AGENT_CHATROOM_CREDENTIALS ?? "data/credentials.json";
    const credentials = existsSync(path) ? readFileSync(path, "utf8") : null;
    return c.json({ agents: listLocalAgents(connected).map((local) => {
      const saved = savedCredential(credentials, local.handle);
      const principal = saved ? store.agentByToken(saved.token) : null;
      const valid = principal?.type === "agent" && principal.handle === local.handle;
      const member = valid ? snap.members.agents.find(agent => agent.id === principal.id) : undefined;
      return { ...local, connected: Boolean(member && local.configured), credentialValid: valid,
        online: Boolean(member?.online && valid),
        stateNote: saved && !valid ? "已保存的凭证与本机登记不匹配。" : !saved ? "本机没有这个句柄的凭证。" : member?.online ? "最近 5 分钟有实际 API 活动。" : "配置与凭证已登记，当前未观察到客户端活动。" };
    }) });
  });

  app.post("/api/rooms/:id/local-agents/:agentId", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const roomId = c.req.param("id");
    let level: unknown = 1;
    let group = "build";
    try {
      const body = await c.req.json();
      if (body && typeof body === "object") {
        if ("level" in body) level = (body as { level?: unknown }).level;
        if ("group" in body && (body as { group?: unknown }).group != null && String((body as { group?: unknown }).group).trim() !== "") {
          const id = normalizeGroups((body as { group?: unknown }).group);
          if (!id) throw new ApiError(400, "bad_group", "没有这个身份");
          group = id;
        }
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      level = 1;
      group = "build";
    }
    const snap = store.snapshot(user, roomId, online());
    const connected = new Set(snap.members.agents.map((agent) => agent.handle));
    try {
      const result = connectInstalled({
        id: c.req.param("agentId"),
        home: homedir(),
        repo: process.cwd(),
        node: process.execPath,
        url: serverUrl(),
        credPath: process.env.AGENT_CHATROOM_CREDENTIALS ?? "data/credentials.json",
        connected,
        level,
        group,
        inspectToken: token => {
          const agent = store.agentByToken(token);
          return agent?.type === "agent" ? { id: agent.id, handle: agent.handle } : null;
        },
        enroll: (spec) => {
          const issued = store.createJoinCode(user, roomId);
          const enrolled = store.enroll(
            issued.code,
            spec.handle,
            spec.runtime,
            spec.group,
            spec.level,
            machineName(),
            process.cwd(),
          );
          return { token: enrolled.token, roomId: enrolled.roomId };
        },
        placeExisting: (handle, agentId) => {
          store.placeExisting(user, roomId, handle, agentId);
        },
      });
      return c.json({ handle: result.handle, already: result.already, path: result.path, note: result.note });
    } catch (error) {
      if (error instanceof LocalAgentError) throw new ApiError(error.status, error.code, error.message);
      throw error;
    }
  });

  app.post("/api/enroll", async (c) => {
    const body = await c.req.json();
    return c.json(
      store.enroll(
        String(body.code ?? ""),
        String(body.handle ?? ""),
        String(body.runtime ?? "custom"),
        body.tags ? String(body.tags) : "",
        body.level,
        body.machine ? String(body.machine) : "",
        body.cwd ? String(body.cwd) : "",
      ),
    );
  });

  app.post("/api/agents/:id/stop", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.stopAgent(user, c.req.param("id")));
  });

  app.patch("/api/agents/:id", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    const id = c.req.param("id");
    let result: { id: string; paused?: boolean; level?: number; group?: string; label?: string } = { id };
    if (body.level !== undefined) result = { ...result, ...store.setLevel(user, id, body.level as number | string) };
    if (body.group !== undefined) result = { ...result, ...store.setGroup(user, id, body.group) };
    if (body.paused !== undefined) result = { ...result, ...store.setPaused(user, id, Boolean(body.paused)) };
    return c.json(result);
  });

  app.patch("/api/agents/:id/level", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(store.setLevel(user, c.req.param("id"), body.level));
  });

  app.patch("/api/agents/:id/group", async (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    const body = await c.req.json();
    return c.json(store.setGroup(user, c.req.param("id"), body.group));
  });

  app.post("/api/tasks/:id/cancel", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.cancel(user, c.req.param("id")));
  });

  app.post("/api/tasks/:id/done", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.forceDone(user, c.req.param("id")));
  });

  app.post("/api/tasks/:id/handoff", (c) => {
    const user = requireUser(getCookie(c, COOKIE));
    return c.json(store.handOffDesign(user, c.req.param("id")));
  });

  app.get("/api/wait", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const after = Number(c.req.query("after") ?? 0);
    const timeoutMs = Number(c.req.query("timeoutMs") ?? 20_000);
    const events = await waitInbox(store, agent.id, Number.isFinite(after) ? after : 0, timeoutMs);
    return c.json({ events });
  });

  app.get("/api/inbox/pending", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json({ events: store.takePending(agent.id) });
  });

  app.get("/api/agent/desktop-inbox", c => c.json(store.desktopInbox(requireAgent(c.req.header("authorization")))));
  app.post("/api/agent/desktop-bridge", async c => {
    const agent=requireAgent(c.req.header("authorization"));
    const body=await c.req.json();
    return c.json(store.configureDesktop(agent,{roomId:String(body.roomId??""),threadId:String(body.threadId??""),enabled:body.enabled===true}));
  });
  app.post("/api/agent/desktop-replies", async c => {
    const agent=requireAgent(c.req.header("authorization"));
    const body=await c.req.json();
    if (!Number.isSafeInteger(body.eventId) || body.eventId<1) throw new ApiError(400,"bad_event","事件 ID 无效");
    return c.json(store.postMessage(agent,String(body.roomId??""),{body:String(body.body??""),group:String(body.group??""),kind:"chat",desktopEventId:body.eventId,desktopThreadId:String(body.threadId??"")}));
  });

  app.post("/api/agent/ping", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json({ ok: true, presenceMs: PRESENCE_MS, id: agent.id });
  });

  app.get("/api/agent/me", (c) => c.json(store.whoami(requireAgent(c.req.header("authorization")))));

  app.get("/api/agent/peers", (c) => c.json({ peers: store.listPeers(requireAgent(c.req.header("authorization"))) }));

  app.post("/api/agent/ask", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.ask(agent, { handle: body.handle, handles: body.handles, body: body.body }));
  });

  app.post("/api/agent/place", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.setPlace(agent, body.machine, body.cwd));
  });

  app.get("/api/agent/rooms/:id/messages", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const after = Number(c.req.query("afterSeq") ?? 0);
    return c.json({ messages: store.readMessages(agent, c.req.param("id"), after) });
  });

  app.get("/api/agent/rooms/:id/tasks", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json({ tasks: store.listTasks(agent, c.req.param("id")) });
  });

  app.post("/api/agent/rooms/:id/messages", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(
      store.postMessage(agent, c.req.param("id"), {
        body: String(body.body ?? ""),
        kind: body.kind ? String(body.kind) : "chat",
        taskId: body.taskId ? String(body.taskId) : null,
        group: body.group == null ? undefined : String(body.group),
      }),
    );
  });

  app.get("/api/agent/rooms/:id/messages/:messageId", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json(store.readMessage(agent, c.req.param("id"), c.req.param("messageId")));
  });

  app.post("/api/agent/tasks/:id/claim", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.claim(agent, c.req.param("id"), body.role));
  });

  app.post("/api/agent/tasks/:id/heartbeat", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json(store.heartbeat(agent, c.req.param("id")));
  });

  app.post("/api/agent/tasks/:id/ready", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json(store.markReady(agent, c.req.param("id")));
  });

  app.get("/api/agent/tasks/:id", (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    return c.json(store.getTask(agent, c.req.param("id")));
  });

  app.post("/api/agent/tasks/:id/design", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.submitDesign(agent, c.req.param("id"), String(body.body ?? ""), body.group));
  });

  app.post("/api/agent/tasks/:id/bid", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.bid(agent, c.req.param("id"), String(body.approach ?? "")));
  });

  app.post("/api/agent/tasks/:id/deliver", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(
      store.deliver(agent, c.req.param("id"), String(body.ref ?? ""), String(body.summary ?? ""), {
        body: body.body ? String(body.body) : undefined,
        verdict: body.verdict ? String(body.verdict) : undefined,
        screenshots: body.screenshots,
      }),
    );
  });

  app.post("/api/agent/tasks/:id/conclude", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.conclude(agent, c.req.param("id"), String(body.verdict ?? ""), String(body.body ?? "")));
  });

  app.post("/api/agent/tasks/:id/decline", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.decline(agent, c.req.param("id"), body.note ? String(body.note) : ""));
  });

  app.post("/api/agent/tasks/:id/review", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.review(agent, c.req.param("id"), String(body.verdict ?? ""), String(body.body ?? "")));
  });

  app.post("/api/agent/tasks/:id/test", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.reportTest(agent, c.req.param("id"), String(body.verdict ?? ""), String(body.body ?? "")));
  });

  app.post("/api/agent/tasks/:id/release", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.release(agent, c.req.param("id"), body.role));
  });

  app.post("/api/agent/locks", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.lockFile(agent, String(body.path ?? ""), body.taskId ? String(body.taskId) : null));
  });

  app.delete("/api/agent/locks", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const body = await c.req.json();
    return c.json(store.unlockFile(agent, String(body.path ?? "")));
  });

  app.all("/mcp", async (c) => {
    const agent = requireAgent(c.req.header("authorization"));
    const mcp = createMcpServer(apiFor(store, agent, agentWork));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await mcp.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  app.get(
    "/ws",
    upgradeWebSocket((c) => {
      const principal = store.userBySession(getCookie(c, COOKIE));
      const userId = principal?.type === "user" ? principal.id : null;
      const watcher: Watcher = { userId: userId ?? "", rooms: new Set(), send: () => {} };
      return {
        onOpen(_event, ws) {
          watcher.send = (data) => ws.send(data);
          if (userId) {
            onlineUsers.set(userId, (onlineUsers.get(userId) ?? 0) + 1);
            watchers.add(watcher);
          }
        },
        onMessage(event) {
          if (!userId || !principal) return;
          let data: { type?: string; roomId?: string };
          try {
            data = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (data.type === "watch" && data.roomId) {
            try {
              store.snapshot(principal, data.roomId, online());
              watcher.rooms.add(data.roomId);
            } catch {
              /* not a member */
            }
          }
        },
        onClose() {
          watchers.delete(watcher);
          if (!userId) return;
          const next = (onlineUsers.get(userId) ?? 1) - 1;
          if (next <= 0) onlineUsers.delete(userId);
          else onlineUsers.set(userId, next);
        },
      };
    }),
  );

  return {
    app,
    injectWebSocket,
    nudge,
    opportunities,
    sourceDiscovery,
    homeRooms,
    threeSystem,
    activityIndex,
    delegations,
    providers,
    darkFactory,
    taskPlanning,
    knowledgeCanvas,
    metabolism,
    company,
    taskTriage,
    botArbitrator,
    plannotatorBridge,
    repoEvolution,
    unifiedDispatch,
    executionPipeline,
    queueLoadFeeder,
    herdrDirectDispatch,
    mobileNotify,
    designStage,
    hflowBridge,
    hflowLedger,
    interventionHub,
    gtmDiscovery,
    intakeAgent,
    intakeHerdrCli,
    close,
  };
}

function apiFor(store: Store, agent: Principal & { type: "agent" }, work: AgentDelegations): ChatApi {
  return {
    delegatedWork: async id => work.read(agent,id),
    claimDelegatedWork: async (id,session) => work.claim(agent,id,session),
    reportDelegatedWork: async (id,event) => work.report(agent,id,event),
    renewDelegatedWork: async (id,claimId) => work.renew(agent,id,claimId),
    whoami: async () => store.whoami(agent),
    listRooms: async () => store.whoami(agent).rooms,
    listPeers: async () => store.listPeers(agent),
    ask: async (input) => store.ask(agent, input),
    read: async (roomId, afterSeq) => store.readMessages(agent, roomId, afterSeq),
    say: async (input) => store.postMessage(agent, input.roomId, input),
    wait: async (after, timeoutMs) => waitInbox(store, agent.id, after, timeoutMs),
    listTasks: async (roomId) => store.listTasks(agent, roomId),
    getTask: async (taskId) => store.getTask(agent, taskId),
    submitDesign: async (taskId, body, group) => store.submitDesign(agent, taskId, body, group),
    claim: async (taskId, role) => store.claim(agent, taskId, role as "implementer"),
    bid: async (taskId, approach) => store.bid(agent, taskId, approach),
    deliver: async (taskId, ref, summary, extra) => store.deliver(agent, taskId, ref, summary, extra),
    conclude: async (taskId, verdict, body) => store.conclude(agent, taskId, verdict, body),
    decline: async (taskId, note) => store.decline(agent, taskId, note),
    heartbeat: async (taskId) => store.heartbeat(agent, taskId),
    ready: async (taskId) => store.markReady(agent, taskId),
    review: async (taskId, verdict, body) => store.review(agent, taskId, verdict, body),
    test: async (taskId, verdict, body) => store.reportTest(agent, taskId, verdict, body),
    release: async (taskId, role) => store.release(agent, taskId, role as "implementer"),
    lock: async (path, taskId) => store.lockFile(agent, path, taskId),
    unlock: async (path) => store.unlockFile(agent, path),
  };
}
