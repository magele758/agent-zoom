import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Hono } from "hono";
import {
  DEFAULT_MACHINE_CONCURRENCY_LIMIT,
  extractTaskPipelineMetadata,
  herdrWorkspaceKey,
  type PipelineConcurrencySnapshot,
} from "./execution-pipeline-types.ts";
import {
  buildHerdrTaskPrompt,
  detectTerminalScreenOutcome,
  extractPendingCloseoutRunId,
  extractPrUrlFromText,
  HerdrDirectDispatchService,
  KNOWN_CODING_AGENTS,
  registerHerdrDirectDispatchRoutes,
  sanitizeHerdrFlowParams,
  type DirectExecFn,
} from "./server/herdr-direct-dispatch.ts";
import { ExecutionPipelineService, registerExecutionPipelineRoutes } from "./server/execution-pipeline.ts";
import { readHerdrWorkspaces } from "./server/herdr-workspaces.ts";
import { IntakeAgentService } from "./server/intake-agent.ts";
import { ApiError } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";
import type { StageHomeClient } from "./server/stage-home-client.ts";

function makeStore() {
  const db = new DatabaseSync(":memory:");
  const taskPlanning = new TaskPlanningStore(db);
  return { db, taskPlanning };
}

function assertTabCleaned(store: TaskPlanningStore, taskId: string, commands: string[][], expectCloseout = true) {
  const task = store.getTask(taskId);
  const { directDispatch, execution } = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
  assert.equal(directDispatch?.herdrTabCleaned, true);
  assert.ok(Number.isFinite(Date.parse(directDispatch?.herdrTabCleanedAt ?? "")));
  assert.deepEqual(commands, [
    ["kill", directDispatch?.herdrTerminal],
    ["do", "tab.close", "--id", directDispatch?.herdrTabId, "--confirmed"],
  ]);
  if (expectCloseout) assert.equal(execution?.closeout?.cleanedTerminals, true);
}

function isCleanupCommand(args: string[]) {
  return args[0] === "kill" || (args[0] === "do" && args[1] === "tab.close");
}

test("scanExecutors scans installed coding-agents, Agent Home bots, and connected Herdr machines", async () => {
  const { taskPlanning } = makeStore();
  const fakeHome = {
    bots: async () => [
      { id: "bot_super", name: "Super Bot" },
      { id: "bot_4090", name: "4090 bot" },
    ],
  } as unknown as StageHomeClient;

  const execFn: DirectExecFn = async (_file, args) => {
    if (args[0] === "machine" && args[1] === "ls") {
      return {
        stdout: "ubuntu1  connected  ubuntu1 · hc 0.1.22\nwin4090  connected  Win4090 · hc 0.1.22\n",
        stderr: "",
      };
    }
    return { stdout: "", stderr: "" };
  };

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    homeClient: fakeHome,
    execFn,
    whichFn: (cmd) => (["claude", "agy", "codex"].includes(cmd) ? `/usr/local/bin/${cmd}` : null),
  });

  const scan = await service.scanExecutors(true);
  assert.deepEqual(
    scan.executors.map((e) => e.id),
    ["agent:claude", "agent:agy", "agent:codex", "bot:bot_super", "bot:bot_4090"],
  );
  assert.equal(scan.defaultExecutorId, "agent:claude");
  assert.deepEqual(scan.herdrMachines, ["ubuntu1", "win4090"]);
});

test("buildHerdrTaskPrompt stays clean when optional herdr-flow params are empty and includes set params", () => {
  const task = {
    id: "t-1",
    project: "context-graph",
    title: "修复切回正则",
    description: "补齐项目级作用域",
    verifyCommand: "",
  };
  const minimal = buildHerdrTaskPrompt(task, "/tmp/context-graph", sanitizeHerdrFlowParams({}));
  assert.match(minimal, /修复切回正则/);
  assert.match(minimal, /工作目录：\/tmp\/context-graph/);
  assert.doesNotMatch(minimal, /队形（mode）/);
  assert.doesNotMatch(minimal, /隔离（isolation）/);
  assert.match(minimal, /--apply/);
  assert.match(minimal, /不要停在 `plan_only`/);

  const protectedPrompt = buildHerdrTaskPrompt(task, "/tmp/context-graph", sanitizeHerdrFlowParams({}), null, {
    protectedRepo: true,
    autoPush: false,
  });
  assert.match(protectedPrompt, /gh pr create/);
  assert.match(protectedPrompt, /不要直接合并主分支/);

  const planOnlyPrompt = buildHerdrTaskPrompt(task, "/tmp/context-graph", sanitizeHerdrFlowParams({ closeout: "plan_only" }));
  assert.match(planOnlyPrompt, /生成收尾计划/);
  assert.match(planOnlyPrompt, /plan_only/);

  const pushPrompt = buildHerdrTaskPrompt(task, "/tmp/context-graph", sanitizeHerdrFlowParams({ closeout: "auto_push" }));
  assert.match(pushPrompt, /同步执行 `git push`/);
  assert.match(pushPrompt, /--auto-push/);
  assert.match(pushPrompt, /502/);

  const withFlow = buildHerdrTaskPrompt(
    task,
    "/tmp/context-graph",
    sanitizeHerdrFlowParams({
      mode: "decompose",
      isolation: "worktree",
      host: "ubuntu1",
      verify: "npm test",
      paths: "src/server/",
    }),
  );
  assert.match(withFlow, /队形（mode）：`decompose`/);
  assert.match(withFlow, /隔离（isolation）：`worktree`/);
  assert.match(withFlow, /目标主机（host）：`ubuntu1`/);
  assert.match(withFlow, /验收命令（verify）：`npm test`/);
  assert.match(withFlow, /允许\/关注路径（paths）：`src\/server\/`/);
});

test("dispatchTask launches coding-agent interactively in Herdr at repoPath with HFLOW_WORKER=0 and supports live-status/send/mark-done", async (t) => {
  const repoDir = mkdtempSync(join(tmpdir(), "opc-herdr-direct-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  const { taskPlanning } = makeStore();
  const created = taskPlanning.createTask({
    project: "context-graph",
    title: "修复 Zone 1 切回匹配",
    description: "项目级作用域过滤",
    status: "todo",
  });

  const calls: Array<{ file: string; args: string[] }> = [];
  let tabId: string | undefined;
  const execFn: DirectExecFn = async (file, args) => {
    calls.push({ file, args });
    if (args[0] === "ls") {
      return { stdout: JSON.stringify({ spaces: [{ id: "spcg", name: "context-graph", folder: repoDir, tabs: tabId ? [{ id: tabId, terminals: [{ terminal: "t99" }] }] : [] }] }), stderr: "" };
    }
    if (args[0] === "run") {
      tabId = args.find((arg) => arg.startsWith("herdr.tab="))?.slice("herdr.tab=".length);
      return { stdout: JSON.stringify({ address: "t99" }), stderr: "" };
    }
    if (args[0] === "get") {
      return { stdout: JSON.stringify({ state: "live", status: "working" }), stderr: "" };
    }
    if (args[0] === "read") {
      return { stdout: "Claude Code working on src/router.ts...", stderr: "" };
    }
    if (args[0] === "send") {
      return { stdout: "ok", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    execFn,
    whichFn: (cmd) => (cmd === "agy" || cmd === "claude" ? `/usr/local/bin/${cmd}` : null),
  });

  const { task, dispatch } = await service.dispatchTask(created.id, {
    executorId: "agent:agy",
    herdrFlow: { mode: "pair", isolation: "worktree" },
  });

  assert.equal(task.status, "in_progress");
  assert.equal(dispatch.channel, "herdr_coding_agent");
  assert.equal(dispatch.herdrTerminal, "t99");
  assert.ok(dispatch.herdrSpaceId && dispatch.herdrSpaceId.length > 0);
  assert.equal(dispatch.repoPath, repoDir);

  const runCall = calls.find((c) => c.args[0] === "run");
  assert.ok(runCall);
  assert.ok(runCall.args.includes("--cwd"));
  assert.ok(runCall.args.includes(repoDir));
  assert.ok(runCall.args.some((arg) => arg.includes("HFLOW_WORKER=0") && arg.includes(".zshrc")));
  assert.ok(runCall.args.includes("/usr/local/bin/agy"));
  assert.equal(runCall.args.includes("--mode"), false);
  assert.ok(runCall.args.includes("--settings"));
  const settingsIdx = runCall.args.indexOf("--settings");
  const parsedSettings = JSON.parse(runCall.args[settingsIdx + 1] ?? "{}") as { trustedWorkspaces?: string[] };
  assert.ok(parsedSettings.trustedWorkspaces?.includes(repoDir));
  assert.ok(runCall.args.includes("-i"));

  const live = await service.readLiveStatus(created.id);
  assert.equal(live.status, "running");
  assert.match(live.screen, /src\/router\.ts/);

  await service.sendFollowup(created.id, "顺便补一个回归测试");
  const sendCall = calls.find((c) => c.args[0] === "send");
  assert.ok(sendCall);
  assert.equal(sendCall.args.includes("--force"), false);
  assert.equal(sendCall.args[1], "t99");

  const done = await service.markDone(created.id);
  assert.equal(done.stage, "finish");
  assert.equal(done.task.status, "done");
  assertTabCleaned(taskPlanning, created.id, calls.filter((c) => isCleanupCommand(c.args)).map((c) => c.args), false);
});

function makeCleanupFixture(t: TestContext, autoCleanupHerdrTab = true) {
  const { db, taskPlanning } = makeStore();
  t.after(() => db.close());
  const repoDir = mkdtempSync(join(tmpdir(), "opc-tab-cleanup-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const pipeline = new ExecutionPipelineService({ db, taskPlanning });
  pipeline.setDeliverySettings({ autoCleanupHerdrTab });
  const task = taskPlanning.createTask({ project: "demo", title: "Herdr cleanup", status: "todo" });
  const calls: string[][] = [];
  let tabId: string | undefined;
  let runCount = 0;
  let shared = false;
  let layoutAvailable = true;
  let coreAvailable = true;
  let tabOpen = false;
  let terminalLive = false;
  let spaceId = "sp-demo";
  let currentSha = "1111111000000000000000000000000000000001";
  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    getDeliveryPolicy: (project, closeout) => pipeline.resolveEffectiveDeliveryPolicy(project, closeout),
    whichFn: (cmd) => cmd === "agy" ? "/usr/local/bin/agy" : null,
    execFn: async (file, args) => {
      calls.push(args);
      if (file === "git") {
        if (args.includes("rev-parse")) return { stdout: `${currentSha}\n`, stderr: "" };
        if (args.includes("--show-current")) return { stdout: "main\n", stderr: "" };
        if (args.includes("log")) return { stdout: `${currentSha}\x1ffeat: finish task\n`, stderr: "" };
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "run") {
        tabId = args.find((arg) => arg.startsWith("herdr.tab="))?.slice("herdr.tab=".length);
        spaceId = args.find((arg) => arg.startsWith("herdr.space="))!.slice("herdr.space=".length);
        tabOpen = true;
        terminalLive = true;
        return { stdout: JSON.stringify({ address: `t${++runCount}` }), stderr: "" };
      }
      if (args[0] === "ls" && args.includes("--json")) {
        if (!coreAvailable) throw new Error("core unavailable");
        return { stdout: JSON.stringify({ terminals: terminalLive ? [{ address: `t${runCount}`, state: "live" }] : [] }), stderr: "" };
      }
      if (args[0] === "get") {
        if (!coreAvailable || !terminalLive) throw new Error("terminal unavailable");
        return { stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
      }
      if (args[0] === "ls") {
        if (!layoutAvailable) throw new Error("desktop layout unavailable");
        const terminals = [{ terminal: `t${runCount}` }];
        if (shared) terminals.push({ terminal: "t-user" });
        return {
          stdout: JSON.stringify({ spaces: [{ id: spaceId, name: "demo", folder: repoDir, tabs: tabOpen ? [{ id: tabId, terminals }] : [] }] }),
          stderr: "",
        };
      }
      if (args[0] === "kill") terminalLive = false;
      if (args[1] === "tab.close") tabOpen = false;
      return { stdout: "", stderr: "" };
    },
  });
  return {
    taskPlanning, task, service, calls,
    board: () => new ExecutionPipelineService({ db, taskPlanning, getHerdrWorkspaces: () => service.readWorkspaces() }).getFourStageBoard(),
    dispatch: () => service.dispatchTask(task.id, { executorId: "agent:agy" }),
    shareTab: () => { shared = true; },
    hideLayout: () => { layoutAvailable = false; },
    hideCore: () => { coreAvailable = false; },
    closeInDesktop: (keepProcess = false) => { tabOpen = false; terminalLive = keepProcess; },
    landCommit: () => { currentSha = "2222222000000000000000000000000000000002"; },
  };
}

test("external close is visible on the board, old project can be opened, and a fresh workspace keeps task history", async (t) => {
  const fx = makeCleanupFixture(t);
  const first = (await fx.dispatch()).dispatch;
  const lookup = async () => (await fx.service.readWorkspaces())(fx.task.id, first);
  assert.equal((await lookup()).tab, "open");
  fx.closeInDesktop(true);
  assert.equal((await lookup()).tab, "closed");
  assert.equal((await lookup()).process, "live");
  fx.closeInDesktop();
  const presence = await lookup();
  assert.equal(presence.process, "ended");
  const board = await fx.board();
  assert.equal(board.stages.working.find((task) => task.id === fx.task.id)?.pipeline.workspacePresence?.tab, "closed");
  await fx.service.focusWorkspace(fx.task.id, herdrWorkspaceKey(first));
  assert.deepEqual(fx.calls.at(-1), ["do", "space.select", "--id", first.herdrSpaceId]);
  fx.landCommit();
  const ended = await fx.service.readLiveStatus(fx.task.id);
  assert.equal(ended.status, "stopped");
  assert.notEqual(ended.delivery?.state, "merged");
  const replacement = await fx.service.dispatchTask(fx.task.id, { newWorkspace: true, expectedWorkspace: herdrWorkspaceKey(first) });
  assert.notEqual(replacement.dispatch.herdrSpaceId, first.herdrSpaceId);
  assert.notEqual(replacement.dispatch.herdrTabId, first.herdrTabId);
  assert.equal(extractTaskPipelineMetadata(replacement.task.metadata).previousWorkspaces?.[0]?.herdrTerminal, first.herdrTerminal);
  await assert.rejects(fx.service.closeTaskHerdrTab(fx.task.id, { force: true, expectedWorkspace: herdrWorkspaceKey(first) }), /工作区已经变化/);
  assert.equal(fx.calls.filter(isCleanupCommand).length, 0);
});

test("an unreachable desktop and core leave the dispatch retryable and do not report a successful close", async (t) => {
  const fx = makeCleanupFixture(t);
  const first = (await fx.dispatch()).dispatch;
  fx.hideLayout();
  fx.hideCore();
  const presence = (await fx.service.readWorkspaces())(fx.task.id, first);
  assert.deepEqual([presence.tab, presence.process], ["unknown", "unknown"]);
  assert.equal((await fx.service.readLiveStatus(fx.task.id)).rawState, "unknown");
  await assert.rejects(fx.service.closeTaskHerdrTab(fx.task.id, { force: true }), /尚未确认关闭/);
  assert.notEqual(extractTaskPipelineMetadata(fx.taskPlanning.getTask(fx.task.id).metadata).directDispatch?.herdrTabCleaned, true);
});

test("workspace lookup preserves uncertainty on a disconnected host and rejects a terminal belonging to another task", async (t) => {
  const fx = makeCleanupFixture(t);
  const { dispatch } = await fx.dispatch();
  const lookup = await readHerdrWorkspaces(async (file) => ({
    stdout: JSON.stringify(file === "desktop" ? { spaces: [{
      id: "sp", tabs: [{ id: "tab", terminals: [{ terminal: "t1" }] }],
    }] } : { terminals: [{ address: "t1", state: "live", labels: { "opc.task": "different-task" } }], machines: [{ name: "remote", status: "offline" }] }),
    stderr: "",
  }), "desktop", "core", {});
  const reused = lookup(fx.task.id, { ...dispatch, herdrTerminal: "t1" });
  assert.equal(reused.tab, "closed");
  assert.equal(reused.process, "ended");
  assert.equal(lookup(fx.task.id, { ...dispatch, herdrTerminal: "remote/t1" }).process, "unknown");
});

test("stop cleans up the direct terminal and tab and does not repeat cleanup", async (t) => {
  const { task, taskPlanning, service, calls, dispatch } = makeCleanupFixture(t);
  await dispatch();
  assert.equal((await service.stopTask(task.id)).stopped, true);
  assertTabCleaned(taskPlanning, task.id, calls.filter(isCleanupCommand), false);
  await service.closeTaskHerdrTab(task.id);
  assertTabCleaned(taskPlanning, task.id, calls.filter(isCleanupCommand), false);
});

test("re-dispatch cleans up the previous tab before launching the replacement", async (t) => {
  const { dispatch, calls } = makeCleanupFixture(t);
  const previous = (await dispatch()).dispatch;
  const replacement = (await dispatch()).dispatch;
  assert.deepEqual(calls.filter((args) => args[0] === "run" || isCleanupCommand(args)).map((args) => args[0] === "run" ? ["run"] : args), [
    ["run"],
    ["kill", previous.herdrTerminal],
    ["do", "tab.close", "--id", previous.herdrTabId, "--confirmed"],
    ["run"],
  ]);
  assert.notEqual(replacement.herdrTerminal, previous.herdrTerminal);
  assert.notEqual(replacement.herdrTabCleaned, true);
});

test("delayed cleanup deduplicates requests for the same dispatch", async (t) => {
  const { task, taskPlanning, service, dispatch, calls } = makeCleanupFixture(t);
  await dispatch();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await service.closeTaskHerdrTab(task.id, { delayMs: 100 });
  await service.closeTaskHerdrTab(task.id, { delayMs: 50 });
  t.mock.timers.tick(99);
  await nextTurn();
  assert.deepEqual(calls.filter(isCleanupCommand), []);
  t.mock.timers.tick(1);
  await nextTurn();
  assertTabCleaned(taskPlanning, task.id, calls.filter(isCleanupCommand), false);
});

test("delayed cleanup leaves the replacement dispatch alone", async (t) => {
  const { task, taskPlanning, service, dispatch, calls } = makeCleanupFixture(t);
  await dispatch();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await service.closeTaskHerdrTab(task.id, { delayMs: 100 });
  const { dispatch: replacement } = await dispatch();
  const start = calls.length;
  t.mock.timers.tick(100);
  await nextTurn();
  assert.deepEqual(calls.slice(start).filter(isCleanupCommand), []);
  const fresh = taskPlanning.getTask(task.id);
  const { directDispatch } = extractTaskPipelineMetadata(fresh.metadata, fresh.sourceRef);
  assert.equal(directDispatch?.herdrTerminal, replacement.herdrTerminal);
  assert.notEqual(directDispatch?.herdrTabCleaned, true);
});

test("disabled automatic cleanup leaves the tab open until an authenticated forced close", async (t) => {
  const { task, taskPlanning, service, dispatch, calls, landCommit } = makeCleanupFixture(t, false);
  await dispatch();
  landCommit();
  assert.deepEqual((await service.reconcileActiveDispatches()).autoFinished, [task.id]);
  assert.equal(taskPlanning.getTask(task.id).status, "done");
  assert.deepEqual(calls.filter(isCleanupCommand), []);

  const app = new Hono();
  app.onError((err, c) => c.json({ error: err.message }, err instanceof ApiError ? err.status as 401 : 500));
  registerHerdrDirectDispatchRoutes(app, service, (c) => {
    if (!c.req.header("Cookie")) throw new ApiError(401, "auth", "cookie required");
    return { id: "u1" };
  });
  const url = `/api/opc/pipeline/tasks/${task.id}/close-tab`;
  assert.equal((await app.request(url, { method: "POST" })).status, 401);
  assert.deepEqual(calls.filter(isCleanupCommand), []);
  const res = await app.request(url, { method: "POST", headers: { Cookie: "session=test" } });
  assert.equal(res.status, 200);
  assertTabCleaned(taskPlanning, task.id, calls.filter(isCleanupCommand));
});

test("forced cleanup kills only the task terminal when its tab contains another terminal", async (t) => {
  const { task, service, dispatch, shareTab, calls } = makeCleanupFixture(t);
  const { dispatch: direct } = await dispatch();
  shareTab();
  const start = calls.length;
  const result = await service.closeTaskHerdrTab(task.id, { force: true });
  assert.equal(result.killedTerminal, true);
  assert.equal(result.closedTab, false);
  const cleanupCalls = calls.slice(start);
  assert.deepEqual(cleanupCalls.filter(isCleanupCommand), [["kill", direct.herdrTerminal]]);
  assert.ok(cleanupCalls.findIndex((args) => args[0] === "ls") >= 0);
  assert.ok(cleanupCalls.findIndex((args) => args[0] === "ls") < cleanupCalls.findIndex((args) => args[0] === "kill"));
});

test("dispatchTask sends directly to chosen Agent Home Bot and exposes HTTP routes cleanly", async () => {
  const { taskPlanning } = makeStore();
  const created = taskPlanning.createTask({
    project: "stock-research",
    title: "检查 4090 模型推理",
    description: "核对量化接口",
    status: "todo",
  });

  const sentPayloads: Array<{ botId: string; input: string }> = [];
  const fakeHome = {
    bots: async () => [{ id: "bot_4090", name: "4090 bot" }],
    send: async (botId: string, input: string) => {
      sentPayloads.push({ botId, input });
      return { id: "bt-1", targetBotId: botId, input, status: "running", attempt: 1, updatedAt: new Date().toISOString() };
    },
    read: async (id: string) => ({
      id,
      targetBotId: "bot_4090",
      input: "x",
      status: "completed",
      attempt: 1,
      updatedAt: new Date().toISOString(),
      result: "4090 推理验证通过",
    }),
  } as unknown as StageHomeClient;

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    homeClient: fakeHome,
    execFn: async () => ({ stdout: "", stderr: "" }),
    whichFn: () => null,
  });

  const app = new Hono();
  registerHerdrDirectDispatchRoutes(app, service, () => ({ id: "u1" }));

  const execRes = await app.request("/api/opc/pipeline/executors");
  assert.equal(execRes.status, 200);
  const execJson = (await execRes.json()) as { executors: Array<{ id: string }> };
  assert.deepEqual(execJson.executors.map((e) => e.id), ["bot:bot_4090"]);

  const dispatchRes = await app.request(`/api/opc/pipeline/tasks/${created.id}/dispatch-herdr`, {
    method: "POST",
    body: JSON.stringify({ executorId: "bot:bot_4090" }),
  });
  assert.equal(dispatchRes.status, 200);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0]?.botId, "bot_4090");

  const statusRes = await app.request(`/api/opc/pipeline/tasks/${created.id}/live-status`);
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as { status: string; screen: string };
  assert.equal(statusJson.status, "done");
  assert.match(statusJson.screen, /4090 推理验证通过/);
});

test("KNOWN_CODING_AGENTS passes official session-trust flags for all 9 coding agents", () => {
  const byCmd = new Map(KNOWN_CODING_AGENTS.map((a) => [a.command, a]));
  const cwd = "/Users/penglei/developer/ai-github/sample-repo";

  const claudeSpec = byCmd.get("claude")!;
  assert.equal(claudeSpec.launchMode, "print_session");
  const claudeArgs = claudeSpec.buildInteractiveArgs("hello", cwd, { sessionId: "11111111-1111-1111-1111-111111111111" });
  assert.ok(claudeArgs.includes("-p"));
  assert.ok(claudeArgs.includes("--dangerously-skip-permissions"));
  assert.ok(claudeArgs.includes("--session-id"));
  const claudeResume = claudeSpec.buildResumeArgs!("next step", cwd, "11111111-1111-1111-1111-111111111111");
  assert.ok(claudeResume.includes("-p"));
  assert.ok(claudeResume.includes("--resume"));

  const agyArgs = byCmd.get("agy")!.buildInteractiveArgs("hello", cwd);
  assert.equal(agyArgs.includes("--mode"), false);
  assert.ok(agyArgs.includes("--settings"));
  assert.ok(agyArgs.includes("-i"));

  const codexArgs = byCmd.get("codex")!.buildInteractiveArgs("hello", cwd);
  assert.ok(codexArgs.includes("--no-daemon"));
  assert.ok(codexArgs.includes("-c"));
  assert.ok(codexArgs.some((a) => a.includes(`projects."${cwd}".trust_level="trusted"`)));

  const cursorArgs = byCmd.get("cursor-agent")!.buildInteractiveArgs("hello", cwd);
  assert.ok(cursorArgs.includes("--trust"));
  assert.ok(cursorArgs.includes("--workspace"));
  assert.ok(cursorArgs.includes(cwd));
  assert.ok(cursorArgs.includes("disabled"));
  assert.equal(cursorArgs.includes("off"), false);

  const grokArgs = byCmd.get("grok")!.buildInteractiveArgs("hello", cwd);
  assert.ok(grokArgs.includes("--always-approve"));
  assert.ok(grokArgs.includes("disabled"));
  assert.equal(grokArgs.includes("off"), false);
  assert.ok(grokArgs.includes("--cwd"));
  assert.ok(grokArgs.includes(cwd));

  const ompArgs = byCmd.get("omp")!.buildInteractiveArgs("hello", cwd);
  assert.ok(ompArgs.includes("--auto-approve"));
  assert.ok(ompArgs.includes(`--cwd=${cwd}`));

  const piArgs = byCmd.get("pi")!.buildInteractiveArgs("hello", cwd);
  assert.ok(piArgs.includes("--approve"));

  const geminiArgs = byCmd.get("gemini")!.buildInteractiveArgs("hello", cwd);
  assert.ok(geminiArgs.includes("--skip-trust"));
  assert.ok(geminiArgs.includes("--yolo"));
  assert.ok(geminiArgs.includes("-i"));

  const opencodeArgs = byCmd.get("opencode")!.buildInteractiveArgs("hello", cwd);
  assert.equal(opencodeArgs[0], cwd);
  assert.ok(opencodeArgs.includes("--prompt"));
});

test("extractPendingCloseoutRunId and extractPrUrlFromText detect plan_ready runs and PR links", () => {
  const sampleScreen = [
    "收尾计划（仅计划，未自动提交/推送）",
    "已生成 hflow closeout --run run-a6e93d439264 计划 (status: plan_ready, plan_only: true)：",
    "如需落盘提交，请回复授权后执行 hflow closeout --run run-a6e93d439264 --apply。",
  ].join("\n");
  assert.equal(extractPendingCloseoutRunId(sampleScreen), "run-a6e93d439264");
  assert.equal(extractPendingCloseoutRunId("all good, committed fd455a4"), null);
  assert.equal(
    extractPrUrlFromText("Opened PR: https://github.com/magele758/agent-chatroom/pull/42 ready for review"),
    "https://github.com/magele758/agent-chatroom/pull/42",
  );
});

test("ExecutionPipelineService persists global delivery settings, per-repo overrides, and resolves policy precedence", async () => {
  const { db, taskPlanning } = makeStore();
  const pipeline = new ExecutionPipelineService({ db, taskPlanning });

  const defaults = pipeline.getDeliverySettings();
  assert.equal(defaults.defaultCloseoutMode, "auto_merge");
  assert.equal(defaults.qualityGate, "verify_and_audit");
  assert.equal(defaults.autoSyncFinish, true);

  const updated = pipeline.setDeliverySettings({
    defaultCloseoutMode: "auto_merge_push",
    qualityGate: "verify_only",
    autoFallbackApply: false,
  });
  assert.equal(updated.defaultCloseoutMode, "auto_merge_push");
  assert.equal(updated.qualityGate, "verify_only");
  assert.equal(updated.autoFallbackApply, false);

  pipeline.setRepoPolicy("core/protected", {
    closeoutMode: "open_pr",
    defaultVerifyCommand: "npm run typecheck && npm test",
  });

  const globalResolved = pipeline.resolveEffectiveDeliveryPolicy("daily/repo");
  assert.equal(globalResolved.closeoutMode, "auto_merge_push");
  assert.equal(globalResolved.autoPush, true);
  assert.equal(globalResolved.source, "global");

  const repoResolved = pipeline.resolveEffectiveDeliveryPolicy("core/protected");
  assert.equal(repoResolved.closeoutMode, "open_pr");
  assert.equal(repoResolved.protectedRepo, true);
  assert.equal(repoResolved.defaultVerifyCommand, "npm run typecheck && npm test");
  assert.equal(repoResolved.source, "repo");

  const taskResolved = pipeline.resolveEffectiveDeliveryPolicy("core/protected", "plan_only");
  assert.equal(taskResolved.closeoutMode, "manual");
  assert.equal(taskResolved.source, "task");

  const app = new Hono();
  registerExecutionPipelineRoutes(app, pipeline, () => ({ id: "u1" }));
  const getRes = await app.request("/api/opc/pipeline/delivery-settings");
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { settings: { defaultCloseoutMode: string }; repoPolicies: Array<{ repo: string }> };
  assert.equal(getBody.settings.defaultCloseoutMode, "auto_merge_push");
  assert.equal(getBody.repoPolicies[0]?.repo, "core/protected");

  const putRes = await app.request("/api/opc/pipeline/delivery-settings", {
    method: "PUT",
    body: JSON.stringify({ defaultCloseoutMode: "auto_merge", qualityGate: "verify_and_audit" }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(pipeline.getDeliverySettings().defaultCloseoutMode, "auto_merge");
});

test("reconcileActiveDispatches auto-finishes landed commits and applyCloseout enforces verify gate before --apply", async (t) => {
  const { taskPlanning } = makeStore();
  const repoDir = mkdtempSync(join(tmpdir(), "opc-reconcile-test-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = "09fb462000000000000000000000000000000001";
  const landedSha = "fd455a4000000000000000000000000000000002";
  let currentSha = baseSha;
  let dirtyOutput = " M src/cli.ts\n";
  let screenOutput =
    "收尾计划（仅计划，未自动提交/推送）\n已生成 hflow closeout --run run-a6e93d439264 计划 (status: plan_ready, plan_only: true)\n请回复授权后执行 hflow closeout --run run-a6e93d439264 --apply";
  let verifyShouldPass = false;
  const hflowCalls: string[][] = [];
  const finishedTasks: string[] = [];
  const cleanupCommands: string[][] = [];

  let tabId: string | undefined;
  const execFn: DirectExecFn = async (file, args) => {
    if (isCleanupCommand(args)) cleanupCommands.push(args);
    if (file === "git") {
      if (args.includes("rev-parse")) return { stdout: `${currentSha}\n`, stderr: "" };
      if (args.includes("--show-current")) return { stdout: "main\n", stderr: "" };
      if (args.includes("log")) return { stdout: `${currentSha}\x1ffeat(kit): add doctor command\n`, stderr: "" };
      if (args.includes("status")) return { stdout: dirtyOutput, stderr: "" };
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "ls") return { stdout: JSON.stringify({ spaces: [{ id: "sp-demo", folder: repoDir, tabs: tabId ? [{ id: tabId, terminals: [{ terminal: "t77" }] }] : [] }] }), stderr: "" };
    if (args[0] === "run") {
      tabId = args.find((arg) => arg.startsWith("herdr.tab="))?.slice("herdr.tab=".length);
      return { stdout: JSON.stringify({ address: "t77" }), stderr: "" };
    }
    if (args[0] === "get") return { stdout: JSON.stringify({ state: "live", status: "idle" }), stderr: "" };
    if (args[0] === "read") return { stdout: screenOutput, stderr: "" };
    if (file.endsWith("hflow") || args.includes("closeout")) {
      hflowCalls.push(args);
      currentSha = landedSha;
      dirtyOutput = "";
      return { stdout: JSON.stringify({ ok: true, commitSha: landedSha }), stderr: "" };
    }
    if (file === "/bin/zsh" || file === "/bin/sh") {
      if (!verifyShouldPass) {
        const err = new Error("npm test failed") as Error & { stdout?: string; stderr?: string };
        err.stderr = "1 failing test";
        throw err;
      }
      return { stdout: "17/17 PASS", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  const created = taskPlanning.createTask({
    project: "opc-commerce-kit",
    title: "Add CLI doctor diagnostics command",
    description: "Add doctor subcommand",
    verifyCommand: "npm test",
    status: "todo",
  });

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    execFn,
    whichFn: (cmd) => (cmd === "agy" ? "/usr/local/bin/agy" : null),
    hflowBin: "/usr/local/bin/hflow",
    onTaskFinished: (id) => {
      finishedTasks.push(id);
    },
  });

  const { dispatch } = await service.dispatchTask(created.id, { executorId: "agent:agy" });
  assert.equal(dispatch.baseSha, baseSha);
  assert.equal(dispatch.baseBranch, "main");

  // 1) Read live status detects awaiting_closeout + pendingRunId
  const awaiting = await service.readLiveStatus(created.id);
  assert.equal(awaiting.delivery?.state, "awaiting_closeout");
  assert.equal(awaiting.delivery?.pendingRunId, "run-a6e93d439264");
  assert.deepEqual(awaiting.delivery?.dirtyFiles, ["src/cli.ts"]);

  // 2) applyCloseout MUST refuse to merge if verifyCommand fails
  await assert.rejects(
    () => service.applyCloseout(created.id),
    (err: unknown) => (err as { code?: string }).code === "verify_failed",
  );
  assert.equal(hflowCalls.length, 0);

  // 3) Once verifyCommand passes, applyCloseout runs hflow closeout --run ... --apply and transitions to Finish
  verifyShouldPass = true;
  const applied = await service.applyCloseout(created.id);
  assert.equal(applied.stage, "finish");
  assert.equal(applied.usedRunId, "run-a6e93d439264");
  assert.equal(applied.delivery.commitSha, landedSha);
  assert.equal(hflowCalls.length, 1);
  assert.ok(hflowCalls[0]?.includes("--apply"));
  assert.equal(taskPlanning.getTask(created.id).status, "done");
  assertTabCleaned(taskPlanning, created.id, cleanupCommands.splice(0));
  assert.deepEqual(finishedTasks, [created.id]);

  // 4) Second task: agent already auto-merged & cleaned -> reconcileActiveDispatches auto-finishes it
  currentSha = baseSha;
  dirtyOutput = "";
  screenOutput = "committed cleanly";
  const created2 = taskPlanning.createTask({
    project: "opc-commerce-kit",
    title: "Auto-merged task",
    status: "todo",
  });
  await service.dispatchTask(created2.id, { executorId: "agent:agy" });
  currentSha = landedSha;
  const sweep = await service.reconcileActiveDispatches();
  assert.equal(sweep.checked, 1);
  assert.deepEqual(sweep.autoFinished, [created2.id]);
  assert.equal(taskPlanning.getTask(created2.id).status, "done");
  assertTabCleaned(taskPlanning, created2.id, cleanupCommands);
});

test("reverse callback hook authenticates per-task token without cookie, enforces Git truth, and reconciles Bots & PRs", async (t) => {
  const { db, taskPlanning } = makeStore();
  const repoDir = mkdtempSync(join(tmpdir(), "opc-hook-test-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = "1111111000000000000000000000000000000001";
  const mergedSha = "2222222000000000000000000000000000000002";
  let currentSha = baseSha;
  let dirtyOut = " M src/app.ts\n";
  let capturedToken = "";
  let capturedCallbackUrl = "";
  let capturedBootstrap = "";
  const finished: string[] = [];
  const cleanupCommands: string[][] = [];

  let tabId: string | undefined;
  const execFn: DirectExecFn = async (file, args) => {
    if (isCleanupCommand(args)) cleanupCommands.push(args);
    if (file === "git") {
      if (args.includes("rev-parse")) return { stdout: `${currentSha}\n`, stderr: "" };
      if (args.includes("--show-current")) return { stdout: "main\n", stderr: "" };
      if (args.includes("log")) return { stdout: `${currentSha}\x1ffeat: ship reverse hook\n`, stderr: "" };
      if (args.includes("status")) return { stdout: dirtyOut, stderr: "" };
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "ls") return { stdout: JSON.stringify({ spaces: [{ id: "sp-demo", folder: repoDir, tabs: tabId ? [{ id: tabId, terminals: [{ terminal: "t88" }] }] : [] }] }), stderr: "" };
    if (args[0] === "run") {
      tabId = args.find((arg) => arg.startsWith("herdr.tab="))?.slice("herdr.tab=".length);
      const lcIdx = args.indexOf("-lc");
      capturedBootstrap = args[lcIdx + 1] ?? "";
      const dashDashIdx = args.indexOf("--", lcIdx);
      capturedCallbackUrl = args[dashDashIdx + 7] ?? "";
      capturedToken = args[dashDashIdx + 8] ?? "";
      return { stdout: JSON.stringify({ address: "t88" }), stderr: "" };
    }
    if (args[0] === "get") return { stdout: JSON.stringify({ state: "finished", status: "done", exit_code: 0 }), stderr: "" };
    if (args[0] === "read") return { stdout: "done", stderr: "" };
    if (file === "gh" && args[0] === "pr" && args[1] === "view") {
      return { stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: mergedSha }, mergedAt: "2026-12-02T15:00:00Z" }), stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  const fakeHome = {
    bots: async () => [{ id: "bot_worker", name: "Worker Bot" }],
    send: async (botId: string, input: string) => ({
      id: "bt-hook-1",
      targetBotId: botId,
      input,
      status: "running",
      attempt: 1,
      updatedAt: new Date().toISOString(),
    }),
    read: async (id: string) => ({
      id,
      targetBotId: "bot_worker",
      input: "x",
      status: "completed",
      attempt: 1,
      updatedAt: new Date().toISOString(),
      result: "Bot 已完成全量验证与交付",
    }),
  } as unknown as StageHomeClient;

  const pipeline = new ExecutionPipelineService({ db, taskPlanning });
  const service = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => repoDir,
    homeClient: fakeHome,
    callbackBaseUrl: "http://127.0.0.1:52328",
    execFn,
    whichFn: (cmd) => (cmd === "agy" ? "/usr/local/bin/agy" : null),
    onTaskFinished: (id) => {
      finished.push(id);
    },
  });

  // Mount BOTH route sets on one app, with cookie guard rejecting unauthenticated /api/opc/pipeline/* calls
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    return c.json({ error: "internal" }, 500);
  });
  const rejectCookie = () => {
    throw new ApiError(401, "auth", "cookie required");
  };
  registerExecutionPipelineRoutes(app, pipeline, rejectCookie);
  registerHerdrDirectDispatchRoutes(app, service, rejectCookie);

  const task1 = taskPlanning.createTask({
    project: "demo-repo",
    title: "Implement reverse hook callback",
    status: "todo",
  });
  const { dispatch } = await service.dispatchTask(task1.id, { executorId: "agent:agy" });
  assert.ok(capturedToken.length >= 32);
  assert.equal(capturedCallbackUrl, `http://127.0.0.1:52328/api/opc/pipeline-hooks/tasks/${task1.id}/callback`);
  assert.match(capturedBootstrap, /OPC_CALLBACK_URL/);
  assert.match(capturedBootstrap, /OPC_CALLBACK_TOKEN/);
  assert.match(capturedBootstrap, /process_exited/);
  assert.ok(dispatch.callbackTokenHash && dispatch.callbackTokenHash !== capturedToken);
  assert.equal(dispatch.promptPreview?.includes(capturedToken), false);

  // 1) Wrong or missing token is rejected with 401
  const badRes = await app.request(`/api/opc/pipeline-hooks/tasks/${task1.id}/callback`, {
    method: "POST",
    headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
    body: JSON.stringify({ event: "merged" }),
  });
  assert.equal(badRes.status, 401);

  // 2) Premature merged callback while dirty uncommitted changes remain -> stays awaiting_closeout
  const prematureRes = await app.request(`/api/opc/pipeline-hooks/tasks/${task1.id}/callback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${capturedToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ event: "merged", summary: "done" }),
  });
  assert.equal(prematureRes.status, 200);
  const prematureJson = (await prematureRes.json()) as { stage: string; delivery: { state: string } };
  assert.equal(prematureJson.stage, "working");
  assert.equal(prematureJson.delivery.state, "awaiting_closeout");

  // 3) After commit lands cleanly, verify_passed + merged callback immediately transitions to Finish!
  t.mock.timers.enable({ apis: ["setTimeout"] });
  currentSha = mergedSha;
  dirtyOut = "";
  const okRes = await app.request(`/api/opc/pipeline-hooks/tasks/${task1.id}/callback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${capturedToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "merged",
      commitSha: mergedSha,
      branch: "main",
      verifyPassed: true,
      auditVerdict: "PASS",
      summary: "已通过测试并合入 main",
    }),
  });
  assert.equal(okRes.status, 200);
  const okJson = (await okRes.json()) as { stage: string; autoFinished: boolean; delivery: { commitSha: string; auditVerdict: string } };
  assert.equal(okJson.stage, "finish");
  assert.equal(okJson.autoFinished, true);
  assert.equal(okJson.delivery.commitSha, mergedSha);
  assert.equal(okJson.delivery.auditVerdict, "PASS");
  assert.equal(taskPlanning.getTask(task1.id).status, "done");
  assert.ok(finished.includes(task1.id));
  assert.deepEqual(cleanupCommands, [], "return HTTP 200 before killing the callback's PTY");
  t.mock.timers.tick(1499);
  assert.deepEqual(cleanupCommands, []);
  t.mock.timers.tick(1);
  await nextTurn();
  assertTabCleaned(taskPlanning, task1.id, cleanupCommands.splice(0));

  // 4) Agent Home Bot completion auto-finishes via reconciler
  const botTask = taskPlanning.createTask({ project: "ops", title: "Bot research task", status: "todo" });
  const { dispatch: botDispatch } = await service.dispatchTask(botTask.id, { executorId: "bot:bot_worker" });
  assert.equal(botDispatch.promptPreview?.includes("Bearer "), false);
  const botSweep = await service.reconcileActiveDispatches();
  assert.ok(botSweep.autoFinished.includes(botTask.id));
  assert.equal(taskPlanning.getTask(botTask.id).status, "done");
  assert.deepEqual(cleanupCommands, []);

  // 5) Open GitHub PR task auto-finishes when gh pr view reports MERGED
  const prTask = taskPlanning.createTask({
    project: "core-protected",
    title: "PR task",
    status: "todo",
  });
  await service.dispatchTask(prTask.id, { executorId: "agent:agy" });
  taskPlanning.updateTask(prTask.id, {
    status: "pr_open",
    prUrl: "https://github.com/magele758/agent-chatroom/pull/99",
  });
  const prSweep = await service.reconcileActiveDispatches();
  assert.ok(prSweep.autoFinished.includes(prTask.id));
  assert.equal(taskPlanning.getTask(prTask.id).status, "done");
  assertTabCleaned(taskPlanning, prTask.id, cleanupCommands.splice(0));

  // 6) Shell-trap process_exited callback immediately reconciles landed commit without waiting for polling
  currentSha = baseSha;
  dirtyOut = "";
  const exitTask = taskPlanning.createTask({
    project: "demo-repo",
    title: "Exit trap test",
    status: "todo",
  });
  await service.dispatchTask(exitTask.id, { executorId: "agent:agy" });
  currentSha = mergedSha;
  const exitRes = await app.request(`/api/opc/pipeline-hooks/tasks/${exitTask.id}/callback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${capturedToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ event: "process_exited", source: "shell_trap", exitCode: 0 }),
  });
  assert.equal(exitRes.status, 200);
  const exitJson = (await exitRes.json()) as { stage: string; autoFinished: boolean };
  assert.equal(exitJson.stage, "finish");
  assert.equal(exitJson.autoFinished, true);
  assert.equal(taskPlanning.getTask(exitTask.id).status, "done");
  assertTabCleaned(taskPlanning, exitTask.id, cleanupCommands);
});

test("detectTerminalScreenOutcome ignores compaction <summary> and prompt constraint echo while catching real failures", () => {
  // Exact screenshot regression: truncated compaction summary ending in </summary>
  const compactionEcho = [
    "6. 执行约束：用 herdr-flow 的 solo 队形；异构独立审计必须为 PASS 才能自动收尾。遇阻断缺陷、验收失败或冲突，保留现场，不提交、不合并。不自动",
    "7. 改动文件：README.md",
    "9. 下一步：重新读取 README 的视频与安装段落，消除首屏矛盾后再送审。",
    "</summary>",
    "✻ Cogitated for 7m 2s · done 13:47",
    "❯",
  ].join("\n");
  assert.equal(detectTerminalScreenOutcome(compactionEcho).kind, "unknown");

  // Complete <summary>...</summary> block + prompt policy line
  const fullSummaryAndPrompt = [
    "<summary>",
    "约束：若验收不通过、存在阻断缺陷或合并冲突，严禁提交或合并。",
    "</summary>",
    "- **硬验收放行模式**：必须跑通 `npm test`，才允许提交合并；验收失败严禁合并。",
    'curl -X POST "$OPC_CALLBACK_URL" -d \'{"event":"verify_failed"}\'',
    "❯",
  ].join("\n");
  assert.equal(detectTerminalScreenOutcome(fullSummaryAndPrompt).kind, "unknown");

  // Genuine post-execution failure report must still be caught
  const realFail = [
    "已运行 npm run typecheck，结果如下：",
    "typecheck 失败：src/server/index.ts(42,5) TS2322",
    "❯",
  ].join("\n");
  const outcome = detectTerminalScreenOutcome(realFail);
  assert.equal(outcome.kind, "failed");
  assert.match(outcome.summary ?? "", /typecheck 失败/);
});

test("readLiveStatus flags unmerged feature branch as awaiting_closeout and applyCloseout merges it back into baseBranch", async (t) => {
  const { taskPlanning } = makeStore();
  const repoDir = mkdtempSync(join(tmpdir(), "opc-feature-merge-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const featureSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  let currentBranch = "main";
  let currentSha = baseSha;
  const gitOps: string[][] = [];

  const execFn: DirectExecFn = async (file, args) => {
    if (file === "git") {
      if (args.includes("rev-parse") && args.includes("--is-inside-work-tree")) return { stdout: "true\n", stderr: "" };
      if (args.includes("--show-current") || args.includes("--abbrev-ref")) return { stdout: `${currentBranch}\n`, stderr: "" };
      if (args.includes("rev-parse") && args.includes("HEAD")) return { stdout: `${currentSha}\n`, stderr: "" };
      if (args.includes("log") && args.some((a) => a.includes("%s"))) return { stdout: `${currentSha}\x1fdocs: update README\n`, stderr: "" };
      if (args.includes("status") && args.some((a) => a.startsWith("--porcelain"))) return { stdout: "", stderr: "" };
      gitOps.push(args.slice(2));
      if (args[2] === "checkout" && args[3] === "main") {
        currentBranch = "main";
        return { stdout: "", stderr: "" };
      }
      if (args[2] === "merge" && args[3] === "--no-edit") {
        currentSha = featureSha;
        return { stdout: "Updating aaa..bbb\nFast-forward\n", stderr: "" };
      }
      if (args[2] === "branch" && args[3] === "-d") {
        return { stdout: "Deleted branch\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "run") return { stdout: "t_feat_1\n", stderr: "" };
    if (args[0] === "get") return { stdout: JSON.stringify({ state: "live", status: { state: "idle" } }), stderr: "" };
    if (args[0] === "read") return { stdout: "已完成 README 修改并提交到特性分支。\n❯\n", stderr: "" };
    return { stdout: "", stderr: "" };
  };

  const service = new HerdrDirectDispatchService({
    taskPlanning,
    execFn,
    whichFn: (cmd) => (cmd === "claude" || cmd === "hc" ? `/usr/local/bin/${cmd}` : null),
    resolveRepoPath: () => repoDir,
  });

  const task = taskPlanning.createTask({
    project: "chromegate",
    title: "GTM README audit: ChromeGate",
    status: "todo",
  });
  await service.dispatchTask(task.id, { executorId: "agent:claude" });

  // Simulate agent committing on a feature branch without merging back to main
  currentBranch = "docs/tsk_feat-gtm-readme";
  currentSha = featureSha;

  const live = await service.readLiveStatus(task.id, { allowAutoFallbackApply: false, allowAutoFinish: true });
  assert.equal(live.delivery?.state, "awaiting_closeout");
  assert.match(live.delivery?.summary ?? "", /尚未合入 main/);
  assert.notEqual(taskPlanning.getTask(task.id).status, "done");

  // applyCloseout should checkout main, merge the feature branch, and delete the temp branch
  const applied = await service.applyCloseout(task.id);
  assert.equal(applied.stage, "finish");
  assert.equal(applied.delivery.state, "merged");
  assert.equal(applied.delivery.branch, "main");
  assert.equal(taskPlanning.getTask(task.id).status, "done");
  assert.deepEqual(gitOps, [
    ["checkout", "main"],
    ["merge", "--no-edit", "docs/tsk_feat-gtm-readme"],
    ["branch", "-d", "docs/tsk_feat-gtm-readme"],
  ]);
});

test("defaultExecutorId persists in deliverySettings, updates scanExecutors immediately even on cache hit, and drives auto dispatch", async (t) => {
  const { db, taskPlanning } = makeStore();
  const repoDir = mkdtempSync(join(tmpdir(), "opc-default-exec-test-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  const spawnedCmds: string[][] = [];
  const execFn: DirectExecFn = async (file, args) => {
    if (file === "git") {
      if (args.includes("rev-parse") && args.includes("--is-inside-work-tree")) return { stdout: "true\n", stderr: "" };
      if (args.includes("rev-parse") && args.includes("HEAD")) return { stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", stderr: "" };
      if (args.includes("branch") && args.includes("--show-current")) return { stdout: "main\n", stderr: "" };
      if (args.includes("status")) return { stdout: "", stderr: "" };
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "ls") return { stdout: "[]", stderr: "" };
    if (args[0] === "run") {
      spawnedCmds.push(args);
      return { stdout: JSON.stringify({ address: "tdef1" }), stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  let pipelineRef: ExecutionPipelineService | null = null;
  const dispatchService = new HerdrDirectDispatchService({
    taskPlanning,
    execFn,
    whichFn: (cmd) => (cmd === "claude" || cmd === "agy" || cmd === "codex" || cmd === "hc" ? `/usr/local/bin/${cmd}` : null),
    resolveRepoPath: () => repoDir,
    getDefaultExecutorId: () => pipelineRef?.getDeliverySettings().defaultExecutorId ?? null,
  });
  const pipeline = new ExecutionPipelineService({
    db,
    taskPlanning,
    getExecutors: () => dispatchService.scanExecutors(false),
  });
  pipelineRef = pipeline;

  // Initially null -> falls back to scan order (agent:claude)
  assert.equal(pipeline.getDeliverySettings().defaultExecutorId, null);
  const initialScan = await dispatchService.scanExecutors(false);
  assert.equal(initialScan.defaultExecutorId, "agent:claude");

  // Persist defaultExecutorId via HTTP PUT -> takes effect immediately on cached scanExecutors and board
  const app = new Hono();
  registerExecutionPipelineRoutes(app, pipeline, () => ({ id: "u1" }));
  const putRes = await app.request("/api/opc/pipeline/delivery-settings", {
    method: "PUT",
    body: JSON.stringify({ defaultExecutorId: "agent:agy" }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(pipeline.getDeliverySettings().defaultExecutorId, "agent:agy");

  const cachedScan = await dispatchService.scanExecutors(false);
  assert.equal(cachedScan.defaultExecutorId, "agent:agy");

  const board = await pipeline.getFourStageBoard();
  assert.equal(board.defaultExecutorId, "agent:agy");
  assert.equal(board.deliverySettings.defaultExecutorId, "agent:agy");

  // Auto dispatch (no explicit executorId) picks agent:agy
  const task = taskPlanning.createTask({ project: "demo", title: "Verify default executor dispatch", status: "todo" });
  const dispatched = await dispatchService.dispatchTask(task.id);
  assert.equal(dispatched.dispatch.executorId, "agent:agy");
  assert.ok(spawnedCmds.at(-1)?.some((arg) => arg.includes("/usr/local/bin/agy")));

  // Setting unavailable/offline default falls back cleanly to first available agent without crashing
  pipeline.setDeliverySettings({ defaultExecutorId: "bot:offline_bot" });
  const fallbackScan = await dispatchService.scanExecutors(false);
  assert.equal(fallbackScan.defaultExecutorId, "agent:claude");

  // Clearing with "auto" or null resets to null
  pipeline.setDeliverySettings({ defaultExecutorId: "auto" });
  assert.equal(pipeline.getDeliverySettings().defaultExecutorId, null);
});

function makeQueueFixture(t: TestContext) {
  const { db, taskPlanning } = makeStore();
  const cwd = mkdtempSync(join(tmpdir(), "opc-dispatch-queue-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runs: string[][] = [];
  const execFn: DirectExecFn = async (_file, args) => {
    if (args[0] === "run") {
      runs.push(args);
      return { stdout: JSON.stringify({ address: `task${runs.length}` }), stderr: "" };
    }
    if (args[0] === "machine") return { stdout: "Ubuntu1 connected\nubuntu2 connected\n", stderr: "" };
    return { stdout: "{}", stderr: "" };
  };
  let pipeline: ExecutionPipelineService;
  const dispatch = new HerdrDirectDispatchService({
    taskPlanning,
    resolveRepoPath: () => cwd,
    whichFn: (cmd) => cmd === "claude" ? "/usr/local/bin/claude" : null,
    herdrAppBin: "/nonexistent/opc-herdr-app",
    execFn,
    getConcurrencyLimit: (machine) => pipeline.resolveMachineConcurrencyLimit(machine),
  });
  const updates: string[] = [];
  pipeline = new ExecutionPipelineService({
    db,
    taskPlanning,
    getExecutors: () => dispatch.scanExecutors(),
    getFleetNodes: async () => [{
      id: "fleet-machine", hostAlias: "fleet-machine", ip: null, os: null, online: false,
      isLocal: false, executorKind: "ssh_tmux", load1: null, ncpu: null, memFreeMb: null,
      gpus: [], availableClis: [], activeHflowJobs: 0,
    }],
    onConcurrencyChanged: async (settings) => {
      await nextTurn();
      updates.push(settings.updatedAt);
    },
    drainQueue: async () => {
      assert.equal(updates.at(-1), pipeline.getConcurrencySettings().updatedAt);
      return dispatch.drainDispatchQueue();
    },
  });
  const app = new Hono();
  app.onError((err, c) => c.json({ error: err.message }, err instanceof ApiError ? err.status as 400 : 500));
  registerExecutionPipelineRoutes(app, pipeline, () => ({ id: "user" }));
  const createTask = (title: string, priority = 5) => taskPlanning.createTask({ project: "demo", title, priority, status: "todo" });
  const recordOf = (id: string) => {
    const task = taskPlanning.getTask(id);
    return extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
  };
  const patch = (value: unknown) => app.request("/api/opc/pipeline/concurrency", { method: "PATCH", body: JSON.stringify(value) });
  return { db, taskPlanning, cwd, runs, dispatch, pipeline, updates, app, createTask, recordOf, patch };
}

test("parallel dispatches reserve slots and drain by priority then FIFO after completion or stop", async (t) => {
  const { dispatch, runs, createTask, recordOf, patch } = makeQueueFixture(t);
  assert.equal((await patch({ defaultMaxConcurrent: 2 })).status, 200);
  const [one, two, early, late, urgent] = [
    createTask("first slot"), createTask("second slot"), createTask("queue first"),
    createTask("queue second"), createTask("queue urgent", 9),
  ];
  const dispatched = await Promise.all([one, two, early, late, urgent].map(({ id }) => dispatch.dispatchTask(id)));
  assert.deepEqual(dispatched.map(({ dispatch }) => dispatch.status), ["running", "running", "queued", "queued", "queued"]);
  assert.equal(dispatched[2].queued, true);
  assert.equal(dispatched[2].task.status, "in_progress");
  assert.equal(runs.length, 2);
  assert.deepEqual([urgent, early, late].map(({ id }) => recordOf(id)?.queuePosition), [1, 2, 3]);
  assert.equal((await dispatch.readLiveStatus(early.id)).status, "queued");
  assert.equal(recordOf(early.id)?.queueHost, "local");
  assert.equal(recordOf(early.id)?.queueLimit, 2);

  await dispatch.markDone(one.id);
  await dispatch.drainDispatchQueue();
  assert.equal(runs.length, 3);
  assert.ok(runs[2].includes(`opc.task=${urgent.id}`));
  assert.deepEqual([early, late].map(({ id }) => recordOf(id)?.queuePosition), [1, 2]);

  await dispatch.stopTask(two.id);
  await dispatch.drainDispatchQueue();
  assert.equal(runs.length, 4);
  assert.ok(runs[3].includes(`opc.task=${early.id}`));
  assert.equal(recordOf(late.id)?.queuePosition, 1);

  await dispatch.stopTask(late.id);
  assert.equal((await dispatch.drainDispatchQueue()).remainingQueued, 0);
  assert.equal(recordOf(late.id)?.status, "stopped");
  assert.equal(runs.length, 4);
});

test("machine limits are independent and PATCH drains only the newly available machine slots", async (t) => {
  const { createTask, patch, dispatch, recordOf, runs, pipeline } = makeQueueFixture(t);
  assert.equal((await patch({ perMachineLimits: { LOCAL: 2, ubuntu1: 1 } })).status, 200);
  const local = [createTask("local first"), createTask("local second"), createTask("local queued")];
  const remote = [createTask("remote first"), createTask("remote queued")];
  const remoteCwd = "/remote-only/workspaces/demo";
  const remoteFlow = { host: " uBuntU1 ", cwd: remoteCwd, paths: "src/server/", skipAudit: true };
  await Promise.all([
    ...local.map(({ id }) => dispatch.dispatchTask(id)),
    ...remote.map(({ id }) => dispatch.dispatchTask(id, { executorId: "agent:claude", herdrFlow: remoteFlow })),
  ]);

  assert.deepEqual(local.map(({ id }) => recordOf(id)?.status), ["running", "running", "queued"]);
  assert.deepEqual(remote.map(({ id }) => recordOf(id)?.status), ["running", "queued"]);
  assert.equal(runs.length, 3);
  const remoteRun = runs.find((args) => args.includes(`opc.task=${remote[0].id}`))!;
  assert.equal(remoteRun[remoteRun.indexOf("--on") + 1], "Ubuntu1");
  assert.equal(remoteRun[remoteRun.indexOf("--cwd") + 1], remoteCwd);
  assert.equal(recordOf(remote[0].id)?.baseSha, null);
  assert.match(recordOf(remote[0].id)?.herdrTerminal ?? "", /^Ubuntu1\//);

  const res = await patch({ perMachineLimits: { UBUNTU1: 2 } });
  assert.equal(res.status, 200);
  const snapshot = await res.json() as PipelineConcurrencySnapshot;
  assert.equal(snapshot.totalActive, 4);
  assert.equal(snapshot.totalQueued, 1);
  assert.deepEqual(snapshot.machines.find(({ machine }) => machine === "Ubuntu1"), {
    machine: "Ubuntu1", limit: 2, activeCount: 2, queuedCount: 0, availableSlots: 0, isCustomLimit: true,
  });
  assert.equal(recordOf(local[2].id)?.status, "queued");
  assert.equal(recordOf(remote[1].id)?.executorId, "agent:claude");
  assert.deepEqual(recordOf(remote[1].id)?.herdrFlowParams, { ...remoteFlow, host: "uBuntU1" });
  assert.equal(runs.at(-1)?.[runs.at(-1)!.indexOf("--on") + 1], "Ubuntu1");
  assert.equal((await pipeline.getFourStageBoard()).concurrency.totalQueued, 1);
});

test("concurrency API persists valid settings, reports machine slots, and resets individual overrides", async (t) => {
  const { db, taskPlanning, patch, app, pipeline, updates } = makeQueueFixture(t);
  const initial = await app.request("/api/opc/pipeline/concurrency");
  assert.equal(initial.status, 200);
  const initialSnapshot = await initial.json() as PipelineConcurrencySnapshot;
  assert.equal(initialSnapshot.settings.defaultMaxConcurrent, DEFAULT_MACHINE_CONCURRENCY_LIMIT);
  assert.deepEqual(initialSnapshot.machines.map(({ machine }) => machine), ["local", "Ubuntu1", "ubuntu2", "fleet-machine"]);

  for (const value of [0, 33, 1.5, "2", null]) {
    assert.equal((await patch({ defaultMaxConcurrent: value })).status, 400);
  }
  assert.equal((await patch({ perMachineLimits: { ubuntu1: 33 } })).status, 400);
  assert.equal(updates.length, 0);

  const saved = await patch({ defaultMaxConcurrent: 32, perMachineLimits: { " AUTO ": 3, win4090: 1, ubuntu1: 4 } });
  assert.equal(saved.status, 200);
  const reloaded = new ExecutionPipelineService({ db, taskPlanning });
  assert.deepEqual(reloaded.getConcurrencySettings(), pipeline.getConcurrencySettings());
  assert.deepEqual(reloaded.getConcurrencySettings().perMachineLimits, { local: 3, win4090: 1, ubuntu1: 4 });
  assert.equal(reloaded.resolveMachineConcurrencyLimit(" auto "), 3);
  assert.equal(reloaded.resolveMachineConcurrencyLimit("UBUNTU1"), 4);

  assert.equal((await patch({ perMachineLimits: { win4090: null, ubuntu1: 0 } })).status, 200);
  assert.equal(reloaded.resolveMachineConcurrencyLimit("win4090"), 32);
  assert.equal(reloaded.resolveMachineConcurrencyLimit("Ubuntu1"), 32);
  assert.deepEqual(reloaded.getConcurrencySettings().perMachineLimits, { local: 3 });
  assert.equal(updates.length, 2);
});

test("the default limit defers Bot sends until a callback releases a slot", async () => {
  const { taskPlanning } = makeStore();
  const sent: string[] = [];
  const homeClient = {
    bots: async () => [{ id: "queue_bot", name: "Queue Bot" }],
    send: async (_bot: string, prompt: string) => {
      sent.push(prompt);
      return { id: `send-${sent.length}`, status: "running" };
    },
  } as unknown as StageHomeClient;
  const service = new HerdrDirectDispatchService({
    taskPlanning,
    homeClient,
    whichFn: () => null,
    execFn: async () => ({ stdout: "", stderr: "" }),
  });
  const tasks = Array.from({ length: DEFAULT_MACHINE_CONCURRENCY_LIMIT + 1 }, (_, index) =>
    taskPlanning.createTask({ project: "demo", title: `Bot task ${index}`, status: "todo" }));
  const result = await Promise.all(tasks.map(({ id }) => service.dispatchTask(id, { executorId: "bot:queue_bot" })));
  assert.equal(result.at(-1)?.queued, true);
  assert.equal(sent.length, DEFAULT_MACHINE_CONCURRENCY_LIMIT);
  const token = /Authorization: Bearer ([a-f0-9]{48})/.exec(sent[0])?.[1];
  assert.ok(token);
  await service.handleCallback(tasks[0].id, token, { event: "completed" });
  await service.drainDispatchQueue();
  assert.equal(sent.length, tasks.length);
  assert.match(sent.at(-1) ?? "", new RegExp(tasks.at(-1)!.id));
});

test("Intake keeps excess analyses in FIFO order and waits for queued jobs", async () => {
  const { db, taskPlanning } = makeStore();
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const service = new IntakeAgentService({
    db,
    board: taskPlanning,
    maxConcurrentIntakeJobs: 1,
    providers: {
      local_pm_cli: {
        kind: "local_pm_cli",
        isAvailable: async () => true,
        converse: async () => ({ reply: "", proposal: null, botName: "test CLI" }),
        analyzeForTodos: async ({ text }) => {
          started.push(text);
          await new Promise<void>((resolve) => release.set(text, resolve));
          return { summary: text, todos: [], botName: "test CLI" };
        },
      },
    },
  });
  const texts = ["Analyze first", "Analyze second", "Analyze third"];
  const jobs = await Promise.all(texts.map((text) => service.submitToTodo("user", { mode: "local_cli", text })));
  await nextTurn();
  assert.deepEqual(started, texts.slice(0, 1));
  assert.deepEqual(jobs.map(({ job }) => job.status), ["analyzing", "analyzing", "analyzing"]);
  const last = service.waitForJob(jobs[2].job.id);
  for (let index = 0; index < jobs.length; index += 1) {
    assert.deepEqual(started, texts.slice(0, index + 1));
    release.get(texts[index])!();
    assert.equal((await service.waitForJob(jobs[index].job.id))?.status, "done");
    await nextTurn();
  }
  assert.equal((await last)?.status, "done");
});
