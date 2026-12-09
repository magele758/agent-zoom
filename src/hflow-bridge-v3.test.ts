import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import type { HflowExecutionSnapshot, HflowGraphSnapshot } from "./execution-pipeline-types.ts";
import { HflowBridgeService, registerHflowBridgeRoutes, type HflowBridgeDeps } from "./server/hflow-bridge.ts";
import type { HflowV3LedgerService } from "./server/hflow-v3-ledger.ts";
import { registerHerdrControlRoutes, type HerdrExecFn } from "./server/herdr-control.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "opc-hflow-v3-"));
  const { db } = openStore(join(dir, "test.db"));
  const taskPlanning = new TaskPlanningStore(db);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, taskPlanning };
}

function graph(kind: string, id: string, live = false): HflowGraphSnapshot {
  return {
    schema_version: 1,
    scope: { kind, id },
    revision: `rev:${kind}:${id}`,
    event_cursors: { [id]: 1 },
    nodes: [{ id: `${kind}/${id}`, kind, owner: null, label: id, status: "running", data: {} }],
    edges: [],
    ...(live ? {
      live: {
        status: "ok",
        observed_at: "2026-12-09T00:00:00.000Z",
        terminals: { n1: { address: "hf-1", status: "running" } },
      },
    } : {}),
  };
}

function output(value: unknown) {
  return { stdout: JSON.stringify(value), stderr: "", exitCode: 0 };
}

function direct(repoPath: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    channel: "herdr_coding_agent",
    executorId: "codex",
    executorName: "Codex",
    repoPath,
    herdrTerminal: "hf-hidden-1",
    status,
    dispatchedAt: "2026-12-09T01:02:03.000Z",
    updatedAt: "2026-12-09T01:02:03.000Z",
    ...extra,
  };
}

function appFor(service: HflowBridgeService) {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    throw err;
  });
  registerHflowBridgeRoutes(app, service, (c) => {
    if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
  });
  return app;
}

const auth = { "x-test-user": "founder" };

test("readHflowGraph 使用 --repo 并接受 run 实时快照", async (t) => {
  const fx = fixture(t);
  const calls: string[][] = [];
  const service = new HflowBridgeService({
    ...fx,
    hflowBin: "/fixture/hflow",
    execHflow: async (_bin, args) => {
      calls.push(args);
      if (args.includes("--batch")) return output(graph("run", "run-batch-live", true));
      return output(graph("run", "run-live", true));
    },
  });

  const live = await service.readHflowGraph({ repoPath: fx.dir, live: true });
  assert.equal(live.available, true);
  assert.equal(live.source, "cli");
  assert.equal(live.snapshot?.scope.kind, "run");
  assert.equal(live.snapshot?.scope.id, "run-live");
  assert.equal(live.snapshot?.live?.status, "ok");
  assert.equal(live.snapshot?.live?.terminals.n1?.address, "hf-1");

  const batched = await service.readHflowGraph({ repoPath: fx.dir, batchId: "batch-9", live: true });
  assert.equal(batched.available, true);
  assert.equal(batched.snapshot?.scope.kind, "run");

  assert.deepEqual(calls, [
    ["graph", "--repo", fx.dir, "--format", "json", "--live"],
    ["graph", "--repo", fx.dir, "--batch", "batch-9", "--format", "json", "--live"],
  ]);
  assert.ok(calls.every((args) => !args.includes("-C")));
});

test("getTaskGraph 按优先级绑定直派 runId，缺省时走 ledger", async (t) => {
  const fx = fixture(t);
  const seen: Array<Record<string, unknown>> = [];
  let ledgerCalls = 0;
  const calls: string[][] = [];
  const ledger = {
    resolveRunForTask(input: { taskId?: string | null; herdrTerminal?: string | null; repoPath?: string | null; dispatchedAt?: string | null }) {
      ledgerCalls += 1;
      seen.push(input);
      return input.taskId ? `run-ledger-${input.taskId}` : null;
    },
    readGitHubHost: () => "ubuntu1",
  } as HflowV3LedgerService;
  const service = new HflowBridgeService({
    ...fx,
    ledger,
    execHflow: async (_bin, args) => {
      calls.push(args);
      const runId = args[args.indexOf("--run") + 1] ?? "missing";
      return output(graph("run", runId));
    },
  });

  const cases: Array<{ title: string; metadata: Record<string, unknown>; expected: string; usesLedger: boolean }> = [
    {
      title: "execution",
      metadata: { execution: { runId: "run-exec" }, directDispatch: direct(fx.dir, "running", { activeRunId: "run-direct" }) },
      expected: "run-exec",
      usesLedger: false,
    },
    {
      title: "active",
      metadata: { directDispatch: direct(fx.dir, "running", { activeRunId: "run-direct", delivery: { activeRunId: "run-delivery", pendingRunId: "run-pending", checkedAt: "2026-12-09T01:02:03.000Z" } }) },
      expected: "run-direct",
      usesLedger: false,
    },
    {
      title: "delivery-active",
      metadata: { directDispatch: direct(fx.dir, "running", { delivery: { activeRunId: "run-delivery", pendingRunId: "run-pending", checkedAt: "2026-12-09T01:02:03.000Z" } }) },
      expected: "run-delivery",
      usesLedger: false,
    },
    {
      title: "pending",
      metadata: { directDispatch: direct(fx.dir, "running", { delivery: { pendingRunId: "run-pending", checkedAt: "2026-12-09T01:02:03.000Z" } }) },
      expected: "run-pending",
      usesLedger: false,
    },
  ];

  for (const item of cases) {
    const before = ledgerCalls;
    const task = fx.taskPlanning.createTask({ title: item.title, project: "local/demo", metadata: item.metadata });
    const result = await service.getTaskGraph(task.id);
    assert.equal(result.snapshot?.scope.id, item.expected, item.title);
    assert.equal(ledgerCalls - before, item.usesLedger ? 1 : 0, item.title);
  }

  const unbound = fx.taskPlanning.createTask({
    title: "ledger",
    project: "local/demo",
    metadata: { directDispatch: direct(fx.dir, "running") },
  });
  const bound = await service.getTaskGraph(unbound.id);
  assert.equal(bound.snapshot?.scope.id, `run-ledger-${unbound.id}`);
  assert.equal(seen.at(-1)?.taskId, unbound.id);
  assert.equal(seen.at(-1)?.herdrTerminal, "hf-hidden-1");
  assert.equal(seen.at(-1)?.repoPath, fx.dir);
  assert.equal(seen.at(-1)?.dispatchedAt, "2026-12-09T01:02:03.000Z");
  assert.ok(calls.every((args) => args[0] === "graph" && args[1] === "--run" && !args.includes("--repo") && !args.includes("-C")));
});

test("run summary、录像 Range 分片与 Worker tail", async (t) => {
  const fx = fixture(t);
  const video = Buffer.from("0123456789ABCDEFGHIJ");
  const videoPath = join(fx.dir, "demo.mp4");
  writeFileSync(videoPath, video);
  const hcCalls: string[][] = [];
  const ledger = {
    readRunSummary(runId: string) {
      return runId === "run-sum" ? { runId } : null;
    },
    resolveValidatedVideoForRun(runId: string) {
      if (runId === "run-video") return { filePath: videoPath, mimeType: "video/mp4", sizeBytes: video.length };
      if (runId === "run-missing-file") return { filePath: join(fx.dir, "gone.mp4"), mimeType: "video/mp4", sizeBytes: 4 };
      return null;
    },
  } as unknown as HflowV3LedgerService;
  const service = new HflowBridgeService({
    ...fx,
    ledger,
    hcBin: "mock-hc",
    execHc: async (_bin, args) => {
      hcCalls.push(args);
      const terminalId = args.at(-1);
      if (terminalId === "missing") return { stdout: "", stderr: "gone", exitCode: 1 };
      return {
        stdout: `worker ${terminalId}\nAPI_KEY=sk-abcdefghijklmnopqrstuvwxyz123456\n`,
        stderr: "",
        exitCode: 0,
      };
    },
  });
  const app = appFor(service);

  assert.equal((await app.request("/api/opc/hflow/runs/run-sum/summary")).status, 401);
  const summary = await app.request("/api/opc/hflow/runs/run-sum/summary", { headers: auth });
  assert.equal(summary.status, 200);
  assert.equal(summary.headers.get("cache-control"), "no-store");
  assert.deepEqual(await summary.json(), { ok: true, run: { runId: "run-sum" } });
  const missingSummary = await app.request("/api/opc/hflow/runs/run-nope/summary", { headers: auth });
  assert.equal(missingSummary.status, 404);
  assert.equal((await missingSummary.json() as { error: string }).error, "run_not_found");

  assert.equal((await app.request("/api/opc/hflow/runs/run-video/video")).status, 401);
  const partial = await app.request("/api/opc/hflow/runs/run-video/video", {
    headers: { ...auth, range: "bytes=0-9" },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 0-9/20");
  assert.equal(partial.headers.get("accept-ranges"), "bytes");
  assert.equal(partial.headers.get("content-length"), "10");
  assert.equal(partial.headers.get("content-type"), "video/mp4");
  assert.equal(partial.headers.get("cache-control"), "no-store");
  assert.equal(await partial.text(), "0123456789");

  const full = await app.request("/api/opc/hflow/runs/run-video/video", { headers: auth });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-length"), "20");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(await full.text(), video.toString("utf8"));

  for (const range of ["bytes=0-99", "bytes=20-25", "bytes=10-9"]) {
    const denied = await app.request("/api/opc/hflow/runs/run-video/video", { headers: { ...auth, range } });
    assert.equal(denied.status, 416, range);
    assert.equal(denied.headers.get("content-range"), "bytes */20");
    assert.equal(denied.headers.get("accept-ranges"), "bytes");
    assert.equal(await denied.text(), "");
  }
  assert.equal((await app.request("/api/opc/hflow/runs/run-none/video", { headers: auth })).status, 404);
  assert.equal((await app.request("/api/opc/hflow/runs/run-missing-file/video", { headers: auth })).status, 404);

  assert.equal((await app.request("/api/opc/hflow/workers/hf-worker-1/tail")).status, 401);
  const tail = await app.request("/api/opc/hflow/workers/hf-worker-1/tail", { headers: auth });
  assert.equal(tail.status, 200);
  const tailBody = await tail.json() as { ok: boolean; terminalId: string; output: string };
  assert.equal(tailBody.ok, true);
  assert.equal(tailBody.terminalId, "hf-worker-1");
  assert.match(tailBody.output, /\[REDACTED\]/);
  assert.doesNotMatch(tailBody.output, /sk-abcdefghijklmnopqrstuvwxyz123456/);
  assert.deepEqual(hcCalls[0], ["read", "--lines", "80", "hf-worker-1"]);

  const nested = await app.request("/api/opc/hflow/workers/ubuntu1/t3/tail", { headers: auth });
  assert.equal(nested.status, 200, "slash terminal id should be addressable");
  assert.equal((await nested.json() as { terminalId: string }).terminalId, "ubuntu1/t3");
  assert.deepEqual(hcCalls[1], ["read", "--lines", "80", "ubuntu1/t3"]);

  const bad = await app.request("/api/opc/hflow/workers/a.b/tail", { headers: auth });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json() as { error: string }).error, "invalid_terminal_id");
  const spaced = await app.request("/api/opc/hflow/workers/bad%20id/tail", { headers: auth });
  assert.equal(spaced.status, 400);
  assert.equal(hcCalls.length, 2);
  const failed = await app.request("/api/opc/hflow/workers/missing/tail", { headers: auth });
  assert.equal(failed.status, 502);
});

test("abortTask 在没有本地 hflow 进程时委托 stopDirectTask", async (t) => {
  const fx = fixture(t);
  const stopped: string[] = [];
  const deps: HflowBridgeDeps = {
    ...fx,
    resolveRepoPath: () => fx.dir,
    spawnHflow: () => ({ onLine() {}, onExit() {}, kill() {} }),
    stopDirectTask: async (taskId) => {
      stopped.push(taskId);
    },
  };
  const service = new HflowBridgeService(deps);
  const running = fx.taskPlanning.createTask({
    title: "running direct",
    project: "local/demo",
    metadata: { directDispatch: direct(fx.dir, "running") },
  });
  const aborted = await service.abortTask(running.id);
  assert.deepEqual(stopped, [running.id]);
  assert.equal(aborted.execution.subphase, "blocked");
  assert.equal(aborted.execution.lastError, "已中止执行");
  assert.equal(fx.taskPlanning.getTask(running.id).status, "failed");

  const more: string[] = [];
  for (const status of ["queued", "dispatched", "blocked"] as const) {
    const task = fx.taskPlanning.createTask({
      title: status,
      project: "local/demo",
      metadata: { directDispatch: direct(fx.dir, status) },
    });
    more.push(task.id);
    await service.abortTask(task.id);
  }
  assert.deepEqual(stopped, [running.id, ...more]);

  const done = fx.taskPlanning.createTask({
    title: "done direct",
    project: "local/demo",
    metadata: { directDispatch: direct(fx.dir, "done") },
  });
  await service.abortTask(done.id);
  assert.equal(stopped.length, 4);

  const local = fx.taskPlanning.createTask({
    title: "local run",
    project: "local/demo",
    metadata: { directDispatch: direct(fx.dir, "running") },
  });
  await service.launchExecution(local.id);
  await service.abortTask(local.id);
  assert.equal(stopped.length, 4);
  service.dispose();
});

test("v3 事件保留 inconclusive，并折叠 UI 验收与交付", async (t) => {
  const fx = fixture(t);
  const service = new HflowBridgeService({
    ...fx,
    resolveRepoPath: () => fx.dir,
    spawnHflow: () => ({ onLine() {}, onExit() {}, kill() {} }),
  });
  const task = fx.taskPlanning.createTask({ title: "events", project: "local/demo" });
  await service.launchExecution(task.id);

  const verdict = service.applyHflowEvent(task.id, {
    event: "verdict.submitted",
    decision: "inconclusive",
    summary: "证据不足",
    verdict_id: "vrd-1",
    defects: ["缺少回归"],
    auditor_runner: "codex",
  });
  assert.equal(verdict.qa.lastVerdict, "inconclusive");
  assert.equal(verdict.qa.lastSummary, "证据不足");
  assert.deepEqual(verdict.qa.defects, ["缺少回归"]);
  assert.equal(verdict.qa.auditAgent, "codex");
  const detail = (verdict as HflowExecutionSnapshot & { verdictDetail?: { decision: string; verdictId: string | null } }).verdictDetail;
  assert.equal(detail?.decision, "inconclusive");
  assert.equal(detail?.verdictId, "vrd-1");

  const ui = service.applyHflowEvent(task.id, {
    event: "ui_verify.finished",
    decision: "blocked",
    blocked: true,
    p0_count: 1,
    video_path: videoPathOf(fx.dir),
    reason: "主按钮不可点",
    findings: [{ severity: "p0", summary: "按钮无反馈", timestamp_sec: 3 }],
  });
  const uiVerify = (ui as HflowExecutionSnapshot & { uiVerify?: { state: string; blocked: boolean; p0Count: number; videoAvailable: boolean; findings: Array<{ summary: string }> } }).uiVerify;
  assert.equal(uiVerify?.state, "blocked");
  assert.equal(uiVerify?.blocked, true);
  assert.equal(uiVerify?.p0Count, 1);
  assert.equal(uiVerify?.videoAvailable, true);
  assert.equal(uiVerify?.findings[0]?.summary, "按钮无反馈");
  assert.equal(ui.subphase, "blocked");

  const shipped = service.applyHflowEvent(task.id, {
    event: "delivery.shipped",
    delivery_id: "del-1",
    run_id: "run-ship",
    commit_sha: "a".repeat(40),
    summary: "已合入",
    target: "local_merge",
  });
  assert.equal(shipped.closeout?.status, "merged");
  assert.equal(shipped.closeout?.commitSha, "a".repeat(40));
  assert.equal((shipped as HflowExecutionSnapshot & { delivery?: { status: string } }).delivery?.status, "delivered");
  assert.equal(shipped.subphase, "closing");

  const escalated = service.applyHflowEvent(task.id, {
    event: "delivery.escalated",
    summary: "需要人工确认保护分支",
    reasons: ["protected_branch"],
  });
  assert.equal(escalated.subphase, "blocked");
  assert.equal(escalated.qa.escalations.at(-1), "需要人工确认保护分支");
  assert.equal((escalated as HflowExecutionSnapshot & { delivery?: { status: string } }).delivery?.status, "needs_human");

  const failed = service.applyHflowEvent(task.id, { event: "delivery.failed", summary: "推送失败" });
  assert.equal(failed.closeout?.status, "failed");
  assert.equal(failed.lastError, "推送失败");
  service.dispose();
});

function videoPathOf(dir: string) {
  return join(dir, "clip.mp4");
}

test("sync-nodes 拒绝 hflow 1/2，并让 git hub 主机回落到 v3", async (t) => {
  const fx = fixture(t);
  const previous = process.env.OPC_HFLOW_GIT_HUB_HOST;
  t.after(() => {
    if (previous === undefined) delete process.env.OPC_HFLOW_GIT_HUB_HOST;
    else process.env.OPC_HFLOW_GIT_HUB_HOST = previous;
  });
  delete process.env.OPC_HFLOW_GIT_HUB_HOST;

  const calls: string[][] = [];
  let version = "hflow 2.4.1";
  const service = new HflowBridgeService({
    ...fx,
    execHflow: async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "--version") return { stdout: version, stderr: "", exitCode: 0 };
      return { stdout: "{\"ok\":true}", stderr: "", exitCode: 0 };
    },
  });
  await assert.rejects(
    () => service.syncHflowToNodes(),
    (err: ApiError) => err instanceof ApiError && err.status === 409 && err.code === "hflow_version_mismatch",
  );
  assert.deepEqual(calls, [["--version"]]);

  version = "hflow 1.9.0";
  await assert.rejects(() => service.syncHflowToNodes(), (err: ApiError) => err.status === 409);
  version = "";
  calls.length = 0;
  assert.equal((await service.syncHflowToNodes()).ok, true);
  version = "hflow 3.2.0";
  calls.length = 0;
  assert.equal((await service.syncHflowToNodes()).ok, true);
  assert.deepEqual(calls, [["--version"], ["sync-nodes", "--json"]]);

  const plain = fx.taskPlanning.createTask({ title: "hub", project: "local/demo" });
  const bare = new HflowBridgeService({ ...fx, resolveRepoPath: () => fx.dir });
  assert.equal(bare.buildExecutionSpec(plain).fleet.gitHubHost, "ubuntu1");
  const fromLedger = new HflowBridgeService({
    ...fx,
    resolveRepoPath: () => fx.dir,
    ledger: { readGitHubHost: () => "hub-ledger" } as HflowV3LedgerService,
  });
  assert.equal(fromLedger.buildExecutionSpec(plain).fleet.gitHubHost, "hub-ledger");
  process.env.OPC_HFLOW_GIT_HUB_HOST = "hub-env";
  assert.equal(fromLedger.buildExecutionSpec(plain).fleet.gitHubHost, "hub-env");
});

test("隐藏终端回退 terminal.peek，并可唤起图谱与 Worker 浮窗", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  const execFn: HerdrExecFn = async (file, args) => {
    calls.push({ file, args });
    if (args[1] === "agent.focus" || args[1] === "pane.focus") throw new Error("hidden worker has no pane");
    if (args[1] === "terminal.peek" || args[1] === "tab.new" || args[1] === "mod.open") return { stdout: "{}", stderr: "" };
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    throw err;
  });
  registerHerdrControlRoutes(app, (c) => {
    if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
  }, { herdrAppBin: "mock-herdr-app", execFn });

  assert.equal((await app.request("/api/opc/herdr/focus", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: "hf-worker-1" }),
  })).status, 401);

  const focus = await app.request("/api/opc/herdr/focus", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ address: "hf-worker-1" }),
  });
  assert.equal(focus.status, 200);
  assert.deepEqual(await focus.json(), {
    ok: true,
    address: "hf-worker-1",
    command: "terminal.peek",
    mode: "peek",
  });
  assert.deepEqual(calls.map((call) => call.args), [
    ["do", "agent.focus", "--terminal", "hf-worker-1"],
    ["do", "pane.focus", "--terminal", "hf-worker-1"],
    ["do", "terminal.peek", "--terminal", "hf-worker-1"],
  ]);

  assert.equal((await app.request("/api/opc/herdr/open-graph", { method: "POST" })).status, 401);
  const opened = await app.request("/api/opc/herdr/open-graph", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ spaceId: "sp-1", runId: "run-1", repoPath: "/repo/demo" }),
  });
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { ok: true, mod: "hflow-graph" });
  const payload = JSON.parse(calls.at(-1)?.args[2] ?? "{}") as Record<string, unknown>;
  assert.deepEqual(payload, {
    mod: "hflow-graph",
    name: "Herdr Flow",
    focus: true,
    props: { run_id: "run-1", repo_path: "/repo/demo" },
    space: "sp-1",
  });
  assert.deepEqual(calls.at(-1)?.args.slice(0, 2), ["do", "tab.new"]);

  const graphOnly = await app.request("/api/opc/herdr/open-graph", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ runId: "run-2" }),
  });
  assert.equal(graphOnly.status, 200);
  const partialPayload = JSON.parse(calls.at(-1)?.args[2] ?? "{}") as Record<string, unknown>;
  assert.equal("space" in partialPayload, false);
  assert.deepEqual(partialPayload.props, { run_id: "run-2" });

  assert.equal((await app.request("/api/opc/herdr/open-workers", { method: "POST" })).status, 401);
  const workers = await app.request("/api/opc/herdr/open-workers", { method: "POST", headers: auth });
  assert.equal(workers.status, 200);
  assert.deepEqual(await workers.json(), { ok: true, mod: "hflow-workers" });
  assert.deepEqual(calls.at(-1)?.args, ["do", "mod.open", "--name", "hflow-workers"]);
  assert.ok(calls.every((call) => call.file === "mock-herdr-app"));
});
