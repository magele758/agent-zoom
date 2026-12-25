import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { existsSync } from "node:fs";
import { startDemo } from "./demo.ts";
import { createApp } from "./http.ts";
import { openStore } from "./logic.ts";
import { isPgDatabase } from "./pg-db.ts";
import { poke } from "./wait.ts";
import { repositoryInterval } from "./company-activity-index.ts";
import { configureWorkflow } from "./workflow/http.ts";
import { ensureOrcaResearchBacklogTasks } from "./orca-research-backlog.ts";

const port = Number(process.env.PORT ?? 8791);
const dataPath = process.env.DATA_PATH ?? "data/chatroom.db";
const demoEnabled = process.env.DEMO_MODE === "1";
const store = openStore(dataPath, { demo: demoEnabled });
// Workflow DAG remains off by default unless WORKFLOW_CONFIG is explicitly supplied (and not disabled)
const workflow = process.env.OPC_DISABLE_WORKFLOW === "1" ? undefined : configureWorkflow(store.db, dataPath, port);
const activityIndexEnabled = process.env.OPC_ACTIVITY_INDEX === "1";
const {
  app,
  injectWebSocket,
  nudge,
  opportunities,
  sourceDiscovery,
  homeRooms,
  threeSystem,
  activityIndex,
  delegations,
  darkFactory,
  taskPlanning,
  company,
  taskTriage,
  botArbitrator,
  plannotatorBridge,
  repoEvolution,
  unifiedDispatch,
  herdrDirectDispatch,
  queueLoadFeeder,
  designStage,
  gtmDiscovery,
  interventionHub,
  close: closeApp,
} = createApp(store, {
  workflow,
  activityIndexEnabled,
  callbackBaseUrl: process.env.OPC_PUBLIC_URL?.trim() || `http://127.0.0.1:${port}`,
});

store.hooks = {
  onInbox: poke,
  onRoom: nudge,
};

// Return structured JSON 404 for unmatched /api routes before SPA static fallback.
const apiNotFound = (c: Context) =>
  c.json({ error: "not_found", message: "接口不存在" }, 404);
app.all("/api", apiNotFound);
app.all("/api/*", apiNotFound);

if (existsSync("web/dist")) {
  app.use("/*", serveStatic({ root: "./web/dist" }));
  app.get("*", serveStatic({ root: "./web/dist", path: "index.html" }));
}

if (demoEnabled) {
  store.ensureDemoCast();
  startDemo(store);
} else {
  store.stopDemoAgents();
}

const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  const storageLabel = isPgDatabase(store.db) ? `PostgreSQL (schema=${store.db.schema})` : `SQLite (${dataPath})`;
  console.log(
    `工位服务 http://127.0.0.1:${info.port} [storage=${storageLabel}, repoEvolution=${repoEvolution ? "enabled" : "disabled"}]`,
  );
});
injectWebSocket(server);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`收到 ${signal}，正在优雅关闭 OPC OS 服务...`);
  queueLoadFeeder.stop();
  try {
    company.kernel.stopAll();
  } catch (error) {
    console.error("停止微内核部门失败", error);
  }
  try {
    await closeApp();
  } catch (error) {
    console.error("关闭 PostgreSQL 连接池失败", error);
  }
  try {
    store.db.close();
  } catch {
    // ignore
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

// Start Micro-Kernel & 6 Functional Departments lifecycle
company.kernel.startAll();

const reaper = setInterval(() => store.reap(), 5000);
reaper.unref?.();

const syncRoomDiscussions = () => void homeRooms.tick().catch(error => console.error("房间回执核对", error));
setInterval(syncRoomDiscussions, 5000).unref();
syncRoomDiscussions();

const drainThreeSystemDistill = () => {
  if (!threeSystem.config.enabled) return;
  void threeSystem.distill.tick().catch((error) => console.error("三系统蒸馏重试队列", error));
};
setInterval(drainThreeSystemDistill, 15_000).unref();
setTimeout(drainThreeSystemDistill, 5_000).unref();

const reconcileDelegations = () => void delegations.tick().catch(error => console.error("委派回执核对", error));
setInterval(reconcileDelegations, 5000).unref();
reconcileDelegations();

const drainDarkFactory = () => {
  try { darkFactory.tickQueue(); }
  catch (error) { console.error("暗工厂队列调度", error); }
};
setInterval(drainDarkFactory, 3000).unref();

const patrolStaleTasks = () => {
  try { taskPlanning.runPatrol({ notifyZoom: true }); }
  catch (error) { console.error("后台巡检卫士", error); }
};
setInterval(patrolStaleTasks, 6 * 60 * 60 * 1000).unref();

// Dept 05 · Continuous Self-Healing Ops Watchdog (every 5 minutes)
const runOpsWatchdog = () => void company.ops.runWatchdogCycle().catch(error => console.error("运维自愈守护", error));
setInterval(runOpsWatchdog, 5 * 60 * 1000).unref();

// Dept 02 · Signal Collector runs on ProductDepartment's internal 15-minute timer via company.kernel.startAll()

// Dept 04 · Expiring Subscription Quota Harvester (every 15 minutes)
const harvestExpiringQuota = () => {
  try {
    if (!company.kernel.decisions.getPolicy().autoHarvestQuota) return;
    company.resources.harvestExpiringQuota({ windowHours: 6, minRemainingPct: 25 });
  } catch (error) {
    console.error("临期配额自动调度", error);
  }
};
setInterval(harvestExpiringQuota, 15 * 60 * 1000).unref();

// Layer 0 + 1 + 2 · Task Triage & Rolling Engine (every 30 minutes when enabled)
let triageCycleRunning = false;
const runScheduledTriageCycle = () => {
  if (triageCycleRunning) return;
  try {
    if (!taskTriage.getConfig().autoSweepEnabled) return;
    triageCycleRunning = true;
    void taskTriage
      .runRollingCycle()
      .catch((error) => console.error("任务审查漏斗轮动", error))
      .finally(() => {
        triageCycleRunning = false;
      });
  } catch (error) {
    triageCycleRunning = false;
    console.error("任务审查漏斗轮动", error);
  }
};
setInterval(runScheduledTriageCycle, 30 * 60 * 1000).unref();

// Bot Auto-Arbitrator (every 10 minutes when mode != 'off')
let arbitratorRunning = false;
const runScheduledBotArbitrator = () => {
  if (arbitratorRunning) return;
  try {
    if (botArbitrator.getPolicy().arbitrationMode === "off") return;
    arbitratorRunning = true;
    void botArbitrator
      .arbitratePending({ trigger: "scheduled" })
      .catch((error) => console.error("Bot 自动拍板巡检", error))
      .finally(() => {
        arbitratorRunning = false;
      });
  } catch (error) {
    arbitratorRunning = false;
    console.error("Bot 自动拍板巡检", error);
  }
};
setInterval(runScheduledBotArbitrator, 10 * 60 * 1000).unref();

// Plannotator Inbox Sync & Stale Auto-Reconciler (every 2 minutes when enabled)
let plannotatorSyncRunning = false;
const runScheduledPlannotatorSync = () => {
  if (plannotatorSyncRunning) return;
  try {
    const cfg = plannotatorBridge.getConfig();
    if (!cfg.enabled) return;
    plannotatorSyncRunning = true;
    void (async () => {
      await plannotatorBridge.syncReplies();
      await designStage.syncPlannotatorDesignReplies().catch(() => {});
      if (plannotatorBridge.getConfig().autoReconcileStale) {
        await plannotatorBridge.reconcileStaleItems({ dryRun: false });
      }
    })()
      .catch((error) => console.error("Plannotator 同步与过期收敛", error))
      .finally(() => {
        plannotatorSyncRunning = false;
      });
  } catch (error) {
    plannotatorSyncRunning = false;
    console.error("Plannotator 同步与过期收敛", error);
  }
};
setInterval(runScheduledPlannotatorSync, 2 * 60 * 1000).unref();

// Unified Evolution Autopilot & Multi-Repo Load-Balanced Scheduler (every 10 minutes when master switch enabled)
let autopilotTickRunning = false;
const runScheduledAutopilotTick = () => {
  if (autopilotTickRunning) return;
  try {
    if (!unifiedDispatch.getAutopilotConfig().enabled) return;
    autopilotTickRunning = true;
    void unifiedDispatch
      .runAutopilotTick({ triggeredBy: "scheduled" })
      .catch((error) => console.error("自动演化节拍器", error))
      .finally(() => {
        autopilotTickRunning = false;
      });
  } catch (error) {
    autopilotTickRunning = false;
    console.error("自动演化节拍器", error);
  }
};
setInterval(runScheduledAutopilotTick, 10 * 60 * 1000).unref();

// Demand-Side Discovery (@opc/gtm-agent on Ubuntu1 100.108.223.41:52334, every 15 minutes; silent when offline)
let gtmDiscoveryRunning = false;
const runScheduledGtmDiscovery = () => {
  if (gtmDiscoveryRunning) return;
  gtmDiscoveryRunning = true;
  void gtmDiscovery
    .pullFromGtmAgent()
    .catch((error) => console.error("GTM 需求雷达同步", error))
    .finally(() => {
      gtmDiscoveryRunning = false;
    });
};
setInterval(runScheduledGtmDiscovery, 15 * 60 * 1000).unref();
setTimeout(runScheduledGtmDiscovery, 5000).unref();

// Closed-loop Herdr direct-dispatch reconciler (detects landed commits/PRs/plan_ready every 25s)
let herdrReconcileRunning = false;
const runScheduledHerdrReconcile = () => {
  if (herdrReconcileRunning) return;
  herdrReconcileRunning = true;
  void herdrDirectDispatch
    .reconcileActiveDispatches()
    .catch((error) => console.error("Herdr 交付巡检回流", error))
    .finally(() => {
      herdrReconcileRunning = false;
    });
};
setInterval(runScheduledHerdrReconcile, 25 * 1000).unref();
setTimeout(runScheduledHerdrReconcile, 6000).unref();

// 统一干预中心：每 45 秒把 Plannotator hflow-deliver 回复销单，并幂等通知新增的人工待决。
let interventionSyncRunning = false;
const interventionTimer = setInterval(() => {
  if (interventionSyncRunning) return;
  interventionSyncRunning = true;
  void interventionHub
    .runScheduledTick()
    .catch((error) => console.error("干预中心 Plannotator 同步", error))
    .finally(() => {
      interventionSyncRunning = false;
    });
}, 45_000);
interventionTimer.unref?.();
interventionHub.bindBackgroundTimer(interventionTimer);

// Periodic per-machine concurrency queue drain safety loop (every 5s)
const runScheduledQueueDrain = () => {
  void herdrDirectDispatch
    .drainDispatchQueue()
    .catch((error) => console.error("并发队列出队巡检", error));
};
setInterval(runScheduledQueueDrain, 5000).unref();
setTimeout(runScheduledQueueDrain, 4000).unref();

// 定时负载补队列：开关/时段/阈值由 /api/opc/pipeline/queue-feeder 配置（默认关闭，OPC_QUEUE_FEEDER_ENABLED=1 可设初始开启）
queueLoadFeeder.start();

// Orca 研究待办启动播种只在非演示模式下显式启用（按 sourceRef 去重）。
if (!demoEnabled && process.env.OPC_SEED_ORCA_BACKLOG === "1") {
  try {
    const { created } = ensureOrcaResearchBacklogTasks(taskPlanning);
    if (created.length) console.log(`已种子化 Orca 研究待办 ${created.length} 项`);
  } catch (error) {
    console.error("Orca 研究待办种子化失败", error);
  }
}

if (activityIndexEnabled) {
  const refresh = () => void activityIndex.sync().catch(() => console.error("仓库索引暂未刷新"));
  refresh();
  setInterval(refresh, repositoryInterval).unref();
}

if (workflow) {
  const selectNext = () => {
    try { opportunities.tick(); }
    catch (error) { console.error("自动选题暂缓，下一轮重试", error); }
  };
  setInterval(selectNext, 5000).unref();
  selectNext();
  const dispatch = () => void workflow.service.tick().catch(error => console.error("工作流调度", error));
  setInterval(dispatch, 750).unref();
  dispatch();
}

if (sourceDiscovery) {
  const discover = () => void sourceDiscovery.scan().then(result => {
    if (result.opportunityId) console.log(`资料发现 ${result.status} ${result.opportunityId}${result.runId ? ` 工作流 ${result.runId}` : ""}`);
  }).catch(error => console.error("资料发现暂缓", error instanceof Error ? error.message : String(error)));
  setInterval(discover, 60 * 60_000).unref();
  discover();
}
