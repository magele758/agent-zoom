import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { extractTaskPipelineMetadata, type HflowGraphSnapshot } from "./execution-pipeline-types.ts";
import { HflowBridgeService, registerHflowBridgeRoutes, type HflowBridgeDeps } from "./server/hflow-bridge.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "opc-graph-test-"));
  const { db } = openStore(join(dir, "test.db"));
  const taskPlanning = new TaskPlanningStore(db);
  const vizDir = join(dir, "viz");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, taskPlanning, vizDir };
}

function graph(kind: string, id: string): HflowGraphSnapshot {
  return {
    schema_version: 1,
    scope: { kind, id },
    revision: `rev:${kind}:${id}`,
    event_cursors: { [id]: 3 },
    nodes: [{ id: `${kind}/${id}`, kind, owner: null, label: id, status: "running", data: {} }],
    edges: [],
  };
}

function output(value: unknown) {
  return { stdout: JSON.stringify(value), stderr: "", exitCode: 0 };
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

test("v3 envelopes store both run ID spellings and retain the legacy batch ID", async (t) => {
  const fx = fixture(t);
  const task = fx.taskPlanning.createTask({ title: "Capture run identity", project: "local/demo" });
  const deps: HflowBridgeDeps = {
    ...fx,
    specDir: join(fx.dir, "specs"),
    resolveRepoPath: () => fx.dir,
    spawnHflow: () => ({ onLine() {}, onExit() {}, kill() {} }),
    execHflow: async (_bin, args) => {
      assert.equal(args[1], "--run");
      assert.equal(args[2], "run-camel");
      return output(graph("run", "run-camel"));
    },
  };
  const service = new HflowBridgeService(deps);
  await service.launchExecution(task.id, { formation: "pair" });
  const first = service.applyHflowEvent(task.id, {
    type: "formation_resolved",
    run_id: "run-snake",
    payload: { batch_id: "batch-legacy" },
  });
  assert.equal(first.runId, "run-snake");
  assert.equal(first.batchId, "batch-legacy");

  service.applyHflowEvent(task.id, { event: "worker_spawned", payload: { runId: "run-camel" } });
  service.applyHflowEvent(task.id, { event: "worker_completed" });
  const saved = extractTaskPipelineMetadata(fx.taskPlanning.getTask(task.id).metadata).execution;
  assert.equal(saved?.runId, "run-camel");
  assert.equal(saved?.batchId, "batch-legacy");

  const restarted = new HflowBridgeService(deps);
  assert.equal((await restarted.getTaskGraph(task.id)).snapshot?.scope.id, "run-camel");
  service.dispose();
});

test("CLI receives the highest-priority scope, timeout, live flag and run revision", async (t) => {
  const fx = fixture(t);
  const calls: Array<{ bin: string; args: string[]; timeoutMs?: number }> = [];
  const run = graph("run", "run-1");
  const service = new HflowBridgeService({
    ...fx,
    hflowBin: "/fixture/hflow",
    execHflow: async (bin, args, timeoutMs) => {
      calls.push({ bin, args, timeoutMs });
      if (args.includes("--run")) {
        if (!args.includes("--if-revision")) return output(run);
        // Upstream omits the stable payload on a revision match, even with live enabled.
        const { nodes: _nodes, edges: _edges, ...rest } = run;
        return output({ ...rest, unchanged: true, live: {
          status: "ok", observed_at: "2026-12-02T15:00:00Z",
          terminals: { "run/run-1": { address: "host/t1", status: "running", pane_id: "p1" } },
        } });
      }
      return args.includes("--batch") ? output(graph("batch", "batch-1")) : output(graph("repo", fx.dir));
    },
  });

  assert.deepEqual(await service.readHflowGraph({ runId: "run-1", batchId: "batch-1", repoPath: fx.dir }), {
    available: true, source: "cli", snapshot: run,
  });
  const conditional = await service.readHflowGraph({ runId: "run-1", ifRevision: run.revision, live: true });
  assert.equal(conditional.snapshot?.unchanged, true);
  assert.deepEqual(conditional.snapshot?.nodes, []);
  assert.deepEqual(conditional.snapshot?.edges, []);
  assert.equal(conditional.snapshot?.live?.terminals["run/run-1"].address, "host/t1");
  const batch = await service.readHflowGraph({ batchId: "batch-1", repoPath: fx.dir, live: true });
  assert.equal(batch.snapshot?.scope.kind, "batch");
  const repoRevision = graph("repo", fx.dir).revision;
  const repo = await service.readHflowGraph({ repoPath: fx.dir, ifRevision: repoRevision });
  assert.equal(repo.snapshot?.scope.id, fx.dir);
  assert.equal(repo.snapshot?.unchanged, true);

  assert.deepEqual(calls.map((call) => call.args), [
    ["graph", "--run", "run-1", "--format", "json"],
    ["graph", "--run", "run-1", "--format", "json", "--live", "--if-revision", run.revision],
    ["graph", "--repo", fx.dir, "--batch", "batch-1", "--format", "json", "--live"],
    ["graph", "--repo", fx.dir, "--format", "json"],
  ]);
  assert.ok(calls.every((call) => call.bin === "/fixture/hflow" && call.timeoutMs === 4000));
});

test("missing CLI falls back to encoded run and batch files and the latest available repo index entry", async (t) => {
  const fx = fixture(t);
  const service = new HflowBridgeService({ ...fx, hflowBin: join(fx.dir, "missing-hflow") });
  const run = graph("run", "run/中!'()*");
  const batch = graph("batch", "batch/1");
  const runFile = "runs/run%2F%E4%B8%AD%21%27%28%29%2A.json";
  const batchFile = "batches/batch%2F1.json";
  const repo = realpathSync(fx.dir);
  writeJson(join(fx.vizDir, runFile), run);
  writeJson(join(fx.vizDir, batchFile), batch);
  writeJson(join(fx.vizDir, "index.json"), {
    schema_version: 1,
    items: [
      { kind: "run", id: "other", repo_path: "/other", snapshot_path: "runs/other.json" },
      { kind: "run", id: "escape", repo_path: repo, snapshot_path: "../escape.json" },
      { kind: "run", id: "missing", repo_path: repo, snapshot_path: "runs/missing.json" },
      { kind: "run", id: run.scope.id, repo_path: repo, snapshot_path: runFile },
      { kind: "batch", id: batch.scope.id, repo_path: repo, snapshot_path: batchFile },
    ],
  });

  for (const [query, snapshot] of [
    [{ runId: run.scope.id }, run],
    [{ batchId: batch.scope.id, repoPath: fx.dir }, batch],
    [{ repoPath: fx.dir }, run],
  ] as const) {
    assert.deepEqual(await service.readHflowGraph(query), { available: true, source: "viz_cache", snapshot });
  }
  const conditional = await service.readHflowGraph({ runId: run.scope.id, ifRevision: run.revision });
  assert.deepEqual(conditional.snapshot, { ...run, unchanged: true, nodes: [], edges: [] });
});

test("invalid or missing snapshots produce a safe unavailable response", async (t) => {
  const fx = fixture(t);
  const service = new HflowBridgeService({
    ...fx,
    execHflow: async () => output({ ...graph("run", "bad"), nodes: [null] }),
  });
  writeJson(join(fx.vizDir, "runs", "bad.json"), { schema_version: 99 });
  writeJson(join(fx.vizDir, "index.json"), { schema_version: 1, items: [] });
  for (const result of [
    await service.readHflowGraph({ runId: "bad" }),
    await service.readHflowGraph({ repoPath: fx.dir }),
    await service.readHflowGraph({ batchId: "batch-only" }),
    await service.getTaskGraph("missing"),
  ]) {
    assert.deepEqual(result, {
      available: false, source: "unavailable", snapshot: null, error: result.error,
    });
    assert.ok(result.error);
  }
});

test("task and generic graph routes authenticate, disable caching and serve read-only snapshots", async (t) => {
  const fx = fixture(t);
  const run = graph("run", "run-http");
  const task = fx.taskPlanning.createTask({
    title: "Saved execution", project: "local/demo", metadata: { execution: { runId: run.scope.id } },
  });
  const seen: string[][] = [];
  const service = new HflowBridgeService({
    ...fx,
    execHflow: async (_bin, args) => {
      seen.push(args);
      return args.includes(run.scope.id)
        ? output(run)
        : { exitCode: 2, stdout: "", stderr: "unknown graph scope" };
    },
  });
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError && err.status === 401) return c.json({ error: err.code }, 401);
    throw err;
  });
  registerHflowBridgeRoutes(app, service, (c) => {
    if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
  });

  const taskRoute = `/api/opc/pipeline/tasks/${task.id}/graph`;
  const genericRoute = "/api/opc/hflow/graph";
  const headers = { "x-test-user": "founder" };
  for (const path of [taskRoute, `${genericRoute}?runId=${run.scope.id}`]) {
    assert.equal((await app.request(path)).status, 401);
  }
  assert.equal(seen.length, 0);

  const taskResponse = await app.request(`${taskRoute}?live=1&ifRevision=${run.revision}`, { headers });
  assert.equal(taskResponse.status, 200);
  assert.equal(taskResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await taskResponse.json(), {
    available: true, source: "cli", snapshot: { ...run, unchanged: true, nodes: [], edges: [] },
  });
  assert.deepEqual(seen[0], ["graph", "--run", run.scope.id, "--format", "json", "--live", "--if-revision", run.revision]);

  const genericResponse = await app.request(`${genericRoute}?runId=${run.scope.id}&batchId=ignored&repoPath=%2Fignored`, { headers });
  assert.equal(genericResponse.status, 200);
  assert.equal(genericResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await genericResponse.json(), { available: true, source: "cli", snapshot: run });

  const unavailable = await app.request(`${genericRoute}?batchId=batch-http&repoPath=${encodeURIComponent(fx.dir)}&live=1`, { headers });
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.equal((await unavailable.json() as { available: boolean }).available, false);
  assert.deepEqual(seen[2], ["graph", "--repo", fx.dir, "--batch", "batch-http", "--format", "json", "--live"]);
  assert.equal((await app.request(taskRoute, { method: "POST", headers })).status, 404);
});
