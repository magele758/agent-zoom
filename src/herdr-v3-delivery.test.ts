import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
  extractTaskPipelineMetadata,
  type DirectHerdrDispatchRecord,
} from "./execution-pipeline-types.ts";
import type {
  CentralTaskIngestResult,
  HflowDeliverySummary,
  HflowModelSlotStatus,
  HflowModelStackSnapshot,
  HflowV3RunProjection,
  UiVerifyGateSummary,
} from "./hflow-v3-fusion-types.ts";
import { DesignStageService } from "./server/design-stage.ts";
import {
  ExecutionPipelineService,
  registerExecutionPipelineRoutes,
} from "./server/execution-pipeline.ts";
import {
  HerdrDirectDispatchService,
  buildHerdrTaskPrompt,
  detectTerminalScreenOutcome,
  extractPendingCloseoutRunId,
  registerHerdrDirectDispatchRoutes,
  type DirectExecFn,
} from "./server/herdr-direct-dispatch.ts";
import { closeHerdrTerminalAndTab } from "./server/herdr-tab-cleanup.ts";
import { readHerdrWorkspaces } from "./server/herdr-workspaces.ts";
import { HflowV3LedgerService, type ResolveRunForTaskInput } from "./server/hflow-v3-ledger.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";

function makeTempStore(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "opc-v3-delivery-test-"));
  const store = openStore(join(dir, "test.db"));
  const taskPlanning = new TaskPlanningStore(store.db);
  t.after(() => {
    try {
      store.db.close();
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, db: store.db, taskPlanning };
}

function makeTempRepo(t: test.TestContext): { repoDir: string; baseSha: string } {
  const repoDir = mkdtempSync(join(tmpdir(), "opc-v3-repo-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@opc.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "OPC Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, baseSha };
}

function makeFakeLedger(overrides: {
  resolveRunForTask?: (input: ResolveRunForTaskInput) => string | null;
  readRunSummary?: (runId: string) => HflowV3RunProjection | null;
  readLatestDeliveryForRun?: (runId: string) => HflowDeliverySummary | null;
  readUiVerifyForRun?: (runId: string) => UiVerifyGateSummary | null;
  readModelStackSnapshot?: (forceRefresh?: boolean) => Promise<HflowModelStackSnapshot>;
  pickSlotForCli?: (cli: string, stack: HflowModelStackSnapshot) => HflowModelSlotStatus | null;
}): HflowV3LedgerService {
  const base = new HflowV3LedgerService();
  if (overrides.resolveRunForTask) base.resolveRunForTask = overrides.resolveRunForTask;
  if (overrides.readRunSummary) base.readRunSummary = overrides.readRunSummary;
  if (overrides.readLatestDeliveryForRun) base.readLatestDeliveryForRun = overrides.readLatestDeliveryForRun;
  if (overrides.readUiVerifyForRun) base.readUiVerifyForRun = overrides.readUiVerifyForRun;
  if (overrides.readModelStackSnapshot) base.readModelStackSnapshot = overrides.readModelStackSnapshot;
  if (overrides.pickSlotForCli) base.pickSlotForCli = overrides.pickSlotForCli;
  return base;
}

function makeHonoApp() {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: err.code, message: err.message }, err.status as 400);
    }
    return c.json({ error: "internal", message: err instanceof Error ? err.message : String(err) }, 500);
  });
  const requireUser = (c: { req: { header: (k: string) => string | undefined } }) => {
    if (c.req.header("x-test-user") !== "founder") {
      throw new ApiError(401, "auth", "unauthenticated");
    }
    return { id: "u1", name: "founder" };
  };
  return { app, requireUser };
}

test("Design approveDesign advances designing task to working without 409 and preserves design metadata", async (t) => {
  const { db, taskPlanning } = makeTempStore(t);
  const { repoDir } = makeTempRepo(t);
  const launched: string[] = [];

  let pipelineRef: ExecutionPipelineService | null = null;
  const designStage = new DesignStageService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    onApprovedToWorking: async (taskId) => {
      await pipelineRef?.advanceFromTodo(taskId, { targetStage: "working" });
    },
  });

  const pipeline = new ExecutionPipelineService({
    db,
    taskPlanning,
    resolveRepoPath: () => repoDir,
    startDesign: async (taskId) => designStage.startDesign(taskId),
    launchWorking: async (taskId) => {
      launched.push(taskId);
    },
  });
  pipelineRef = pipeline;

  const admitted = await pipeline.admitTask({
    project: "demo-app",
    title: "重构全链路架构并升级多端协议",
    description: "跨模块架构升级",
    originSource: "intake_chat",
    complexity: "complex",
    autoAdvance: true,
  });
  assert.equal(admitted.stage, "design");
  assert.equal(admitted.task.status, "designing");

  // Non-working advance from designing still rejects with 409
  await assert.rejects(
    () => pipeline.advanceFromTodo(admitted.task.id, { targetStage: "design" }),
    (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "pipeline_stage",
  );

  // Approving design triggers onApprovedToWorking -> advanceFromTodo({ targetStage: "working" }) cleanly!
  const approved = await designStage.approveDesign(admitted.task.id, { summary: "方案确认完毕" });
  assert.equal(approved.advancedToWorking, true);
  assert.equal(approved.task.status, "in_progress");
  assert.deepEqual(launched, [admitted.task.id]);

  const pipeMeta = extractTaskPipelineMetadata(approved.task.metadata, approved.task.sourceRef);
  assert.equal(pipeMeta.design?.status, "approved");

  // Already in_progress task still rejects with 409
  await assert.rejects(
    () => pipeline.advanceFromTodo(admitted.task.id, { targetStage: "working" }),
    (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "pipeline_stage",
  );
});

test("readHerdrWorkspaces extracts childWorkers/rawStatus/hidden and anti-kill guard protects running hidden hf-* workers", async (t) => {
  const { taskPlanning } = makeTempStore(t);
  const { repoDir } = makeTempRepo(t);
  const task = taskPlanning.createTask({
    project: "demo-app",
    title: "并行拆分任务防误杀验证",
    description: "测试隐藏子终端运行时防误杀和关闭清理",
    verifyCommand: "npm test",
  });

  let childState: "live" | "exited" = "live";
  let outerTabPanes: Array<{ terminal: string }> = [];
  const calls: Array<{ file: string; args: string[] }> = [];
  let launchedTerminal = "";
  let launchedTabId = "";
  let capturedCallbackToken = "";

  const execFn: DirectExecFn = async (file, args) => {
    calls.push({ file, args });
    if (file === "git") {
      const stdout = execFileSync("git", args, { encoding: "utf8" });
      return { stdout, stderr: "" };
    }
    if (args[0] === "machine" && args[1] === "ls") {
      return { stdout: JSON.stringify({ machines: [] }), stderr: "" };
    }
    if (args[0] === "run") {
      const nameIdx = args.indexOf("--name");
      launchedTerminal = args[nameIdx + 1] ?? "opc-main";
      const tabLabel = args.find((a) => a.startsWith("herdr.tab=")) ?? "";
      launchedTabId = tabLabel.slice("herdr.tab=".length);
      const dashDash = args.lastIndexOf("--");
      capturedCallbackToken = args[dashDash + 8] ?? "";
      outerTabPanes = [{ terminal: launchedTerminal }, { terminal: "hf-split-1" }];
      return { stdout: JSON.stringify({ address: launchedTerminal }), stderr: "" };
    }
    if (args[0] === "ls" && args[1] === "--json") {
      return {
        stdout: JSON.stringify({
          terminals: [
            {
              address: launchedTerminal,
              name: launchedTerminal,
              state: "live",
              status: { state: "idle" },
              labels: { "opc.task": task.id, "herdr.tab": launchedTabId },
            },
            {
              address: "hf-hidden-1",
              name: "hf-hidden-1",
              parent: launchedTerminal,
              state: childState,
              status: { state: childState === "live" ? "working" : "idle" },
              labels: { "hflow.run": "run-hidden999", "hflow.attempt": "att-1" },
            },
            {
              address: "hf-split-1",
              name: "hf-split-1",
              parent: launchedTerminal,
              state: childState,
              status: "working",
              labels: { "hflow.run": "run-hidden999", "hflow.attempt": "att-2" },
            },
          ],
        }),
        stderr: "",
      };
    }
    if (args[0] === "ls") {
      return {
        stdout: JSON.stringify({
          spaces: [{ id: "sp1", name: "OPC", tabs: [{ id: launchedTabId, terminals: outerTabPanes }] }],
        }),
        stderr: "",
      };
    }
    if (args[0] === "get" && args[1] === "--json") {
      // Outer controller is idle while child workers are still running!
      return { stdout: JSON.stringify({ state: "live", status: { state: "idle" }, exit_code: null }), stderr: "" };
    }
    if (args[0] === "read") {
      return {
        stdout: "已生成 hflow closeout --run run-hidden999 计划 (status: plan_ready, plan_only: true)\n❯ ",
        stderr: "",
      };
    }
    return { stdout: "{}", stderr: "" };
  };

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    execFn,
    whichFn: (cmd) => (cmd === "claude" ? "/usr/local/bin/claude" : null),
    hcBin: "hc",
    herdrAppBin: "herdr-app",
    hflowBin: "hflow",
  });

  const { dispatch } = await service.dispatchTask(task.id, { executorId: "agent:claude" });

  // 1) Verify readHerdrWorkspaces extracts rawStatus, hidden, childWorkers, activeRunId
  const lookup = await readHerdrWorkspaces(execFn, "herdr-app", "hc", {});
  const presence = lookup(task.id, dispatch);
  assert.equal(presence.rawStatus, "idle");
  assert.equal(presence.hidden, false);
  assert.equal(presence.activeRunId, "run-hidden999");
  assert.equal(presence.childWorkers?.length, 2);
  const hiddenWorker = presence.childWorkers?.find((w) => w.address === "hf-hidden-1");
  const splitWorker = presence.childWorkers?.find((w) => w.address === "hf-split-1");
  assert.equal(hiddenWorker?.hidden, true);
  assert.equal(hiddenWorker?.state, "live");
  assert.equal(splitWorker?.hidden, false);

  // 2) Anti-kill guard: outer terminal is idle + screen shows plan_ready, yet live child workers prevent premature awaiting_closeout / autoFinished / tab close
  const live = await service.readLiveStatus(task.id, { allowAutoFinish: true, allowAutoFallbackApply: true });
  assert.equal(live.status, "running");
  assert.equal(live.autoFinished, false);
  assert.equal(live.delivery?.state, "in_progress");
  assert.equal(live.delivery?.activeRunId, "run-hidden999");
  assert.equal(calls.some((c) => c.args[0] === "kill" || (c.args[0] === "do" && c.args[1] === "tab.close")), false);
  assert.equal(calls.some((c) => c.file === "hflow"), false);

  // Also process_exited callback while child workers are still live MUST keep status running (never mark done)
  assert.ok(capturedCallbackToken);
  await service.handleCallback(task.id, capturedCallbackToken, { event: "process_exited", exitCode: 0 });
  const afterExit = extractTaskPipelineMetadata(taskPlanning.getTask(task.id).metadata).directDispatch;
  assert.equal(afterExit?.status, "running");

  // 3) Cleanup kills both hidden and split child workers (hc kill + hc rm) AND safely closes the --view split tab!
  const closed = await service.closeTaskHerdrTab(task.id, { force: true });
  assert.equal(closed.killedTerminal, true);
  assert.equal(closed.closedTab, true);
  assert.deepEqual(closed.killedChildTerminals?.sort(), ["hf-hidden-1", "hf-split-1"]);
  assert.ok(calls.some((c) => c.args[0] === "kill" && c.args[1] === "hf-hidden-1"));
  assert.ok(calls.some((c) => c.args[0] === "rm" && c.args[1] === "hf-hidden-1"));
  assert.ok(calls.some((c) => c.args[0] === "kill" && c.args[1] === "hf-split-1"));
  assert.ok(calls.some((c) => c.args[0] === "do" && c.args[1] === "tab.close" && c.args[3] === launchedTabId));

  // 4) Safety guard: closeHerdrTerminalAndTab NEVER closes a tab that contains an unrelated user terminal
  const sharedTabCalls: string[][] = [];
  const sharedRes = await closeHerdrTerminalAndTab({
    execFn: async (_file, args) => {
      sharedTabCalls.push(args);
      if (args[0] === "ls") {
        return {
          stdout: JSON.stringify({
            spaces: [
              {
                id: "sp1",
                tabs: [
                  {
                    id: "tb-shared-1",
                    terminals: [
                      { terminal: "opc-main" },
                      { terminal: "hf-split-1" },
                      { terminal: "user-unrelated-shell" },
                    ],
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    },
    hcBin: "hc",
    herdrAppBin: "herdr-app",
    env: {},
    terminal: "opc-main",
    tabId: "tb-shared-1",
    childTerminals: ["hf-split-1", "hf-hidden-1"],
  });
  assert.equal(sharedRes.killedTerminal, true);
  assert.equal(sharedRes.closedTab, false);
  assert.equal(sharedTabCalls.some((a) => a[0] === "do" && a[1] === "tab.close"), false);
  childState = "exited";
  assert.equal(childState, "exited");
});

test("readLiveStatus blocks auto-merge on needs_human and ui_visual P0, and applyCloseout uses hflow deliver + persists failure before throwing", async (t) => {
  const { taskPlanning } = makeTempStore(t);
  const { repoDir } = makeTempRepo(t);
  const task = taskPlanning.createTask({
    project: "demo-app",
    title: "自主交付与 UI 视觉终验闭环",
    description: "测试 needs_human、ui_visual P0 拦截、deliver --approve 及失败持久化",
    verifyCommand: "true",
  });

  let ledgerDelivery: HflowDeliverySummary | null = {
    deliveryId: "del-human-1",
    runId: "run-v3deliv01",
    repoPath: repoDir,
    subjectSha: "1111111111111111111111111111111111111111",
    autonomy: "judge",
    target: "pr_auto_merge",
    targetBranch: "main",
    status: "needs_human",
    decision: "escalate",
    confidence: 0.4,
    judgeRunner: "codex",
    rulePack: null,
    prUrl: null,
    commitSha: null,
    summary: "Release Judge 存在分歧，请人工拍板",
    inboxNotified: true,
    inboxMessageId: "msg-1",
    escalation: {
      prompt: "是否批准合入？",
      reasons: ["judge_disagreement"],
      options: [{ label: "批准交付" }],
    },
    updatedAt: new Date().toISOString(),
  };
  let ledgerUiVerify: UiVerifyGateSummary | null = null;

  const ledger = makeFakeLedger({
    resolveRunForTask: () => "run-v3deliv01",
    readRunSummary: () => ({
      runId: "run-v3deliv01",
      requestId: null,
      taskId: task.id,
      repoPath: repoDir,
      baseSha: "0000000",
      resolvedMode: "decompose",
      status: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attempts: [],
      verdicts: [],
      uiVerify: ledgerUiVerify,
      delivery: ledgerDelivery,
      nextCheckpoints: [],
      raceWinner: null,
    }),
    readLatestDeliveryForRun: () => ledgerDelivery,
    readUiVerifyForRun: () => ledgerUiVerify,
  });

  const hflowCalls: string[][] = [];
  let hflowBehavior: "ui_blocked_err" | "deliver_ok" | "waive_ok" = "ui_blocked_err";

  const execFn: DirectExecFn = async (file, args) => {
    if (file === "git") {
      return { stdout: execFileSync("git", args, { encoding: "utf8" }), stderr: "" };
    }
    if (file === "/bin/zsh" || file === "/bin/sh") {
      return { stdout: "verify ok", stderr: "" };
    }
    if (file === "hflow") {
      hflowCalls.push(args);
      if (args[2] === "ui-verify" && args[3] === "waive") {
        ledgerUiVerify = {
          state: "waived",
          blocked: false,
          verdictId: "v-ui-1",
          subjectSha: "1111111",
          p0Count: 1,
          p1Count: 0,
          videoPath: "/tmp/demo.mp4",
          videoAvailable: true,
          durationMs: 4200,
          manifestId: "man-1",
          waivedBy: "founder",
          waiveReason: "已知测试环境字体差异，人工放行",
          reason: "已人工放行",
          findings: [],
        };
        return {
          stdout: JSON.stringify({
            ok: true,
            ui_verify: {
              state: "waived",
              blocked: false,
              verdict_id: "v-ui-1",
              waive_reason: "已知测试环境字体差异，人工放行",
            },
          }),
          stderr: "",
        };
      }
      if (hflowBehavior === "ui_blocked_err") {
        const err = new Error("Command failed with exit code 2") as Error & { stdout?: string; stderr?: string };
        err.stdout = JSON.stringify({
          ok: false,
          code: "ui_verify_blocked",
          summary: "首页 CTA 按钮被弹窗遮挡（P0）",
          ui_verify: {
            state: "blocked",
            blocked: true,
            verdict_id: "v-ui-1",
            p0_count: 1,
            p1_count: 0,
            video_path: "/tmp/demo.mp4",
            video_available: true,
            reason: "首页 CTA 按钮被弹窗遮挡（P0）",
            findings: [{ severity: "p0", summary: "CTA 被遮挡", timestamp_sec: 2.5 }],
          },
        });
        err.stderr = "";
        throw err;
      }
      ledgerDelivery = ledgerDelivery ? { ...ledgerDelivery, status: "delivered" } : null;
      return {
        stdout: JSON.stringify({ ok: true, status: "delivered", summary: "delivered cleanly" }),
        stderr: "",
      };
    }
    if (args[0] === "machine" && args[1] === "ls") return { stdout: "{}", stderr: "" };
    if (args[0] === "run") return { stdout: JSON.stringify({ address: "opc-v3" }), stderr: "" };
    if (args[0] === "get") return { stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
    if (args[0] === "read") return { stdout: "DELIVERY [needs_human]\nhflow deliver --run run-v3deliv01 --approve\n❯ ", stderr: "" };
    if (args[0] === "ls") return { stdout: JSON.stringify({ spaces: [], terminals: [] }), stderr: "" };
    return { stdout: "", stderr: "" };
  };

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    ledger,
    execFn,
    whichFn: (cmd) => (cmd === "claude" ? "/usr/local/bin/claude" : null),
    hcBin: "hc",
    herdrAppBin: "herdr-app",
    hflowBin: "hflow",
  });

  await service.dispatchTask(task.id, { executorId: "agent:claude" });

  // 1) needs_human blocks auto-fallback merge and records deliveryEngine
  const humanLive = await service.readLiveStatus(task.id, { allowAutoFinish: true, allowAutoFallbackApply: true });
  assert.equal(humanLive.delivery?.state, "awaiting_closeout");
  assert.equal(humanLive.delivery?.phase, "needs_human");
  assert.equal(humanLive.delivery?.activeRunId, "run-v3deliv01");
  assert.equal(humanLive.delivery?.deliveryEngine?.status, "needs_human");
  assert.equal(humanLive.autoFinished, false);
  assert.equal(hflowCalls.length, 0);

  // 2) ui_visual P0 blocks auto-merge and sets verify_failed / ui_blocked
  ledgerDelivery = null;
  ledgerUiVerify = {
    state: "blocked",
    blocked: true,
    verdictId: "v-ui-1",
    subjectSha: "1111111",
    p0Count: 1,
    p1Count: 0,
    videoPath: "/tmp/demo.mp4",
    videoAvailable: true,
    durationMs: 4200,
    manifestId: "man-1",
    reason: "首页 CTA 按钮被弹窗遮挡（P0）",
    findings: [{ severity: "p0", summary: "CTA 被遮挡", timestampSec: 2.5 }],
  };
  const uiLive = await service.readLiveStatus(task.id, { allowAutoFinish: true, allowAutoFallbackApply: true });
  assert.equal(uiLive.delivery?.state, "verify_failed");
  assert.equal(uiLive.delivery?.phase, "ui_blocked");
  assert.equal(uiLive.delivery?.uiVerify?.blocked, true);
  assert.equal(uiLive.delivery?.uiVerify?.p0Count, 1);
  assert.equal(uiLive.autoFinished, false);
  assert.equal(hflowCalls.length, 0);

  // 3) applyCloseout invokes hflow deliver --approve, and when hflow fails with UI blocked JSON, persists ui_blocked BEFORE throwing
  await assert.rejects(
    () => service.applyCloseout(task.id, { approveDeliver: true }),
    (err: unknown) => err instanceof ApiError && err.code === "ui_verify_blocked",
  );
  assert.deepEqual(hflowCalls[0], [
    "-C",
    repoDir,
    "deliver",
    "--run",
    "run-v3deliv01",
    "--approve",
    "--no-inbox",
    "--json",
  ]);
  const persistedAfterFail = extractTaskPipelineMetadata(taskPlanning.getTask(task.id).metadata).directDispatch;
  assert.equal(persistedAfterFail?.delivery?.state, "verify_failed");
  assert.equal(persistedAfterFail?.delivery?.phase, "ui_blocked");
  assert.equal(persistedAfterFail?.delivery?.uiVerify?.p0Count, 1);

  // 4) POST /api/opc/pipeline/tasks/:id/waive-ui-verify route validates auth & reason, runs hflow ui-verify waive, and persists waived state
  const { app, requireUser } = makeHonoApp();
  registerHerdrDirectDispatchRoutes(app, service, requireUser);

  const unauthRes = await app.request(`/api/opc/pipeline/tasks/${task.id}/waive-ui-verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "ok" }),
  });
  assert.equal(unauthRes.status, 401);

  const emptyReasonRes = await app.request(`/api/opc/pipeline/tasks/${task.id}/waive-ui-verify`, {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({ reason: "   " }),
  });
  assert.equal(emptyReasonRes.status, 400);

  const waiveRes = await app.request(`/api/opc/pipeline/tasks/${task.id}/waive-ui-verify`, {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({ reason: "已知测试环境字体差异，人工放行" }),
  });
  assert.equal(waiveRes.status, 200);
  const waiveBody = (await waiveRes.json()) as {
    ok: true;
    runId: string;
    uiVerify: UiVerifyGateSummary;
    delivery: { state: string; phase: string };
  };
  assert.equal(waiveBody.runId, "run-v3deliv01");
  assert.equal(waiveBody.uiVerify.state, "waived");
  assert.equal(waiveBody.uiVerify.blocked, false);
  assert.equal(waiveBody.delivery.state, "awaiting_closeout");
  assert.equal(waiveBody.delivery.phase, "ui_waived");
  assert.deepEqual(hflowCalls[1], [
    "-C",
    repoDir,
    "ui-verify",
    "waive",
    "--run",
    "run-v3deliv01",
    "--reason",
    "已知测试环境字体差异，人工放行",
    "--json",
  ]);

  // 5) After waiving, applyCloseout via HTTP with resumeDeliveryId runs `hflow deliver --run ... --resume del-human-1 --no-inbox --json` and lands to finish!
  hflowBehavior = "deliver_ok";
  const deliverRes = await app.request(`/api/opc/pipeline/tasks/${task.id}/apply-closeout`, {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({ resumeDeliveryId: "del-human-1" }),
  });
  assert.equal(deliverRes.status, 200);
  const deliverBody = (await deliverRes.json()) as { ok: true; stage: string; usedRunId: string };
  assert.equal(deliverBody.stage, "finish");
  assert.equal(deliverBody.usedRunId, "run-v3deliv01");
  assert.deepEqual(hflowCalls[2], [
    "-C",
    repoDir,
    "deliver",
    "--run",
    "run-v3deliv01",
    "--resume",
    "del-human-1",
    "--no-inbox",
    "--json",
  ]);
});

test("scanExecutors enriches model stack slots, skips blocked executors in auto selection, and v3 screen/prompt parsers behave accurately", async (t) => {
  const { taskPlanning } = makeTempStore(t);
  const { repoDir } = makeTempRepo(t);
  const slots: Record<string, HflowModelSlotStatus> = {
    claude: {
      slot: "claude-high",
      cli: "claude",
      tier: "high",
      effectiveModel: "claude-opus-4",
      modelFamily: "anthropic",
      quotaBucket: "anthropic",
      pinned: true,
      reliability: 0.4,
      sampleCount: 10,
      degraded: true,
      healthStatus: "blocked",
      failureDomain: "quota_exhausted",
      retryAfter: 600,
      reason: "quota_exhausted",
      extraArgs: [],
    },
    agy: {
      slot: "agy-mid",
      cli: "agy",
      tier: "mid",
      effectiveModel: "gemini-3-pro",
      modelFamily: "google",
      quotaBucket: "google",
      pinned: false,
      reliability: 0.98,
      sampleCount: 30,
      degraded: false,
      healthStatus: "healthy",
      failureDomain: null,
      retryAfter: null,
      reason: null,
      extraArgs: ["--model", "gemini-3-pro"],
    },
  };
  const ledger = makeFakeLedger({
    readModelStackSnapshot: async () => ({
      catalogPresent: true,
      catalogUpdatedAt: new Date().toISOString(),
      slots: Object.values(slots),
      disabledSlots: [],
      gitHubHost: "ubuntu1",
      defaultMaxConcurrent: 16,
      machineConcurrency: {},
      fetchedAt: new Date().toISOString(),
    }),
    pickSlotForCli: (cli) => slots[cli] ?? null,
  });

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    ledger,
    execFn: async (_file, args) => {
      if (args[0] === "machine") return { stdout: "{}", stderr: "" };
      if (args[0] === "run") return { stdout: JSON.stringify({ address: "opc-agy" }), stderr: "" };
      return { stdout: "{}", stderr: "" };
    },
    whichFn: (cmd) => (cmd === "claude" || cmd === "agy" ? `/usr/local/bin/${cmd}` : null),
    hcBin: "hc",
    herdrAppBin: "herdr-app",
  });

  const scan = await service.scanExecutors(true);
  const claudeOpt = scan.executors.find((e) => e.id === "agent:claude");
  const agyOpt = scan.executors.find((e) => e.id === "agent:agy");
  assert.equal(claudeOpt?.healthStatus, "blocked");
  assert.equal(claudeOpt?.blockedReason, "quota_exhausted");
  assert.equal(agyOpt?.slot, "agy-mid");
  assert.equal(agyOpt?.modelId, "gemini-3-pro");
  assert.deepEqual(agyOpt?.extraArgs, ["--model", "gemini-3-pro"]);
  // Auto default skips blocked claude and picks healthy agy
  assert.equal(scan.defaultExecutorId, "agent:agy");

  const task = taskPlanning.createTask({ project: "demo", title: "auto executor test" });
  const dispatched = await service.dispatchTask(task.id, { executorId: "auto" });
  assert.equal(dispatched.dispatch.executorId, "agent:agy");

  // Prompt v3 guidance checks
  const prompt = buildHerdrTaskPrompt(task, repoDir, {}, null, { closeoutMode: "auto_merge" });
  assert.match(prompt, new RegExp(`"task_id": "${task.id}"`));
  assert.match(prompt, /"event":"started","runId":"<run_id>"/);
  assert.match(prompt, /hflow deliver --run "\$R"/);

  const manualPrompt = buildHerdrTaskPrompt(task, repoDir, { closeout: "plan_only" }, null, null);
  assert.match(manualPrompt, /hflow deliver --run "\$R" --plan/);

  // Screen detection checks
  assert.equal(
    extractPendingCloseoutRunId("DELIVERY [needs_human]\nRun: hflow deliver --run run-abc_99 --approve"),
    "run-abc_99",
  );
  assert.equal(
    extractPendingCloseoutRunId("DELIVERY [pending]\nhflow deliver --run run-pend_1"),
    "run-pend_1",
  );
  assert.equal(extractPendingCloseoutRunId("DELIVERY [delivered]\nhflow deliver --run run-done_1"), null);

  const needsHumanOutcome = detectTerminalScreenOutcome("已自动合并旧分支\nDELIVERY [needs_human] 等待审批");
  assert.equal(needsHumanOutcome.kind, "blocked");

  const uiBlockedOutcome = detectTerminalScreenOutcome("UI VERIFY BLOCKED: P0 overlap on header");
  assert.equal(uiBlockedOutcome.kind, "failed");
});

test("POST /api/opc/pipeline/central-intake supports idempotent dedupe, metadata persistence, autoStart, and getConcurrencySnapshot merges hflow workers", async (t) => {
  const { db, taskPlanning } = makeTempStore(t);
  const launched: string[] = [];
  const pipeline = new ExecutionPipelineService({
    db,
    taskPlanning,
    getActiveHflowWorkersByHost: () => ({ mac: 4, "4090": 3, "h20-direct": 2 }),
    launchWorking: async (taskId) => {
      launched.push(taskId);
    },
  });

  // 1) Concurrency snapshot merges activeDirectCount and activeHflowWorkerCount with Math.max
  const directTask = taskPlanning.createTask({
    project: "demo",
    title: "existing direct task",
    status: "in_progress",
    metadata: {
      pipeline: {
        directDispatch: {
          channel: "herdr_coding_agent",
          executorId: "agent:claude",
          executorName: "Claude",
          repoPath: "/tmp/demo",
          queueHost: "local",
          status: "running",
          dispatchedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } satisfies DirectHerdrDispatchRecord,
      },
    },
  });
  assert.ok(directTask.id);
  const snap = pipeline.getConcurrencySnapshot(["Win4090", "H20"]);
  const localSlot = snap.machines.find((m) => m.machine === "local");
  const winSlot = snap.machines.find((m) => m.machine === "Win4090");
  const h20Slot = snap.machines.find((m) => m.machine === "H20");
  assert.equal(localSlot?.activeDirectCount, 1);
  assert.equal(localSlot?.activeHflowWorkerCount, 4);
  assert.equal(localSlot?.activeCount, 4);
  assert.equal(winSlot?.activeHflowWorkerCount, 3);
  assert.equal(winSlot?.activeCount, 3);
  assert.equal(h20Slot?.activeHflowWorkerCount, 2);
  assert.equal(snap.totalActive, 9);

  // 2) POST /api/opc/pipeline/central-intake route (with submitToken & cookie auth)
  const submitToken = "opc-central-intake-test-token-1234567890";
  const { app, requireUser } = makeHonoApp();
  registerExecutionPipelineRoutes(app, pipeline, requireUser, submitToken);

  const unauth = await app.request("/api/opc/pipeline/central-intake", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ externalRef: "g-1", title: "Test" }),
  });
  assert.equal(unauth.status, 401);

  const invalid = await app.request("/api/opc/pipeline/central-intake", {
    method: "POST",
    headers: { authorization: `Bearer ${submitToken}`, "content-type": "application/json" },
    body: JSON.stringify({ externalRef: "", title: "" }),
  });
  assert.equal(invalid.status, 400);

  // Create + autoStart=true on non-complex task
  const payload = {
    externalRef: "home-goal-42",
    title: "修复登录页样式抖动",
    description: "优化 CSS 过渡",
    project: "demo-web",
    repoPath: "/tmp/demo-web",
    verifyCommand: "npm test",
    priority: "P0",
    complexity: "simple",
    requesterBotId: "bot-pm",
    sessionId: "sess-101",
    goalId: "goal-42",
    callbackUrl: "http://127.0.0.1:4300/cb",
    autoQueue: true,
    autoStart: true,
  };
  const firstRes = await app.request("/api/opc/pipeline/central-intake", {
    method: "POST",
    headers: { authorization: `Bearer ${submitToken}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(firstRes.status, 201);
  const first = (await firstRes.json()) as CentralTaskIngestResult;
  assert.equal(first.ok, true);
  assert.equal(first.deduplicated, false);
  assert.equal(first.started, true);
  assert.equal(first.stage, "working");
  assert.equal(first.externalRef, "home-goal-42");
  assert.deepEqual(launched, [first.taskId]);

  const createdTask = taskPlanning.getTask(first.taskId);
  assert.equal(createdTask.sourceRef, "agent-home:home-goal-42");
  const centralMeta = (createdTask.metadata as Record<string, unknown>).centralIntake as Record<string, unknown>;
  assert.equal(centralMeta.requesterBotId, "bot-pm");
  assert.equal(centralMeta.sessionId, "sess-101");
  assert.equal(centralMeta.goalId, "goal-42");
  assert.equal(centralMeta.callbackUrl, "http://127.0.0.1:4300/cb");
  assert.equal(centralMeta.autoQueue, true);
  assert.equal(centralMeta.repoPath, "/tmp/demo-web");

  // Idempotent dedupe on duplicate externalRef -> HTTP 200, deduplicated: true, same taskId, no re-launch
  const dupRes = await app.request("/api/opc/pipeline/central-intake", {
    method: "POST",
    headers: { authorization: `Bearer ${submitToken}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(dupRes.status, 200);
  const dup = (await dupRes.json()) as CentralTaskIngestResult;
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.taskId, first.taskId);
  assert.equal(launched.length, 1);

  // autoStart=true on complex task stays in todo (must go through Design first)
  const complexRes = await app.request("/api/opc/pipeline/central-intake", {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({
      externalRef: "home-goal-complex",
      title: "重构底层分布式调度架构",
      project: "demo-web",
      complexity: "complex",
      autoQueue: true,
      autoStart: true,
    }),
  });
  assert.equal(complexRes.status, 201);
  const complexBody = (await complexRes.json()) as CentralTaskIngestResult;
  assert.equal(complexBody.started, false);
  assert.equal(complexBody.stage, "todo");
  assert.equal(complexBody.queued, true);
  assert.equal(launched.length, 1);
});

test("scripts/hflow-v2/build_hflow_v2.py defaults to hflow-v2-legacy and requires --overwrite-v3-bin", () => {
  const src = readFileSync(join(process.cwd(), "scripts/hflow-v2/build_hflow_v2.py"), "utf8");
  assert.match(src, /hflow-v2-legacy/);
  assert.match(src, /--overwrite-v3-bin/);
});
