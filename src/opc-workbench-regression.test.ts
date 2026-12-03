/**
 * End-to-end regression guardrails for the OPC OS Unified Execution Workbench
 * (F1 Kanban + F2 Orca-style Async Intake + F3 Content-Relevance Repo Matcher +
 * F4 Herdr Space Routing, Receipt Reconciliation & Automatic Tab Cleanup).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { directVerifyCommand, extractTaskPipelineMetadata, resolveCloseoutRules, type DirectDispatchDeliveryInfo, type IntakeSessionView } from "./execution-pipeline-types.ts";
import { closeoutReview } from "../web/src/closeout-review.ts";
import { readRepoRecommendation, repoRecognitionMessage, repoRecommendationPatch } from "../web/src/repo-recognition.ts";
import { ExecutionPipelineService, registerExecutionPipelineRoutes } from "./server/execution-pipeline.ts";
import { createApp } from "./server/http.ts";
import { HflowBridgeService, type HflowBridgeDeps } from "./server/hflow-bridge.ts";
import { classifyPpengCapabilityEvidence } from "./server/ppeng-eval-gate.ts";
import { ORCA_RESEARCH_BACKLOG_SPECS } from "./server/orca-research-backlog.ts";
import {
  HerdrDirectDispatchService,
  detectTerminalScreenOutcome,
  detectWorkspaceTrustPrompt,
  extractHcStatusState,
  isTerminalIdleOrDone,
  type DirectExecFn,
} from "./server/herdr-direct-dispatch.ts";
import { resolveProjectHerdrSpace } from "./server/herdr-space-router.ts";
import { IntakeAgentService, registerIntakeRoutes, type IntakeProvider } from "./server/intake-agent.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";
import { TaskRepoMatcher } from "./server/task-repo-matcher.ts";

function initGitRepo(dir: string, remoteUrl?: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@opc.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "OPC Test"], { cwd: dir });
  if (remoteUrl) {
    execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  }
  writeFileSync(join(dir, "README.md"), "# Seed\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: dir });
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "opc-wb-reg-"));
  const store = openStore(join(dir, "test.db"));
  const board = new TaskPlanningStore(store.db);
  return {
    dir,
    store,
    board,
    cleanup() {
      try { store.db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("F4: closeout explains the reported failure and the actual verify, merge or PR action", () => {
  const failed: DirectDispatchDeliveryInfo = {
    state: "verify_failed", checkedAt: "", dirtyFiles: ["changed.ts"], commitSha: "abc1234",
    summary: "回放单测通过。目标 main 的 typecheck 失败，缺失模块。保留工作树。",
  };
  const repo = { protectedRepo: true, autoPush: true, closeoutMode: "inherit" as const };
  const policy = resolveCloseoutRules(undefined, repo);
  assert.equal(policy.protectedRepo, true);
  assert.equal(resolveCloseoutRules(undefined, repo, "auto_merge").protectedRepo, false);
  const cmd = directVerifyCommand(" npm test ", "npm run other", "npm run repo");
  assert.equal(cmd, "npm test");
  assert.equal(directVerifyCommand("", "", "npm run repo"), "npm run repo");
  const pr = closeoutReview(failed, cmd, policy.protectedRepo, "main");
  assert.equal(pr?.action, "重新验收并创建 PR");
  assert.match(pr!.destination, /等待人工合入/);
  assert.equal(pr?.reason, "目标 main 的 typecheck 失败，缺失模块。");
  const audit = closeoutReview({ ...failed, auditVerdict: "FAIL" }, "", false, "release");
  assert.match(audit!.headline, /审计未通过/);
  assert.equal(audit?.action, "直接提交并合并");
  assert.match(audit!.destination, /release/);
  assert.equal(closeoutReview({ ...failed, state: "awaiting_closeout" }, cmd, false, "main")?.action, "验收并合并");
  for (const state of ["merged", "pr_open"] as const) assert.equal(closeoutReview({ ...failed, state }, cmd, false, "main"), null);
});

test("F3: Bot recommends a registered directory without editing the task until the user adopts it", async () => {
  const fx = makeFixture();
  try {
    const repos = [{ name: "project-a", repoPath: "/repos/a" }, { name: "project-b", repoPath: "/repos/b" }];
    const task = fx.board.createTask({
      project: "project-a", title: "更新队列", description: "调整排队逻辑", verifyCommand: "npm test",
      metadata: { pipeline: { formation: "pair", herdrFlow: { cwd: "/repos/a", maxFixRounds: 3 } } },
    });
    const input = repoRecognitionMessage(task, repos, "关注排队模块", crypto.randomUUID());
    const home: IntakeProvider = {
      kind: "agent_home", isAvailable: async () => true,
      converse: async (message) => {
        assert.ok(message.text.includes(task.title) && message.text.includes("关注排队模块") && message.text.includes("project-b"));
        assert.equal(message.projectHint, undefined);
        return { botName: "项目 Bot", reply: "仓库：project-b\n排队模块由该项目维护。", proposal: null };
      },
    };
    const intake = new IntakeAgentService({ db: fx.store.db, board: fx.board, providers: { agent_home: home } });
    const session = await intake.sendMessage("founder", input);
    const result = readRepoRecommendation(session, input.id, repos);
    assert.deepEqual(result.repo, repos[1]);
    assert.match(result.reason, /排队模块/);
    assert.equal(fx.board.listTasks().length, 1);
    assert.equal(fx.board.getTask(task.id).project, "project-a");
    assert.equal((await intake.getSession("founder", "global")).turns.length, 0);
    const service = new ExecutionPipelineService({ db: fx.store.db, taskPlanning: fx.board });
    const saved = service.updateTaskPipelineConfig(task.id, repoRecommendationPatch(result.repo!, extractTaskPipelineMetadata(task.metadata)));
    const metadata = extractTaskPipelineMetadata(saved.metadata);
    assert.equal(metadata.herdrFlow?.cwd, "/repos/b");
    assert.equal(metadata.formation, "pair");
    assert.equal(metadata.herdrFlow?.maxFixRounds, 3);
    assert.deepEqual([saved.project, saved.title, saved.description, saved.verifyCommand], ["project-b", task.title, task.description, task.verifyCommand]);
    const turn = session.turns[0];
    const withReply = (reply: string): IntakeSessionView => ({ ...session, turns: [{ ...turn, reply }] });
    for (const reply of ["仓库：/unregistered/path", "需要改的是哪个模块？", "仓库：project-a\n仓库：project-b"]) {
      assert.equal(readRepoRecommendation(withReply(reply), input.id, repos).repo, null);
    }
    assert.equal(readRepoRecommendation(session, input.id, [...repos, { name: "project-b", repoPath: "/alternate" }]).repo, null);
    assert.throws(() => readRepoRecommendation(session, "previous-turn", repos));
    assert.throws(() => readRepoRecommendation({ ...session, turns: [{ ...turn, providerUsed: "local_pm_cli" }] }, input.id, repos));
    const long = repoRecognitionMessage({ ...task, description: "文".repeat(3000) }, Array(150).fill(repos[1]), "a".repeat(600), input.id);
    assert.ok(long.text.length <= 2000);
  } finally {
    fx.cleanup();
  }
});

test("Regression F4-A: parses nested hc get --json status object, handles pre-existing dirty files on merge, and auto-cleans Herdr tab", async () => {
  assert.equal(extractHcStatusState({ app: "claude-code", state: "done" }), "done");
  assert.equal(extractHcStatusState("working"), "working");
  assert.equal(isTerminalIdleOrDone("live/done", "done", ""), true);
  assert.equal(
    detectTerminalScreenOutcome("任务 tsk_1 仍未通过验收。npm run typecheck 失败。OPC failed 回调尚未发送。").kind,
    "failed",
  );

  const fx = makeFixture();
  try {
    const repoDir = join(fx.dir, "agent-chatroom");
    initGitRepo(repoDir, "https://github.com/magele758/agent-zoom.git");
    // Simulate pre-existing dirty file BEFORE dispatch
    writeFileSync(join(repoDir, "UNRELATED_DIRTY.txt"), "pre-existing\n");

    const hcCalls: Array<{ file: string; args: string[] }> = [];
    let liveScreen = "Working...";
    let hcStatusObj: { app: string; state: string } = { app: "claude-code", state: "working" };
    let hcTurn = 0;
    let terminalAlive = true;
    let tabAlive = true;
    const spawnedTab = { spaceId: "sp_chat", tabId: "", terminal: "t99" };

    const execFn: DirectExecFn = async (file, args) => {
      hcCalls.push({ file, args: [...args] });
      if (args[0] === "run") {
        spawnedTab.tabId = args.find((a) => a.startsWith("herdr.tab="))?.slice("herdr.tab=".length) ?? "tb99";
        terminalAlive = true;
        tabAlive = true;
        return { stdout: JSON.stringify({ address: spawnedTab.terminal }), stderr: "" };
      }
      if (args[0] === "get" && args[1] === "--json") {
        return {
          stdout: JSON.stringify({
            state: "live",
            status: hcStatusObj,
            turn: hcTurn,
            exit_code: null,
          }),
          stderr: "",
        };
      }
      if (args[0] === "read") {
        return { stdout: liveScreen, stderr: "" };
      }
      if (args[0] === "ls") {
        return {
          stdout: JSON.stringify({
            spaces: tabAlive
              ? [
                  {
                    id: spawnedTab.spaceId,
                    name: "agent-chatroom",
                    tabs: [
                      {
                        id: spawnedTab.tabId,
                        terminals: terminalAlive ? [{ terminal: spawnedTab.terminal }] : [],
                      },
                    ],
                  },
                ]
              : [{ id: spawnedTab.spaceId, name: "agent-chatroom", tabs: [] }],
          }),
          stderr: "",
        };
      }
      if (args[0] === "kill") {
        terminalAlive = false;
        return { stdout: "ok", stderr: "" };
      }
      if (args[0] === "do" && args[1] === "tab.close") {
        tabAlive = false;
        return { stdout: "ok", stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    };

    const service = new HerdrDirectDispatchService({
      taskPlanning: fx.board,
      resolveRepoPath: () => repoDir,
      execFn,
      hcBin: "/fake/hc",
      herdrAppBin: "/fake/herdr-app",
    });

    // 1) Task 1: lands a real commit while pre-existing dirty file remains -> must auto-finish AND clean Herdr tab!
    const t1 = fx.board.createTask({ project: "opc-os", title: "Landing task with dirty baseline" });
    await service.dispatchTask(t1.id);
    writeFileSync(join(repoDir, "feature.ts"), "export const ok = true;\n");
    execFileSync("git", ["add", "feature.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: land feature"], { cwd: repoDir });
    hcStatusObj = { app: "claude-code", state: "done" };
    hcTurn = 1;
    liveScreen = "全部验收通过并已收尾";

    const sweep1 = await service.reconcileActiveDispatches();
    assert.deepEqual(sweep1.autoFinished, [t1.id]);
    assert.equal(fx.board.getTask(t1.id).status, "done");
    const t1Direct = extractTaskPipelineMetadata(fx.board.getTask(t1.id).metadata).directDispatch;
    assert.equal(t1Direct?.herdrTabCleaned, true);
    assert.ok(hcCalls.some((c) => c.args[0] === "kill" && c.args[1] === "t99"));
    assert.ok(hcCalls.some((c) => c.args[0] === "do" && c.args[1] === "tab.close"));

    // 2) Task 2: reproduces t1pp — interactive CLI finishes turn with nested status { state: "done" } and verification failure screen!
    tabAlive = true;
    hcTurn = 0;
    hcStatusObj = { app: "claude-code", state: "working" };
    const t2 = fx.board.createTask({ project: "opc-os", title: "Failing worktree verification task" });
    await service.dispatchTask(t2.id);
    hcStatusObj = { app: "claude-code", state: "done" };
    hcTurn = 2;
    liveScreen = "任务仍未通过验收。npm run typecheck 失败。OPC failed 回调尚未发送。";

    await service.reconcileActiveDispatches();
    const t2After = fx.board.getTask(t2.id);
    assert.equal(t2After.status, "failed");
    const t2Direct = extractTaskPipelineMetadata(t2After.metadata).directDispatch;
    assert.equal(t2Direct?.delivery?.state, "verify_failed");
    assert.ok(t2Direct?.callbackEvents?.some((ev) => ev.event === "failed" && ev.source === "reconciler"));

    // 3) Task 3: already-done task with uncleaned Herdr tab (e.g. after service restart) -> swept & cleaned automatically!
    tabAlive = true;
    const t3 = fx.board.createTask({ project: "opc-os", title: "Already done orphan tab" });
    await service.dispatchTask(t3.id);
    fx.board.updateTask(t3.id, { status: "done" });
    assert.equal(extractTaskPipelineMetadata(fx.board.getTask(t3.id).metadata).directDispatch?.herdrTabCleaned ?? false, false);

    await service.reconcileActiveDispatches();
    assert.equal(extractTaskPipelineMetadata(fx.board.getTask(t3.id).metadata).directDispatch?.herdrTabCleaned, true);
    assert.equal(tabAlive, false);
  } finally {
    fx.cleanup();
  }
});

test("Regression F3: TaskRepoMatcher + rebindTodoRepos + HerdrDirectDispatch route umbrella tasks to matching open-source repos and fallback to agent-chatroom", async () => {
  const fx = makeFixture();
  try {
    const devRoot = join(fx.dir, "ai-github");
    const fallbackRepo = join(devRoot, "agent-chatroom");
    const harnessRepo = join(devRoot, "my-raw-agent-sdk");
    const hflowRepo = join(devRoot, "herdr-flow");
    const cgRepo = join(devRoot, "context-graph");

    initGitRepo(fallbackRepo, "https://github.com/magele758/agent-zoom.git");
    writeFileSync(join(fallbackRepo, "README.md"), "# OPC OS\n统一执行工作台 dispatch-hub 四态看板\n");
    initGitRepo(harnessRepo, "https://github.com/magele758/ppeng-agent-core.git");
    writeFileSync(join(harnessRepo, "README.md"), "# my-raw-agent-sdk\n本地 Skill / Harness 评测与录制校验 SkillEvaluator\n");
    initGitRepo(hflowRepo, "https://github.com/magele758/herdr-flow.git");
    writeFileSync(join(hflowRepo, "README.md"), "# herdr-flow\nhflow 队形 赛马 拆解 盲审 子 Agent 汇总证据锚点\n");
    initGitRepo(cgRepo, "https://github.com/magele758/context-graph.git");
    writeFileSync(join(cgRepo, "README.md"), "# context-graph\n知识图谱 记忆 supersede 上下文编排 Zone 1\n");

    const matcher = new TaskRepoMatcher({
      devRoots: [devRoot],
      ownedRemoteOwner: "magele758",
      fallbackRepoPath: fallbackRepo,
    });

    const tHarness = fx.board.createTask({
      project: "opc-os",
      title: "清理长 Prompt 中的确定性 if 规则并建立录制校验",
      description: "给本地 Skill / Harness 增加演化原因账本，参考 SkillEvaluator 建立评测集",
    });
    const tHflow = fx.board.createTask({
      project: "opc-分析与内核-strata",
      title: "子 Agent 汇总强制附带原始证据锚点",
      description: "在 hflow 拆解与盲审队形中强制保留 exit_code 与原始链接",
    });
    const tGeneric = fx.board.createTask({
      project: "opc-os",
      title: "梳理本周会议待办事项清单",
      description: "常规记录，无特定开源库",
    });

    const pipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      resolveTaskRepo: (task, explicitCwd) =>
        matcher.resolveForTask({
          project: task.project,
          title: task.title,
          description: task.description,
          tags: task.tags,
          sourceRef: task.sourceRef,
          explicitCwd,
        }),
    });

    const app = new Hono();
    const requireUser = (c: { req: { header: (k: string) => string | undefined } }) => {
      if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
      return { id: "u1", name: "founder" };
    };
    registerExecutionPipelineRoutes(app, pipeline, requireUser);

    // Dry run first -> does not mutate DB
    const dryRes = await app.request("/api/opc/pipeline/tasks/rebind-repos", {
      method: "POST",
      headers: { "x-test-user": "founder", "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(dryRes.status, 200);
    const dryBody = (await dryRes.json()) as { updatedCount: number; items: Array<{ taskId: string; toProject: string }> };
    assert.equal(dryBody.updatedCount, 2);
    assert.equal(fx.board.getTask(tHarness.id).project, "opc-os");

    // Apply rebind -> updates matched umbrella tasks while leaving generic fallback untouched
    const applyRes = await app.request("/api/opc/pipeline/tasks/rebind-repos", {
      method: "POST",
      headers: { "x-test-user": "founder", "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(applyRes.status, 200);
    assert.equal(fx.board.getTask(tHarness.id).project, "my-raw-agent-sdk");
    assert.equal(fx.board.getTask(tHflow.id).project, "herdr-flow");
    assert.equal(fx.board.getTask(tGeneric.id).project, "opc-os");

    const boardView = await pipeline.getFourStageBoard();
    const harnessCard = boardView.stages.todo.find((c) => c.id === tHarness.id);
    const genericCard = boardView.stages.todo.find((c) => c.id === tGeneric.id);
    assert.equal(harnessCard?.pipeline.resolvedRepoPath, harnessRepo);
    assert.equal(genericCard?.pipeline.resolvedRepoPath, fallbackRepo);
    assert.equal(genericCard?.pipeline.repoMatchSource, "fallback");

    // HerdrDirectDispatchService must resolve matched repo path too
    const dispatchSvc = new HerdrDirectDispatchService({
      taskPlanning: fx.board,
      resolveTaskRepo: (task, explicitCwd) =>
        matcher.resolveForTask({
          project: task.project,
          title: task.title,
          description: task.description,
          tags: task.tags,
          sourceRef: task.sourceRef,
          explicitCwd,
        }),
    });
    assert.equal(dispatchSvc.resolveTaskRepoPath(fx.board.getTask(tHarness.id)), harnessRepo);
    assert.equal(dispatchSvc.resolveTaskRepoPath(fx.board.getTask(tGeneric.id)), fallbackRepo);

    // Performance guardrail: pre-compiled index + memoization must keep 100 resolutions < 200ms
    const tPerf = performance.now();
    for (let i = 0; i < 100; i++) {
      matcher.resolveForTask({
        project: "opc-os",
        title: `巡检任务 ${i % 10}: SkillEvaluator 录制校验与演化原因账本`,
        description: "清理长 Prompt 中的确定性规则并建立录制校验",
      });
    }
    assert.ok(performance.now() - tPerf < 200, "TaskRepoMatcher 100 resolutions exceeded 200ms budget");

    // Inline config edit (project/title/description/clearExplicitCwd) + Bot revise roundtrip
    const lockedTask = fx.board.createTask({
      project: "my-raw-agent-sdk",
      title: "**旧噪声标题**",
      description: "- [ ] 噪声1\n- [ ] 噪声2",
      metadata: { pipeline: { herdrFlow: { cwd: harnessRepo } } },
    });
    const pipelineWithRevise = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      listAvailableRepos: () => matcher.listCatalog(),
      resolveTaskRepo: (task, explicitCwd) =>
        matcher.resolveForTask({ project: task.project, title: task.title, description: task.description, explicitCwd }),
      reviseTaskWithBot: async ({ targetProject }) => ({
        project: targetProject || "herdr-flow",
        repoPath: hflowRepo,
        title: "重构 hflow 盲审证据锚点输出",
        description: "在 herdr-flow 仓库中统一补齐 exit_code 与测试输出摘要锚点。",
        verifyCommand: "pytest -q",
        priority: 9,
        complexity: "medium",
        riskTier: "low",
        formation: "pair",
        providerUsed: "agent_home",
        botName: "Super Bot",
        fallbackReason: null,
        summary: "已改绑 herdr-flow 并重写可执行摘要",
      }),
    });
    const editApp = new Hono();
    registerExecutionPipelineRoutes(editApp, pipelineWithRevise, requireUser);

    const patchRes = await editApp.request(`/api/opc/pipeline/tasks/${lockedTask.id}/config`, {
      method: "PATCH",
      headers: { "x-test-user": "founder", "content-type": "application/json" },
      body: JSON.stringify({ project: "herdr-flow", title: "手动改标题", clearExplicitCwd: true }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(fx.board.getTask(lockedTask.id).project, "herdr-flow");
    assert.equal(fx.board.getTask(lockedTask.id).title, "手动改标题");
    assert.equal(extractTaskPipelineMetadata(fx.board.getTask(lockedTask.id).metadata).herdrFlow?.cwd, undefined);

    const reviseRes = await editApp.request(`/api/opc/pipeline/tasks/${lockedTask.id}/revise`, {
      method: "POST",
      headers: { "x-test-user": "founder", "content-type": "application/json" },
      body: JSON.stringify({ instruction: "归到 herdr-flow 并精简摘要", targetProject: "herdr-flow" }),
    });
    assert.equal(reviseRes.status, 200);
    const revisedBody = (await reviseRes.json()) as { botName: string; changes: { titleChanged: boolean } };
    assert.equal(revisedBody.botName, "Super Bot");
    assert.equal(revisedBody.changes.titleChanged, true);
    assert.equal(fx.board.getTask(lockedTask.id).title, "重构 hflow 盲审证据锚点输出");
    assert.equal(fx.board.getTask(lockedTask.id).verifyCommand, "pytest -q");

    const boardWithCatalog = await pipelineWithRevise.getFourStageBoard();
    assert.ok((boardWithCatalog.availableRepos?.length ?? 0) >= 4);
  } finally {
    fx.cleanup();
  }
});

test("Regression F2 + F4-Space: Async Agent Home intake lands in Todo and Herdr Space router refuses stale-folder hijack", async () => {
  const fx = makeFixture();
  try {
    // Space anti-hijack guard
    const fakeHerdr = join(fx.dir, "herdr-app.sh");
    writeFileSync(
      fakeHerdr,
      `#!/bin/sh
printf '%s\\n' '{"spaces":[{"id":"sp_bazi","name":"bazi-kanban","folder":"/Users/x/agent-chatroom"},{"id":"sp_chat","name":"agent-chatroom","folder":"/Users/x/other"}]}'
`,
    );
    chmodSync(fakeHerdr, 0o755);
    const routed = await resolveProjectHerdrSpace({
      workspace: "/Users/x/agent-chatroom",
      project: "opc-os",
      fallbackSpaceId: "sp_fb",
      fallbackSpaceName: "OPC OS · opc-os",
      herdrApp: fakeHerdr,
    });
    assert.equal(routed.spaceId, "sp_chat");

    // Async Agent Home submit -> lands straight in Todo
    const mockHome: IntakeProvider = {
      kind: "agent_home",
      isAvailable: async () => true,
      converse: async () => ({ botName: "Super Bot", reply: "ok", proposal: null }),
      analyzeForTodos: async () => ({
        botName: "OPC 产研与工程部 Bot",
        summary: "已分析归档特性并入队",
        todos: [
          {
            project: "opc-os",
            title: "新增工作台归档折叠区",
            description: "完成列默认隐藏归档项，点击展开",
            priority: 8,
            complexity: "medium",
            riskTier: "low",
            formation: "decompose",
          },
        ],
      }),
    };
    const intake = new IntakeAgentService({
      db: fx.store.db,
      board: fx.board,
      providers: { agent_home: mockHome },
    });
    const app = new Hono();
    const requireUser = () => ({ id: "u1", name: "founder" });
    registerIntakeRoutes(app, intake, requireUser);

    const submitRes = await app.request("/api/opc/intake/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent_home", text: "给完成列加一个归档折叠区" }),
    });
    assert.equal(submitRes.status, 202);
    const { job } = (await submitRes.json()) as { job: { id: string } };
    const done = await intake.waitForJob(job.id);
    assert.equal(done?.status, "done");
    assert.equal(done?.createdTasks.length, 1);
    assert.equal(done?.createdTasks[0]?.stage, "todo");
    assert.equal(fx.board.listTasks().length, 1);
  } finally {
    fx.cleanup();
  }
});

test("Regression F4-Trust: adapts Claude via official -p/--session-id/--resume and surfaces legacy trust prompts as blocked", async () => {
  const trustScreen = [
    "Accessing workspace:",
    "/Users/penglei/developer/self-test-grounding/chrome-plugin-interpret",
    "Quick safety check: Is this a project you created or one you trust?",
    "❯ No, exit",
    "  Yes, I trust this folder",
  ].join("\n");
  assert.equal(detectWorkspaceTrustPrompt(trustScreen), true);
  assert.equal(detectTerminalScreenOutcome(trustScreen).kind, "blocked");
  assert.equal(isTerminalIdleOrDone("live/running", "running", trustScreen), true);

  const fx = makeFixture();
  try {
    const repoDir = join(fx.dir, "chrome-plugin-interpret");
    initGitRepo(repoDir, "https://github.com/magele758/pagelens-interpret.git");

    const runCalls: string[][] = [];
    let getState: "live" | "finished" = "live";
    let termCounter = 0;

    const execFn: DirectExecFn = async (_file, args) => {
      if (args[0] === "run") {
        runCalls.push([...args]);
        termCounter += 1;
        return { stdout: JSON.stringify({ address: `t_cl_${termCounter}` }), stderr: "" };
      }
      if (args[0] === "get" && args[1] === "--json") {
        return {
          stdout: JSON.stringify({
            state: getState,
            status: getState === "finished" ? { app: "claude-code", state: "done" } : { app: "claude-code", state: "working" },
            exit_code: getState === "finished" ? 0 : null,
            turn: 1,
          }),
          stderr: "",
        };
      }
      if (args[0] === "read") return { stdout: "done", stderr: "" };
      if (args[0] === "ls") return { stdout: JSON.stringify({ spaces: [] }), stderr: "" };
      return { stdout: "ok", stderr: "" };
    };

    const service = new HerdrDirectDispatchService({
      taskPlanning: fx.board,
      resolveRepoPath: () => repoDir,
      whichFn: (cmd) => (cmd === "claude" ? "/usr/local/bin/claude" : null),
      execFn,
      hcBin: "/fake/hc",
      herdrAppBin: "/fake/herdr-app",
    });

    const task = fx.board.createTask({ project: "pagelens-interpret", title: "GTM README audit: PageLens 同传" });
    const { dispatch } = await service.dispatchTask(task.id, { executorId: "agent:claude" });

    assert.equal(dispatch.launchAdapterMode, "print_session");
    assert.ok(dispatch.cliSessionId && dispatch.cliSessionId.length >= 32);
    assert.equal(runCalls.length, 1);
    assert.ok(runCalls[0]!.includes("-p"));
    assert.ok(runCalls[0]!.includes("--dangerously-skip-permissions"));
    assert.ok(runCalls[0]!.includes("--session-id"));
    assert.ok(runCalls[0]!.includes(dispatch.cliSessionId!));

    // Once the -p turn finishes, follow-up seamlessly launches a resumed turn with --resume <sessionId>
    getState = "finished";
    await service.sendFollowup(task.id, "请补充单测并汇报结果");
    assert.equal(runCalls.length, 2);
    assert.ok(runCalls[1]!.includes("-p"));
    assert.ok(runCalls[1]!.includes("--resume"));
    assert.ok(runCalls[1]!.includes(dispatch.cliSessionId!));
    const afterFollowup = extractTaskPipelineMetadata(fx.board.getTask(task.id).metadata).directDispatch;
    assert.equal(afterFollowup?.cliSessionId, dispatch.cliSessionId);
    assert.equal(afterFollowup?.herdrTerminal, "t_cl_2");
  } finally {
    fx.cleanup();
  }
});

test("Regression Wave3b: hflow waits for the ppeng gate before completing a zero-exit run", async (t) => {
  const pass = classifyPpengCapabilityEvidence({
    diffKnown: true, changedPaths: ["doc/guide.md"], wiringVerifyExitCode: 0,
    fastEval: { exitCode: 0, daemonOk: true, totalCases: 1, passedCases: 1, failedCases: 0, skippedCases: 0 },
  });
  const fail = classifyPpengCapabilityEvidence({ diffKnown: true, changedPaths: ["packages/core/runtime.ts"] });
  for (const scenario of ["pass", "reject", "default missing checkout", "dispose before exit", "dispose during gate"] as const) {
    await t.test(scenario, async () => {
      const fx = makeFixture();
      const missing = scenario === "default missing checkout";
      const repoPath = join(fx.dir, "ppeng-agent-core");
      if (!missing) initGitRepo(repoPath, "https://github.com/magele758/ppeng-agent-core.git");
      const baseSha = missing ? null : execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, encoding: "utf8" }).trim();
      const targetSha = "a".repeat(40);
      let emit!: (line: string) => void;
      let finish!: (code: number, stderr: string) => void;
      let resolveGate!: (result: typeof pass) => void;
      const gate = new Promise<typeof pass>((resolve) => { resolveGate = resolve; });
      const evaluated: Array<Parameters<NonNullable<HflowBridgeDeps["evaluatePpengGate"]>>[0]> = [];
      const finished: boolean[] = [];
      const service = new HflowBridgeService({
        taskPlanning: fx.board,
        specDir: join(fx.dir, "specs"),
        resolveRepoPath: () => repoPath,
        evaluatePpengGate: missing ? undefined : (options) => {
          evaluated.push(options);
          return gate;
        },
        spawnHflow: () => ({
          onLine: (onLine) => { emit = onLine; },
          onExit: (onExit) => { finish = onExit; },
          kill: () => {},
        }),
        onExecutionFinished: ({ ok }) => { finished.push(ok); },
      });
      try {
        const task = fx.board.createTask({ project: "ppeng-agent-bot", title: "受保护的 hflow 交付" });
        await service.launchExecution(task.id);
        emit(JSON.stringify({ event: "verify_result", passed: true }));
        emit(JSON.stringify({ event: "closeout_completed", status: "merged", commit_sha: targetSha }));
        if (scenario === "dispose before exit") {
          service.dispose();
          finish(0, "");
        } else {
          finish(0, "");
          assert.equal(fx.board.getTask(task.id).status, "in_progress");
        }
        if (scenario === "dispose during gate") service.dispose();
        resolveGate(scenario === "reject" ? fail : pass);
        await setImmediate();

        const after = fx.board.getTask(task.id);
        const execution = extractTaskPipelineMetadata(after.metadata).execution;
        const accepted = scenario === "pass";
        assert.equal(after.status, accepted ? "done" : "failed");
        assert.equal(execution?.qa.verifyPassed, accepted);
        if (!accepted) {
          assert.equal(execution?.qa.lastVerdict, "reject");
          assert.match(execution?.lastError ?? "", /能力评估门禁未通过/);
        }
        if (scenario === "dispose before exit" || scenario === "dispose during gate") {
          assert.deepEqual(finished, []);
        } else {
          assert.deepEqual(finished, [accepted]);
        }
        if (missing || scenario === "dispose before exit") {
          assert.deepEqual(evaluated, []);
        } else {
          assert.equal(evaluated.length, 1);
          assert.equal(evaluated[0]?.repoPath, repoPath);
          assert.equal(evaluated[0]?.baseSha, baseSha);
          assert.equal(evaluated[0]?.targetSha, targetSha);
        }
      } finally {
        service.dispose();
        fx.cleanup();
      }
    });
  }
});

test("Regression Wave2b: queue-feeder 配置/扫描接口与 Orca 待办种子经 createApp 端到端接线", async () => {
  const fx = makeFixture();
  const created = createApp(fx.store);
  try {
    const { app, queueLoadFeeder } = created;
    const session = await app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "磊" }),
    });
    const cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
    const call = (path: string, init: { method?: string; body?: unknown; raw?: string; auth?: boolean } = {}) =>
      app.request(path, {
        method: init.method ?? "GET",
        headers: { ...(init.auth === false ? {} : { cookie }), "content-type": "application/json" },
        ...(init.raw !== undefined ? { body: init.raw } : init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    const base = "/api/opc/pipeline/queue-feeder";

    assert.equal((await call(base, { auth: false })).status, 401);
    assert.equal((await call(`${base}/tick`, { method: "POST", body: {}, auth: false })).status, 401);
    assert.equal((await call("/api/opc/pipeline/research/orca-backlog/seed", { method: "POST", auth: false })).status, 401);

    const initial = await (await call(base)).json() as {
      config: { enabled: boolean; scheduleMode: string; optInMode: string };
      machines: Array<{ machine: string }>;
      lastTick: unknown;
    };
    assert.equal(initial.config.enabled, false);
    assert.equal(initial.config.scheduleMode, "night_window");
    assert.equal(initial.config.optInMode, "verified_only");
    assert.ok(initial.machines.some((m) => m.machine === "local"));
    assert.equal(initial.lastTick, null);

    const patched = await call(base, { method: "PATCH", body: { enabled: true, scheduleMode: "all_day" } });
    assert.equal(patched.status, 200);
    const patchedBody = await patched.json() as { enabled: boolean; scheduleMode: string };
    assert.equal(patchedBody.enabled, true);
    assert.equal(patchedBody.scheduleMode, "all_day");
    assert.equal((await call(base, { method: "PATCH", body: { intervalSec: 1 } })).status, 400);
    assert.equal((await call(base, { method: "PATCH", raw: "{oops" })).status, 400);

    // Orca 种子：首次落盘 3 项，二次幂等
    const seed1 = await (await call("/api/opc/pipeline/research/orca-backlog/seed", { method: "POST" })).json() as {
      ok: boolean; createdCount: number; existingCount: number; tasks: unknown[];
    };
    assert.equal(seed1.ok, true);
    assert.equal(seed1.createdCount, ORCA_RESEARCH_BACKLOG_SPECS.length);
    assert.equal(seed1.existingCount, 0);
    const seed2 = await (await call("/api/opc/pipeline/research/orca-backlog/seed", { method: "POST" })).json() as {
      createdCount: number; existingCount: number; tasks: unknown[];
    };
    assert.equal(seed2.createdCount, 0);
    assert.equal(seed2.existingCount, ORCA_RESEARCH_BACKLOG_SPECS.length);
    assert.equal(seed2.tasks.length, ORCA_RESEARCH_BACKLOG_SPECS.length);

    // 手动扫描：dry-run 不落库、不入队；Orca 任务 autoQueue=false 必须被跳过
    const dry = await (await call(`${base}/tick`, { method: "POST", body: { dryRun: true } })).json() as {
      trigger: string; dryRun: boolean; enqueued: unknown[]; proposed: unknown[]; scannedCount: number;
      skipped: Array<{ reason: string }>;
    };
    assert.equal(dry.trigger, "manual");
    assert.equal(dry.dryRun, true);
    assert.equal(dry.enqueued.length, 0);
    assert.equal(dry.proposed.length, 0);
    assert.equal(dry.scannedCount, ORCA_RESEARCH_BACKLOG_SPECS.length);
    assert.equal(dry.skipped.filter((item) => item.reason === "opt_out").length, ORCA_RESEARCH_BACKLOG_SPECS.length);
    assert.equal(((await (await call(base)).json()) as { lastTick: unknown }).lastTick, null);

    const rawSignal = fx.board.createTask({
      project: "opc-os", title: "Investigate incoming page-render event", sourceRef: "signal://regression/raw-feed",
    });
    const needsScope = fx.board.createTask({
      project: "opc-os", title: "Define the archive migration scope",
      metadata: { pipeline: { autoQueue: true }, triage: { status: "needs_scope" } },
    });
    const pausedPath = join(fx.dir, "paused-repo");
    initGitRepo(pausedPath);
    created.company.kernel.registry.upsertAsset({
      productId: "prod_opc_os", name: "Paused repository", localRepoPath: pausedPath, paused: true,
    });
    const pausedTask = fx.board.createTask({
      project: "paused-worktree-alias", title: "Repair the display sorting",
      metadata: { pipeline: { autoQueue: true, herdrFlow: { cwd: pausedPath } } },
    });
    const allReady = await call(base, { method: "PATCH", body: { optInMode: "all_ready" } });
    assert.equal(allReady.status, 200);
    const preview = await (await call(`${base}/tick`, { method: "POST", body: { dryRun: true } })).json() as {
      skipped: Array<{ taskId: string; reason: string }>;
      proposed: unknown[];
    };
    for (const task of [rawSignal, needsScope, pausedTask]) {
      assert.equal(preview.skipped.find((item) => item.taskId === task.id)?.reason, "not_verified");
    }
    assert.equal(preview.proposed.length, 0);

    const live = await (await call(`${base}/tick`, { method: "POST", body: {} })).json() as { dryRun: boolean };
    assert.equal(live.dryRun, true, "缺省 dryRun 必须为 true");
    assert.equal((await call(`${base}/tick`, { method: "POST", body: { dryRun: "no" } })).status, 400);

    const run = await (await call(`${base}/tick`, { method: "POST", body: { dryRun: false } })).json() as {
      dryRun: boolean; enqueued: unknown[];
    };
    assert.equal(run.dryRun, false);
    assert.equal(run.enqueued.length, 0);
    assert.equal(((await (await call(base)).json()) as { lastTick: { dryRun: boolean } | null }).lastTick?.dryRun, false);

    // 看板响应携带 queueFeeder 状态
    const board = await (await call("/api/opc/pipeline/board")).json() as {
      queueFeeder?: { config: { enabled: boolean; scheduleMode: string } } | null;
    };
    assert.equal(board.queueFeeder?.config.enabled, true);
    assert.equal(board.queueFeeder?.config.scheduleMode, "all_day");

    queueLoadFeeder.start();
    queueLoadFeeder.stop();
  } finally {
    await created.close();
    fx.cleanup();
  }
});

test("Regression Wave4b: hflow 子进程的 ppeng 收尾策略固定为手动且禁止推送", async () => {
  const fx = makeFixture();
  const ppengRepo = join(fx.dir, "renamed-checkout");
  const otherRepo = join(fx.dir, "everyday-tool");
  type ChildSpec = ReturnType<HflowBridgeService["buildExecutionSpec"]>;
  const specs: ChildSpec[] = [];
  const service = new HflowBridgeService({
    taskPlanning: fx.board,
    specDir: join(fx.dir, "specs"),
    resolveRepoPath: (project) => project === "workspace-label" ? ppengRepo : otherRepo,
    getRepoPolicy: (project) => ({
      protectedRepo: project === "workspace-label",
      autoPush: true,
      defaultHost: "local",
    }),
    spawnHflow: (_bin, args) => {
      const specPath = args[args.indexOf("--spec-file") + 1]!;
      specs.push(JSON.parse(readFileSync(specPath, "utf8")) as ChildSpec);
      return { onLine: () => {}, onExit: () => {}, kill: () => {} };
    },
  });
  try {
    initGitRepo(ppengRepo, "https://github.com/magele758/ppeng-agent-core.git");
    initGitRepo(otherRepo, "https://github.com/magele758/everyday-tool.git");
    for (const project of ["ppeng-agent-bot", "workspace-label", "everyday-tool"]) {
      const task = fx.board.createTask({ project, title: "执行验证与收尾" });
      await service.launchExecution(task.id, project === "workspace-label" ? { autoCreatePr: true } : undefined);
    }
    assert.deepEqual(specs.map(({ closeoutPolicy }) => [closeoutPolicy.mode, closeoutPolicy.autoPush]), [
      ["manual", false],
      ["manual", false],
      ["auto_merge", true],
    ]);
  } finally {
    service.dispose();
    fx.cleanup();
  }
});

test("Regression Wave4b: hflow 计划或待合提交保留收尾状态", async () => {
  const fx = makeFixture();
  const repoPath = join(fx.dir, "ppeng-agent-core");
  type Finished = Parameters<NonNullable<HflowBridgeDeps["onExecutionFinished"]>>[0];
  const receipts: Finished[] = [];
  let emit!: (line: string) => void;
  let finish!: (code: number, stderr: string) => void;
  let evaluated = 0;
  const service = new HflowBridgeService({
    taskPlanning: fx.board,
    specDir: join(fx.dir, "specs"),
    resolveRepoPath: () => repoPath,
    evaluatePpengGate: async () => {
      evaluated += 1;
      return classifyPpengCapabilityEvidence({ diffKnown: true, changedPaths: [] });
    },
    spawnHflow: () => ({
      onLine: (onLine) => { emit = onLine; },
      onExit: (onExit) => { finish = onExit; },
      kill: () => {},
    }),
    onExecutionFinished: (receipt) => { receipts.push(receipt); },
  });
  try {
    initGitRepo(repoPath, "https://github.com/magele758/ppeng-agent-core.git");
    const cases = [
      { status: "plan_ready" },
      { status: "committed", commit_sha: "a".repeat(40) },
      { status: "merged" },
    ];
    for (const [index, closeout] of cases.entries()) {
      const task = fx.board.createTask({ project: "ppeng-agent-core", title: `交付计划 ${index + 1}` });
      const runId = `run-manual-${index + 1}`;
      await service.launchExecution(task.id);
      emit(JSON.stringify({ event: "verify_result", passed: true, run_id: runId }));
      emit(JSON.stringify({ event: "closeout_completed", policy: "manual", ...closeout }));
      finish(0, "");
      await setImmediate();

      const after = fx.board.getTask(task.id);
      const execution = extractTaskPipelineMetadata(after.metadata).execution;
      assert.equal(after.status, "in_progress");
      assert.equal(execution?.runId, runId);
      assert.equal(execution?.subphase, "closing");
      assert.equal(execution?.closeout?.status, "pending");
      assert.equal(execution?.closeout?.commitSha, closeout.commit_sha ?? null);
    }
    assert.equal(evaluated, 0);
    assert.equal(receipts.length, cases.length);
    assert.ok(receipts.every(({ ok, awaitingCloseout }) => ok && awaitingCloseout));
  } finally {
    service.dispose();
    fx.cleanup();
  }
});

test("Regression Wave4b: Orca 待办仅在非演示服务显式启用时随进程启动播种", async (t) => {
  const scenarios = [
    { name: "默认关闭", demo: "0", flag: undefined, expected: 0 },
    { name: "仅接受字面值 1", demo: "0", flag: "true", expected: 0 },
    { name: "显式启用", demo: "0", flag: "1", expected: ORCA_RESEARCH_BACKLOG_SPECS.length },
    { name: "演示模式跳过", demo: "1", flag: "1", expected: 0 },
  ];
  for (const { name, demo, flag, expected } of scenarios) {
    await t.test(name, { timeout: 10_000 }, async (caseTest) => {
      const dir = mkdtempSync(join(tmpdir(), "opc-orca-seed-startup-"));
      const dataPath = join(dir, "opc.db");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DATA_PATH: dataPath, PORT: "0", DEMO_MODE: demo, KUNLUN_PREVIEW: "0",
        OPC_ACTIVITY_INDEX: "0", OPC_DISABLE_WORKFLOW: "1", OPC_PG_URL: "",
        XDG_CONFIG_HOME: dir,
      };
      delete env.OPC_DISCOVERY_CONFIG;
      if (flag === undefined) delete env.OPC_SEED_ORCA_BACKLOG;
      else env.OPC_SEED_ORCA_BACKLOG = flag;

      const entry = fileURLToPath(new URL("./server/index.ts", import.meta.url));
      const server = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), entry], {
        cwd: dir, env, stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
      caseTest.after(async () => {
        server.kill();
        await closed;
        rmSync(dir, { recursive: true, force: true });
      });
      await new Promise<void>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        server.once("error", reject);
        server.once("close", (code) => reject(new Error(`OPC 启动提前退出 (${code})\n${stdout}\n${stderr}`)));
        server.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        server.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.includes("工位服务 http://")) resolve();
        });
      });

      const db = new DatabaseSync(dataPath, { readOnly: true });
      try {
        const seeds = db.prepare("SELECT source_ref FROM opc_planning_tasks WHERE source_ref LIKE 'research:orca-memory-identity:%'").all();
        assert.equal(seeds.length, expected);
      } finally {
        db.close();
      }
    });
  }
});
