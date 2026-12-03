import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import type { PipelineExecutorOption } from "./execution-pipeline-types.ts";
import {
  IntakeHerdrCliService,
  buildCliIntakePrompt,
  registerIntakeHerdrCliRoutes,
  type IntakeCliAdmitInput,
} from "./server/intake-herdr-cli.ts";
import { hashCallbackToken, type DirectExecFn, type ExecutorScanResult } from "./server/herdr-direct-dispatch.ts";
import { resolveProjectHerdrSpace } from "./server/herdr-space-router.ts";
import { ApiError } from "./server/logic.ts";

const CURL =
  `curl -fsS --noproxy '*' -X POST "$OPC_INTAKE_TODO_URL" -H "Authorization: Bearer $OPC_INTAKE_TOKEN" -H "Content-Type: application/json" -d`;

interface Call {
  file: string;
  args: string[];
}

function agent(command: string, name = command): PipelineExecutorOption {
  return {
    id: `agent:${command}`,
    kind: "coding_agent",
    name,
    command,
    binPath: `/usr/local/bin/${command}`,
    botId: null,
    description: name,
    available: true,
  };
}

function scanOf(executors: PipelineExecutorOption[], defaultExecutorId: string | null): ExecutorScanResult {
  return { executors, defaultExecutorId, herdrMachines: [], scannedAt: new Date().toISOString() };
}

function setup(t: TestContext, overrides?: {
  executors?: PipelineExecutorOption[];
  defaultExecutorId?: string | null;
  resolveRepoPath?: (project: string) => string | null;
}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
  });
  const repoDir = mkdtempSync(join(tmpdir(), "opc-cli-intake-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const calls: Call[] = [];
  const scans: Array<boolean | undefined> = [];
  const admitted: IntakeCliAdmitInput[] = [];
  const getMode = { current: "live" as "live" | "throw" | "finished" | "error" };
  const live: Array<{ spaceId: string; tabId: string; terminal: string }> = [];
  let seq = 0;
  const executors = overrides?.executors ?? [agent("claude", "Claude Code (claude)"), agent("agy", "Antigravity CLI (agy)")];
  const execFn: DirectExecFn = async (file, args) => {
    calls.push({ file, args: [...args] });
    if (args[0] === "run") {
      const spaceId = args.find((arg) => arg.startsWith("herdr.space="))?.slice("herdr.space=".length) ?? "";
      const tabId = args.find((arg) => arg.startsWith("herdr.tab="))?.slice("herdr.tab=".length) ?? "";
      const terminal = `t${++seq}`;
      live.push({ spaceId, tabId, terminal });
      return { stdout: JSON.stringify({ address: terminal }), stderr: "" };
    }
    if (args[0] === "ls") {
      const spaces = new Map<string, { id: string; tabs: Array<{ id: string; terminals: Array<{ terminal: string }> }> }>();
      for (const item of live) {
        const space = spaces.get(item.spaceId) ?? { id: item.spaceId, tabs: [] };
        space.tabs.push({ id: item.tabId, terminals: [{ terminal: item.terminal }] });
        spaces.set(item.spaceId, space);
      }
      return { stdout: JSON.stringify({ spaces: [...spaces.values()] }), stderr: "" };
    }
    if (args[0] === "kill") {
      const terminal = args[1] ?? "";
      for (let i = live.length - 1; i >= 0; i -= 1) {
        const item = live[i];
        if (item && item.terminal === terminal) live.splice(i, 1);
      }
      return { stdout: "ok", stderr: "" };
    }
    if (args[0] === "do" && args[1] === "tab.close") {
      const id = args[args.indexOf("--id") + 1] ?? "";
      for (let i = live.length - 1; i >= 0; i -= 1) {
        const item = live[i];
        if (item && item.tabId === id) live.splice(i, 1);
      }
      return { stdout: "ok", stderr: "" };
    }
    if (args[0] === "get") {
      if (getMode.current === "throw") throw new Error("hc down");
      if (getMode.current === "finished") return { stdout: JSON.stringify({ state: "finished", status: "done", exit_code: 0 }), stderr: "" };
      if (getMode.current === "error") return { stdout: JSON.stringify({ state: "finished", status: "error", exit_code: 1 }), stderr: "" };
      return { stdout: JSON.stringify({ state: "live", status: "working", exit_code: null }), stderr: "" };
    }
    return { stdout: "ok", stderr: "" };
  };
  const service = new IntakeHerdrCliService({
    db,
    scanExecutors: async (forceRefresh) => {
      scans.push(forceRefresh);
      return scanOf(executors, overrides && "defaultExecutorId" in overrides ? overrides.defaultExecutorId ?? null : executors[0]?.id ?? null);
    },
    resolveRepoPath: overrides?.resolveRepoPath ?? ((project) => (project ? repoDir : null)),
    loadProjectsContext: async () => [
      { name: "demo", repoPath: repoDir },
      { name: "orphan", repoPath: null },
    ],
    admitTodo: async (input) => {
      admitted.push(input);
      return { taskId: `task-${admitted.length}`, project: input.project, title: input.title, stage: "todo" as const };
    },
    callbackBaseUrl: "http://127.0.0.1:52328",
    execFn,
    hcBin: "/fake/hc",
    herdrAppBin: "/fake/herdr-app",
  });
  return { db, service, calls, scans, admitted, repoDir, getMode };
}

function assertNoForce(calls: Call[]) {
  assert.equal(calls.some((call) => call.args.includes("--force")), false);
}

function launchRun(calls: Call[], sessionId: string): Call {
  const run = calls.find((call) => call.args[0] === "run" && call.args.includes(`opc.session=${sessionId}`));
  assert.ok(run);
  return run;
}

function tokenFromRun(args: string[], sessionId: string): string {
  const url = args.find((arg) => arg.includes(`/api/opc/pipeline-hooks/intake/${encodeURIComponent(sessionId)}/todos`));
  assert.ok(url);
  const token = args[args.indexOf(url) + 1] ?? "";
  assert.match(token, /^[0-9a-f]{48}$/);
  return token;
}

test("buildCliIntakePrompt instructs the agent in Chinese and never embeds a raw token", () => {
  const secret = "a".repeat(48);
  const prompt = buildCliIntakePrompt({
    text: "给搜索框补上项目过滤",
    project: "demo",
    cwd: "/work/demo",
    projects: [
      { name: "demo", repoPath: "/work/demo" },
      { name: "orphan", repoPath: null },
    ],
  });
  assert.match(prompt, /给搜索框补上项目过滤/);
  assert.match(prompt, /项目：demo/);
  assert.match(prompt, /工作目录：\/work\/demo/);
  assert.match(prompt, /demo（\/work\/demo）/);
  assert.match(prompt, /orphan（未绑定目录）/);
  assert.match(prompt, /交互式查看真实代码/);
  assert.match(prompt, /拆成可独立交付/);
  assert.match(prompt, /OPC OS Todo/);
  assert.equal(prompt.split(CURL).length, 3);
  assert.match(prompt, /"todos"/);
  assert.match(prompt, /\$OPC_INTAKE_TOKEN/);
  assert.equal(prompt.includes(secret), false);
  assert.match(prompt, /不要把 Token 明文/);
});

test("launchSession injects callback env, stores only the token hash, and passes official trust flags", async (t) => {
  const fx = setup(t);
  const view = await fx.service.launchSession("owner-1", {
    text: "给搜索框补上项目过滤",
    projectHint: "demo",
    executorId: "agent:agy",
  });
  assert.equal(view.status, "running");
  assert.equal(view.executorId, "agent:agy");
  assert.equal(view.executorName, "Antigravity CLI (agy)");
  assert.equal(view.project, "demo");
  assert.equal(view.repoPath, resolve(fx.repoDir));
  assert.equal(view.cleanedTab, false);
  assert.deepEqual(view.createdTasks, []);
  assert.equal(JSON.stringify(view).includes("token"), false);
  assert.deepEqual(fx.scans, [false]);

  const run = launchRun(fx.calls, view.id);
  assert.equal(run.file, "/fake/hc");
  for (const flag of ["--bg", "--json", "--no-parent", "--no-notify", "--cwd"]) {
    assert.ok(run.args.includes(flag), flag);
  }
  assert.ok(run.args.includes(resolve(fx.repoDir)));
  assert.ok(run.args.includes("/bin/zsh"));
  assert.ok(run.args.includes("-lc"));
  assert.ok(run.args.includes("/usr/local/bin/agy"));
  const bootstrap = run.args.find((arg) => arg.includes("export HFLOW_WORKER=0"));
  assert.ok(bootstrap);
  const unsetAt = bootstrap.indexOf("unset AWS_CA_BUNDLE");
  const zshAt = bootstrap.indexOf('source "$HOME/.zshrc"');
  const workerAt = bootstrap.indexOf("export HFLOW_WORKER=0");
  assert.ok(unsetAt >= 0 && unsetAt < zshAt && zshAt < workerAt);
  assert.match(bootstrap, /OPC_INTAKE_SESSION_ID="\$1"/);
  assert.match(bootstrap, /OPC_INTAKE_TODO_URL="\$2"/);
  assert.match(bootstrap, /OPC_INTAKE_TOKEN="\$3"/);
  assert.match(bootstrap, /NODE_EXTRA_CA_CERTS/);

  const token = tokenFromRun(run.args, view.id);
  const prompt = run.args[run.args.lastIndexOf("-i") + 1] ?? "";
  assert.match(prompt, /给搜索框补上项目过滤/);
  assert.equal(prompt.split(CURL).length, 3);
  assert.equal(prompt.includes(token), false);
  assert.equal(bootstrap.includes(token), false);
  assert.equal(view.promptPreview.includes(token), false);
  assert.ok(view.promptPreview.length <= 600);
  assert.match(view.promptPreview, /给搜索框补上项目过滤/);
  const settings = JSON.parse(run.args[run.args.indexOf("--settings") + 1] ?? "{}") as { trustedWorkspaces?: string[] };
  assert.ok(settings.trustedWorkspaces?.includes(view.repoPath));
  assert.ok(run.args.includes("--dangerously-skip-permissions"));
  assert.ok(fx.calls.some((call) => call.args[1] === "tab.rename" && call.args.some((arg) => arg.startsWith("[OPC 需求]"))));
  assertNoForce(fx.calls);

  const row = fx.db.prepare("SELECT * FROM opc_intake_cli_sessions WHERE id = ?").get(view.id) as Record<string, unknown>;
  for (const [key, value] of Object.entries(row)) {
    if (key === "token_hash") {
      assert.equal(value, hashCallbackToken(token));
      assert.notEqual(value, token);
      continue;
    }
    assert.equal(String(value).includes(token), false, key);
  }

  const cols = fx.db.prepare("PRAGMA table_info(opc_intake_cli_sessions)").all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }>;
  const byName = new Map(cols.map((col) => [col.name, col]));
  for (const name of ["owner_id", "status", "executor_id", "executor_name", "project", "repo_path", "herdr_terminal", "herdr_space_id", "herdr_space_name", "herdr_tab_id", "cleaned_tab", "token_hash", "prompt_preview", "created_tasks_json", "created_at", "updated_at"]) {
    assert.equal(Number(byName.get(name)?.notnull), 1, name);
  }
  assert.equal(byName.get("id")?.pk, 1);
  assert.equal(cols.length, 17);
  assert.equal(String(byName.get("cleaned_tab")?.type).toUpperCase(), "INTEGER");
  assert.equal(byName.get("created_tasks_json")?.dflt_value, "'[]'");
  const ddl = fx.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'opc_intake_cli_sessions'").get() as { sql: string };
  assert.doesNotMatch(ddl.sql, /AUTOINCREMENT|BOOLEAN|DATETIME/i);

  const latest = await fx.service.getLatestSession("owner-1");
  assert.equal(latest?.id, view.id);
  assert.equal(latest?.status, "running");
  assert.ok(fx.calls.some((call) => call.file === "/fake/hc" && call.args[0] === "get" && call.args[2] === view.herdrTerminal));
});

test("relaunch closes the previous uncleaned Herdr tab before starting another", async (t) => {
  const fx = setup(t);
  const first = await fx.service.launchSession("owner-1", { text: "第一轮需求", projectHint: "demo", executorId: "agy" });
  const second = await fx.service.launchSession("owner-1", { text: "换成批量导入", projectHint: "demo", executorId: "agent:agy", forceNew: true });
  assert.notEqual(first.id, second.id);
  assert.equal(second.status, "running");
  const killAt = fx.calls.findIndex((call) => call.args[0] === "kill" && call.args[1] === first.herdrTerminal);
  const closeAt = fx.calls.findIndex((call) => call.args[1] === "tab.close" && call.args.includes(first.herdrTabId ?? ""));
  const secondRunAt = fx.calls.findIndex((call) => call.args[0] === "run" && call.args.includes(`opc.session=${second.id}`));
  assert.ok(killAt >= 0);
  assert.ok(closeAt > killAt);
  assert.ok(secondRunAt > closeAt);
  const stale = fx.db.prepare("SELECT status, cleaned_tab FROM opc_intake_cli_sessions WHERE id = ?").get(first.id) as {
    status: string;
    cleaned_tab: number;
  };
  assert.equal(stale.status, "closed");
  assert.equal(Number(stale.cleaned_tab), 1);
  assert.equal((await fx.service.getLatestSession("owner-1"))?.id, second.id);
  assertNoForce(fx.calls);
});

test("createTodosFromHook rejects bad tokens and accepts a single todo or a batch", async (t) => {
  const fx = setup(t);
  const view = await fx.service.launchSession("owner-1", { text: "拆搜索", projectHint: "demo", executorId: "agent:agy" });
  const token = tokenFromRun(launchRun(fx.calls, view.id).args, view.id);

  await assert.rejects(
    () => fx.service.createTodosFromHook(view.id, "not-the-token", { title: "不该写入", description: "nope" }),
    (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === "unauthorized",
  );
  await assert.rejects(
    () => fx.service.createTodosFromHook(view.id, "", { title: "不该写入", description: "nope" }),
    (err: unknown) => err instanceof ApiError && err.status === 401,
  );
  assert.equal(fx.admitted.length, 0);

  const one = await fx.service.createTodosFromHook(view.id, token, { title: "加项目过滤", description: "搜索框按项目过滤" });
  assert.equal(one.ok, true);
  assert.equal(one.sessionId, view.id);
  assert.equal(one.created.length, 1);
  assert.equal(one.created[0]?.stage, "todo");
  assert.equal(fx.admitted[0]?.project, "demo");
  assert.equal(fx.admitted[0]?.sourceRef, `cli-intake:${view.id}#1`);

  const batch = await fx.service.createTodosFromHook(view.id, token, {
    todos: [
      {
        project: "other",
        title: "交付一",
        description: "说明一",
        verifyCommand: "npm test",
        priority: 2,
        tags: ["a", 1, "b"],
        executorId: "agent:agy",
        herdrFlow: { mode: "decompose", isolation: "nope" },
      },
      { title: "交付二", description: "说明二" },
    ],
  });
  assert.equal(batch.created.length, 2);
  assert.equal(fx.admitted[1]?.project, "other");
  assert.equal(fx.admitted[1]?.verifyCommand, "npm test");
  assert.equal(fx.admitted[1]?.priority, 2);
  assert.deepEqual(fx.admitted[1]?.tags, ["a", "b"]);
  assert.equal(fx.admitted[1]?.executorId, "agent:agy");
  assert.deepEqual(fx.admitted[1]?.herdrFlow, { mode: "decompose" });
  assert.equal(fx.admitted[2]?.project, "demo");
  assert.equal((await fx.service.getLatestSession("owner-1"))?.createdTasks.length, 3);

  const before = fx.admitted.length;
  await assert.rejects(
    () => fx.service.createTodosFromHook(view.id, token, { todos: Array.from({ length: 13 }, (_, i) => ({ title: `T${i}`, description: "x" })) }),
    (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "too_many_todos",
  );
  assert.equal(fx.admitted.length, before);

  const blank = await fx.service.launchSession("owner-1", { text: "未指定项目", cwd: fx.repoDir, executorId: "agent:claude" });
  const blankToken = tokenFromRun(launchRun(fx.calls, blank.id).args, blank.id);
  const fallback = await fx.service.createTodosFromHook(blank.id, blankToken, { title: "默认项目待办", description: "没有项目提示" });
  assert.equal(fallback.created[0]?.project, "default");
  assert.equal(fx.admitted.at(-1)?.project, "default");
});

test("sendFollowup and closeSession talk to hc without --force", async (t) => {
  const fx = setup(t);
  const view = await fx.service.launchSession("owner-1", { text: "继续看路由", projectHint: "demo", executorId: "agent:agy" });
  await assert.rejects(
    () => fx.service.sendFollowup("someone-else", view.id, "越权"),
    (err: unknown) => err instanceof ApiError && err.status === 404,
  );
  const sent = await fx.service.sendFollowup("owner-1", view.id, "补一条空结果回归");
  assert.equal(sent.ok, true);
  assert.equal(sent.session.id, view.id);
  const send = fx.calls.find((call) => call.args[0] === "send");
  assert.deepEqual(send?.args, ["send", view.herdrTerminal, "补一条空结果回归"]);
  assert.equal(send?.file, "/fake/hc");

  const closed = await fx.service.closeSession("owner-1", view.id);
  assert.equal(closed.ok, true);
  assert.equal(closed.killedTerminal, true);
  assert.equal(closed.closedTab, true);
  assert.equal(closed.session.status, "closed");
  assert.equal(closed.session.cleanedTab, true);
  assert.ok(fx.calls.some((call) => call.args[0] === "kill" && call.args[1] === view.herdrTerminal));
  assert.ok(fx.calls.some((call) => call.args[1] === "tab.close" && call.args.includes(view.herdrTabId ?? "")));
  await assert.rejects(
    () => fx.service.sendFollowup("owner-1", view.id, "会话已关"),
    (err: unknown) => err instanceof ApiError && err.status === 409,
  );
  assertNoForce(fx.calls);
});

test("routes authenticate the browser session and leave the reverse hook on bearer token", async (t) => {
  const fx = setup(t);
  let authCalls = 0;
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.code, message: error.message }, error.status as 400);
    return c.json({ error: "internal", message: error instanceof Error ? error.message : String(error) }, 500);
  });
  registerIntakeHerdrCliRoutes(app, fx.service, () => {
    authCalls += 1;
    return { id: "owner-1", name: "Ada" };
  });

  const empty = await app.request("/api/opc/intake/cli-session");
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { session: null });
  assert.equal(authCalls, 1);

  const launched = await app.request("/api/opc/intake/cli-launch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "从路由启动", projectHint: "demo", executorId: "agent:agy" }),
  });
  assert.equal(launched.status, 200);
  const launchBody = await launched.json() as { session: { id: string; promptPreview: string } };
  const token = tokenFromRun(launchRun(fx.calls, launchBody.session.id).args, launchBody.session.id);
  assert.equal(JSON.stringify(launchBody).includes(token), false);
  const hook = `/api/opc/pipeline-hooks/intake/${launchBody.session.id}/todos`;
  const authedBeforeHook = authCalls;

  const denied = await app.request(hook, {
    method: "POST",
    headers: { authorization: "Bearer nope", "content-type": "application/json" },
    body: JSON.stringify({ title: "拒绝", description: "no" }),
  });
  assert.equal(denied.status, 401);
  assert.equal((await denied.json() as { error: string }).error, "unauthorized");
  assert.equal(authCalls, authedBeforeHook);

  const headerDenied = await app.request(hook, {
    method: "POST",
    headers: { "X-OPC-Intake-Token": "still-wrong", "content-type": "application/json" },
    body: JSON.stringify({ title: "拒绝", description: "no" }),
  });
  assert.equal(headerDenied.status, 401);

  const created = await app.request(hook, {
    method: "POST",
    headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "路由单条", description: "从 bearer 创建" }),
  });
  assert.equal(created.status, 200);
  assert.equal((await created.json() as { created: unknown[] }).created.length, 1);

  const batched = await app.request(hook, {
    method: "POST",
    headers: { "X-OPC-Intake-Token": token, "content-type": "application/json" },
    body: JSON.stringify({ todos: [{ title: "路由批量", description: "从 header 创建" }] }),
  });
  assert.equal(batched.status, 200);
  const listed = await app.request("/api/opc/intake/cli-session");
  const listedBody = await listed.json() as { session: { createdTasks: unknown[]; status: string } };
  assert.equal(listedBody.session.createdTasks.length, 2);
  assert.equal(listedBody.session.status, "running");

  const sent = await app.request(`/api/opc/intake/cli-session/${launchBody.session.id}/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "路由追问" }),
  });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json() as { ok: boolean; session: { id: string } }).session.id, launchBody.session.id);

  const closed = await app.request(`/api/opc/intake/cli-session/${launchBody.session.id}/close`, { method: "POST" });
  assert.equal(closed.status, 200);
  const closedBody = await closed.json() as { ok: boolean; killedTerminal: boolean; closedTab: boolean; session: { status: string; cleanedTab: boolean } };
  assert.equal(closedBody.ok, true);
  assert.equal(closedBody.killedTerminal, true);
  assert.equal(closedBody.closedTab, true);
  assert.equal(closedBody.session.status, "closed");
  assert.equal(closedBody.session.cleanedTab, true);
  assertNoForce(fx.calls);

  const locked = new Hono();
  locked.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.code, message: error.message }, error.status as 400);
    return c.json({ error: "internal", message: "x" }, 500);
  });
  registerIntakeHerdrCliRoutes(locked, fx.service, () => {
    throw new ApiError(401, "auth", "no cookie");
  });
  const hookOnly = await locked.request(hook, {
    method: "POST",
    headers: { authorization: "Bearer nope", "content-type": "application/json" },
    body: JSON.stringify({ title: "仍然拒绝", description: "no cookie" }),
  });
  assert.equal(hookOnly.status, 401);
  assert.equal((await hookOnly.json() as { error: string }).error, "unauthorized");
});

test("launch picks a coding agent, honors cwd override, and rejects a missing directory or agent", async (t) => {
  const fx = setup(t, {
    executors: [
      { id: "bot:1", kind: "bot", name: "Bot", command: null, binPath: null, botId: "1", description: "bot", available: true },
      agent("claude", "Claude Code (claude)"),
    ],
    defaultExecutorId: "bot:1",
  });
  const view = await fx.service.launchSession("owner-1", { text: "走默认 CLI", projectHint: "demo" });
  const run = launchRun(fx.calls, view.id);
  assert.equal(view.executorId, "agent:claude");
  assert.ok(run.args.includes("/usr/local/bin/claude"));
  assert.ok(run.args.includes("--dangerously-skip-permissions"));
  assert.equal(run.args.includes("--settings"), false);

  const other = mkdtempSync(join(tmpdir(), "opc-cli-intake-cwd-"));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  const overridden = await fx.service.launchSession("owner-1", { text: "指定目录", projectHint: "demo", cwd: other, executorId: "agent:claude" });
  assert.equal(overridden.repoPath, resolve(other));
  assert.ok(launchRun(fx.calls, overridden.id).args.includes(resolve(other)));
  const previous = fx.db.prepare("SELECT status, cleaned_tab FROM opc_intake_cli_sessions WHERE id = ?").get(view.id) as {
    status: string;
    cleaned_tab: number;
  };
  assert.equal(previous.status, "closed");
  assert.equal(Number(previous.cleaned_tab), 1);

  await assert.rejects(
    () => fx.service.launchSession("owner-1", { text: "坏目录", cwd: join(fx.repoDir, "missing") }),
    (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "invalid_repo_path",
  );
  const still = fx.db.prepare("SELECT status, cleaned_tab FROM opc_intake_cli_sessions WHERE id = ?").get(overridden.id) as {
    status: string;
    cleaned_tab: number;
  };
  assert.equal(still.status, "running");
  assert.equal(Number(still.cleaned_tab), 0);

  await assert.rejects(
    () => fx.service.launchSession("owner-1", { text: "没有这个 agent", executorId: "agent:missing", cwd: fx.repoDir }),
    (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "executor_not_available",
  );
  assert.equal((fx.db.prepare("SELECT status FROM opc_intake_cli_sessions WHERE id = ?").get(overridden.id) as { status: string }).status, "running");

  const noAgent = setup(t, { executors: [], defaultExecutorId: null });
  await assert.rejects(
    () => noAgent.service.launchSession("owner-1", { text: "没有任何 CLI", cwd: noAgent.repoDir }),
    (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "executor_not_available",
  );
  assert.equal(noAgent.calls.filter((call) => call.args[0] === "run").length, 0);
});

test("getLatestSession probes hc get and survives a dead Herdr socket", async (t) => {
  const fx = setup(t);
  const view = await fx.service.launchSession("owner-1", { text: "探活", projectHint: "demo", executorId: "agent:agy" });
  fx.getMode.current = "throw";
  const alive = await fx.service.getLatestSession("owner-1");
  assert.equal(alive?.status, "running");
  fx.getMode.current = "finished";
  const finished = await fx.service.getLatestSession("owner-1");
  assert.equal(finished?.status, "closed");
  assert.equal(finished?.cleanedTab, false);
  fx.getMode.current = "error";
  const relaunched = await fx.service.launchSession("owner-1", { text: "再开一轮", projectHint: "demo", executorId: "agent:agy" });
  assert.equal(relaunched.status, "running");
  assert.ok(fx.calls.some((call) => call.args[0] === "kill" && call.args[1] === view.herdrTerminal));
  fx.getMode.current = "error";
  const failed = await fx.service.getLatestSession("owner-1");
  assert.equal(failed?.id, relaunched.id);
  assert.equal(failed?.status, "failed");
});

test("resolveProjectHerdrSpace matches project Space by name first and never hijacks unrelated Space with stale folder", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opc-space-router-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHerdrApp = join(dir, "fake-herdr-app.sh");
  const { writeFileSync, chmodSync } = await import("node:fs");
  writeFileSync(
    fakeHerdrApp,
    `#!/bin/sh
printf '%s\\n' '{"spaces":[{"id":"sp_bazi","name":"bazi-kanban","folder":"/Users/test/agent-chatroom"},{"id":"sp_chat","name":"agent-chatroom","folder":"/Users/test/other-dir"}]}'
`,
  );
  chmodSync(fakeHerdrApp, 0o755);

  const hit = await resolveProjectHerdrSpace({
    workspace: "/Users/test/agent-chatroom",
    project: "opc-os",
    fallbackSpaceId: "sp_fallback",
    fallbackSpaceName: "OPC OS · opc-os",
    herdrApp: fakeHerdrApp,
  });
  assert.equal(hit.spaceId, "sp_chat");
  assert.equal(hit.spaceName, "agent-chatroom");
  assert.equal(hit.reused, true);

  // When no Space matches by name, still must NOT hijack bazi-kanban just because of stale folder
  const noHijack = await resolveProjectHerdrSpace({
    workspace: "/Users/test/agent-chatroom",
    project: "brand-new-proj",
    fallbackSpaceId: "sp_fallback",
    fallbackSpaceName: "OPC OS · brand-new-proj",
    herdrApp: fakeHerdrApp,
  });
  assert.notEqual(noHijack.spaceId, "sp_bazi");
});
