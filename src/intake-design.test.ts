import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { extractTaskPipelineMetadata } from "./execution-pipeline-types.ts";
import { DesignStageService, registerDesignStageRoutes, type PlannotatorBridge } from "./server/design-stage.ts";
import { IntakeAgentService, LocalPmCliIntakeProvider, registerIntakeRoutes, type IntakeProvider } from "./server/intake-agent.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "opc-intake-design-test-"));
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

test("IntakeAgentService uses Agent Home primary, auto-falls back to Local PM CLI on outage, and confirms with overrides", async () => {
  const fx = makeFixture();
  try {
    let failHome = false;
    const confirmed: Array<{ formation: string; complexity: string; autoStart: boolean }> = [];

    const mockHome: IntakeProvider = {
      kind: "agent_home",
      isAvailable: async () => !failHome,
      converse: async () => {
        if (failHome) throw new Error("Agent Home connection refused");
        return {
          botName: "Super Bot",
          reply: "我已整理出初步方案，请确认。",
          proposal: {
            project: "magele758/agent-chatroom",
            title: "升级执行工作台",
            description: "统一对话单入口与四态看板",
            complexity: "medium",
            riskTier: "medium",
            formation: "decompose",
            targetHost: "auto",
          },
        };
      },
    };

    const mockLocal: IntakeProvider = {
      kind: "local_pm_cli",
      isAvailable: async () => true,
      converse: async () => ({
        botName: "Local PM CLI (grok)",
        reply: "已直接扫描本地源码，建议复杂改造走赛马破题。",
        proposal: {
          project: "magele758/page-lens",
          title: "多路性能破题",
          description: "用赛马模式探索 3 套实现",
          complexity: "complex",
          riskTier: "high",
          formation: "race",
          targetHost: "ubuntu2",
        },
      }),
    };

    const intake = new IntakeAgentService({
      db: fx.store.db,
      board: fx.board,
      providers: { agent_home: mockHome, local_pm_cli: mockLocal },
      onConfirmTask: async ({ proposal, autoStart }) => {
        confirmed.push({ formation: proposal.formation, complexity: proposal.complexity, autoStart });
        const task = fx.board.createTask({ project: proposal.project, title: proposal.title, description: proposal.description });
        return { taskId: task.id, stage: proposal.complexity === "complex" ? "design" : "working" };
      },
    });

    // 1. Primary Agent Home succeeds
    const turn1Id = randomUUID();
    const s1 = await intake.sendMessage("u1", { id: turn1Id, text: "帮我升级工作台" });
    assert.equal(s1.turns.length, 1);
    assert.equal(s1.turns[0]?.providerUsed, "agent_home");
    assert.equal(s1.turns[0]?.proposal?.formation, "decompose");

    // 2. Primary fails -> seamless auto-fallback to local_pm_cli with fallbackReason
    failHome = true;
    const turn2Id = randomUUID();
    const s2 = await intake.sendMessage("u1", { id: turn2Id, text: "再帮我看下 page-lens 性能" });
    assert.equal(s2.turns.length, 2);
    assert.equal(s2.turns[1]?.status, "answered");
    assert.equal(s2.turns[1]?.providerUsed, "local_pm_cli");
    assert.ok((s2.turns[1]?.fallbackReason ?? "").length > 0);

    // 3. Confirm with overrides
    const s3 = await intake.confirmProposal("u1", {
      turnId: turn2Id,
      overrides: { formation: "pair", complexity: "complex" },
      autoStart: true,
    });
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0]?.formation, "pair");
    assert.equal(s3.turns[1]?.stageAfterConfirm, "design");
    assert.ok(s3.turns[1]?.taskId);

    // 4. Reset clears active history
    const resetView = await intake.resetSession("u1");
    assert.equal(resetView.turns.length, 0);
  } finally {
    fx.cleanup();
  }
});

test("DesignStageService writes design doc, bridges Plannotator grill-me questions, tolerates offline, and advances on approval", async () => {
  const fx = makeFixture();
  try {
    const approvedCalls: Array<{ taskId: string; designDocPath: string | null }> = [];
    let throwBridge = false;
    const mockBridge: PlannotatorBridge = {
      healthCheck: async () => ({
        available: !throwBridge,
        running: !throwBridge,
        state: throwBridge ? "offline" : "running",
        url: "http://localhost:53798",
        port: 53798,
        version: "1.0.0",
        cliPath: null,
      }),
      sendMessage: async () => {
        if (throwBridge) throw new Error("Plannotator offline");
        return { messageId: "m1", threadId: "th-design-1", newThread: true, url: "http://localhost:53798/threads/th-design-1" };
      },
      readThread: async () => ({
        threadId: "th-design-1",
        subject: "Design",
        resolvedAt: null,
        messageCount: 1,
        openQuestions: [],
        messages: [
          {
            id: "reply-1",
            from: "human",
            authorKind: "person" as const,
            createdAt: new Date().toISOString(),
            body: "选方案 A",
            questions: [{ key: "q1", index: 0, prompt: "存储引擎选型？", answer: { selected: ["PostgreSQL 18"] } }],
          },
        ],
      }),
    };

    const designSvc = new DesignStageService({
      taskPlanning: fx.board,
      plannotatorBridge: mockBridge,
      resolveRepoPath: () => fx.dir,
      researchFn: async (task) => ({
        summary: `调研完成：${task.title}`,
        designMarkdown: `# 设计方案 · ${task.title}\n\n## 背景\n核心模块架构设计。`,
        questions: [
          {
            id: "q1",
            prompt: "存储引擎选型？",
            options: [{ label: "PostgreSQL 18" }, { label: "SQLite" }],
            recommendedLabel: "PostgreSQL 18",
          },
          {
            id: "q2",
            prompt: "缓存策略？",
            options: [{ label: "内存 LRU" }, { label: "无缓存" }],
            recommendedLabel: "内存 LRU",
          },
        ],
        runner: "design-mock",
      }),
      onApprovedToWorking: async (taskId, designDocPath) => {
        approvedCalls.push({ taskId, designDocPath });
        fx.board.updateTask(taskId, { status: "in_progress" });
      },
    });

    const task = fx.board.createTask({ project: "magele758/agent-chatroom", title: "复杂架构升级" });
    const started = await designSvc.startDesign(task.id);
    assert.equal(started.status, "designing");
    const pipe = extractTaskPipelineMetadata(started.metadata, started.sourceRef);
    assert.equal(pipe.design?.status, "grilling");
    assert.equal(pipe.design?.plannotatorThreadId, "th-design-1");
    assert.ok(pipe.design?.designDocPath && existsSync(pipe.design.designDocPath));

    // Sync answer from Plannotator for q1
    const synced = await designSvc.syncPlannotatorDesignReplies();
    assert.equal(synced.answeredQuestions, 1);

    // Answer q2 via Web -> transitions grilling -> await_signoff
    const afterWebAns = await designSvc.answerQuestion(task.id, {
      questionId: "q2",
      answer: "内存 LRU",
      via: "web",
    });
    const pipeAfter = extractTaskPipelineMetadata(afterWebAns.metadata, afterWebAns.sourceRef);
    assert.equal(pipeAfter.design?.status, "await_signoff");
    const docText = readFileSync(pipeAfter.design!.designDocPath!, "utf8");
    assert.match(docText, /已拍板决策/);
    assert.match(docText, /内存 LRU/);

    // Approve -> triggers onApprovedToWorking
    const approved = await designSvc.approveDesign(task.id);
    assert.equal(approved.advancedToWorking, true);
    assert.equal(approvedCalls.length, 1);
    assert.equal(fx.board.getTask(task.id).status, "in_progress");

    // Offline bridge still works gracefully + skipDesign works
    throwBridge = true;
    const task2 = fx.board.createTask({ project: "magele758/agent-chatroom", title: "离线容错测试" });
    const started2 = await designSvc.startDesign(task2.id);
    assert.equal(started2.status, "designing");
    await designSvc.skipDesign(task2.id);
    assert.equal(approvedCalls.length, 2);
    assert.equal(approvedCalls[1]?.designDocPath, null);
  } finally {
    fx.cleanup();
  }
});

test("Intake & Design HTTP routes enforce 401 unauth and 200 authed roundtrip", async () => {
  const fx = makeFixture();
  try {
    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 400);
      return c.json({ error: "internal" }, 500);
    });
    const requireUser = (c: { req: { header: (k: string) => string | undefined } }) => {
      if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
      return { id: "u1", name: "founder" };
    };
    const intake = new IntakeAgentService({ db: fx.store.db, board: fx.board });
    const design = new DesignStageService({ taskPlanning: fx.board });
    registerIntakeRoutes(app, intake, requireUser);
    registerDesignStageRoutes(app, design, requireUser);

    assert.equal((await app.request("/api/opc/intake/session")).status, 401);
    const okSession = await app.request("/api/opc/intake/session", { headers: { "x-test-user": "founder" } });
    assert.equal(okSession.status, 200);

    const t = fx.board.createTask({ project: "default", title: "route check" });
    assert.equal((await app.request(`/api/opc/pipeline/tasks/${t.id}/design/skip`, { method: "POST" })).status, 401);
    const okSkip = await app.request(`/api/opc/pipeline/tasks/${t.id}/design/skip`, {
      method: "POST",
      headers: { "x-test-user": "founder" },
    });
    assert.equal(okSkip.status, 200);
  } finally {
    fx.cleanup();
  }
});

test("Async submitToTodo routes through Agent Home, Orca-style headless CLI, and direct mode into Todo list", async () => {
  const fx = makeFixture();
  try {
    const cliArgsObserved: string[][] = [];
    const mockHome: IntakeProvider = {
      kind: "agent_home",
      isAvailable: async () => true,
      converse: async () => ({ botName: "Super Bot", reply: "ok", proposal: null }),
      analyzeForTodos: async ({ text }) => ({
        botName: "OPC 产研与工程部 Bot",
        summary: "已拆解归档需求为 2 条可执行待办",
        todos: [
          {
            project: "opc-os",
            title: "后端拆分归档列表投影与归档 API",
            description: `依据：${text}`,
            priority: 8,
            complexity: "medium",
            riskTier: "medium",
            formation: "decompose",
            verifyCommand: "npm test",
            tags: ["archive"],
          },
          {
            project: "opc-os",
            title: "前端完成列新增折叠归档抽屉",
            description: "默认隐藏，点开按需展示",
            priority: 7,
            complexity: "simple",
            riskTier: "low",
            formation: "solo",
            tags: ["ui"],
          },
        ],
      }),
    };
    const mockLocal = new LocalPmCliIntakeProvider({
      whichFn: async (cmd) => (cmd === "claude" ? "/usr/local/bin/claude" : null),
      execFn: async (req) => {
        cliArgsObserved.push(req.args);
        return {
          code: 0,
          stdout: JSON.stringify({
            type: "result",
            structured_output: {
              summary: "本地无头 Claude 已完成 1 条待办拆解",
              todos: [
                {
                  project: "opc-os",
                  title: "修复归档筛选交互",
                  description: "仅在只读 plan 模式下拆解，不启动 Herdr Tab",
                  priority: 7,
                  complexity: "simple",
                  riskTier: "low",
                  formation: "solo",
                },
              ],
            },
          }),
        };
      },
    });
    const app = new Hono();
    const requireUser = (c: { req: { header: (k: string) => string | undefined } }) => {
      if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
      return { id: "u1", name: "founder" };
    };
    const intake = new IntakeAgentService({
      db: fx.store.db,
      board: fx.board,
      providers: { agent_home: mockHome, local_pm_cli: mockLocal },
      loadContext: () => ({
        projects: [{ name: "opc-os", repoPath: "/tmp/agent-chatroom" }],
        activeTasks: [],
        pendingEvolutionCount: 0,
        availableAgents: ["claude"],
        fleetNodes: [],
      }),
    });
    registerIntakeRoutes(app, intake, requireUser);
    const headers = { "x-test-user": "founder", "content-type": "application/json" };

    // 1) Agent Home async submit -> 202 immediate, then auto-admits 2 todos
    const res1 = await app.request("/api/opc/intake/submit", {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "agent_home", text: "给完成列表加一个默认隐藏的归档区" }),
    });
    assert.equal(res1.status, 202);
    const body1 = (await res1.json()) as { job: { id: string; status: string } };
    assert.equal(body1.job.status, "analyzing");
    const settled1 = await intake.waitForJob(body1.job.id);
    assert.equal(settled1?.status, "done");
    assert.equal(settled1?.createdTasks.length, 2);
    assert.equal(settled1?.createdTasks[0]?.stage, "todo");
    assert.equal(settled1?.createdTasks[0]?.formation, "decompose");

    // 2) Orca-style local headless CLI submit -> uses --permission-mode plan + --effort low + --json-schema
    const res2 = await app.request("/api/opc/intake/submit", {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "local_cli", text: "修复归档筛选", executorId: "agent:claude" }),
    });
    assert.equal(res2.status, 202);
    const body2 = (await res2.json()) as { job: { id: string } };
    const settled2 = await intake.waitForJob(body2.job.id);
    assert.equal(settled2?.status, "done");
    assert.equal(settled2?.createdTasks.length, 1);
    assert.equal(settled2?.createdTasks[0]?.title, "修复归档筛选交互");
    assert.ok(cliArgsObserved[0]?.includes("--permission-mode"));
    assert.ok(cliArgsObserved[0]?.includes("plan"));
    assert.ok(cliArgsObserved[0]?.includes("--effort"));
    assert.ok(cliArgsObserved[0]?.includes("low"));
    assert.ok(cliArgsObserved[0]?.includes("--json-schema"));

    // 3) Direct instant submit -> 201 immediate, lands straight in Todo
    const res3 = await app.request("/api/opc/intake/submit", {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "direct", text: "直接记录一个 opc-os 样式优化项" }),
    });
    assert.equal(res3.status, 201);
    const body3 = (await res3.json()) as { job: { id: string; status: string; createdTasks: Array<{ project: string }> } };
    assert.equal(body3.job.status, "done");
    assert.equal(body3.job.createdTasks[0]?.project, "opc-os");

    // 4) Jobs list & dismiss
    const listRes = await app.request("/api/opc/intake/jobs", { headers: { "x-test-user": "founder" } });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { jobs: Array<{ id: string }> };
    assert.equal(listBody.jobs.length, 3);

    const dismissRes = await app.request(`/api/opc/intake/jobs/${body3.job.id}/dismiss`, {
      method: "POST",
      headers: { "x-test-user": "founder" },
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(fx.board.listTasks().length, 4);
  } finally {
    fx.cleanup();
  }
});

test("LocalPmCliIntakeProvider prioritizes configured defaultExecutorId when request uses auto", async () => {
  const seenCommands: string[] = [];
  const provider = new LocalPmCliIntakeProvider({
    getDefaultExecutorId: () => "agent:agy",
    execFn: async ({ command }) => {
      seenCommands.push(command);
      return {
        code: 0,
        stdout: JSON.stringify({
          summary: "ok",
          todos: [
            {
              project: "opc-os",
              title: "验证默认执行者接入",
              description: "默认优先走 agy",
              verifyCommand: "npm test",
              priority: 5,
              complexity: "small",
              riskTier: "low",
              formation: "solo",
              targetHost: "auto",
              tags: [],
            },
          ],
        }),
        stderr: "",
      };
    },
  });

  const ctx = {
    projects: [{ name: "opc-os", repoPath: process.cwd(), protectedRepo: false }],
    activeTasks: [],
    pendingEvolutionCount: 0,
    gtmSummaryNote: "",
    availableAgents: [],
    fleetNodes: [],
  };

  await provider.analyzeForTodos({ text: "给执行者加上默认设置", context: ctx, executorId: null });
  assert.equal(seenCommands[0], "agy");

  // Explicit per-request executorId still overrides global default
  await provider.analyzeForTodos({ text: "用 codex 拆解", context: ctx, executorId: "agent:codex" });
  assert.equal(seenCommands[1], "codex");
});
