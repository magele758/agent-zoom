import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { extractTaskPipelineMetadata } from "./execution-pipeline-types.ts";
import type { PpengEvalGateResult } from "./ppeng-eval-gate-types.ts";
import { ExecutionPipelineService, registerExecutionPipelineRoutes } from "./server/execution-pipeline.ts";
import {
  HflowBridgeService,
  registerHflowBridgeRoutes,
  type HflowProcessHandle,
} from "./server/hflow-bridge.ts";
import { ApiError, openStore } from "./server/logic.ts";
import type { EvaluatePpengGateOptions } from "./server/ppeng-eval-gate.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";

function makeTempFixture() {
  const dir = mkdtempSync(join(tmpdir(), "opc-pipeline-test-"));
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

const rejectedCapabilityGate: PpengEvalGateResult = {
  applies: true,
  ok: false,
  touchesCapabilityPaths: true,
  reason: "能力评估门禁未通过：missing_live_evidence",
  signals: ["missing_live_evidence"],
  httpStatus: 422,
  httpCode: "capability_eval_degraded",
  deliveryState: "verify_failed",
  verifyPassed: false,
};

const passedCapabilityGate: PpengEvalGateResult = {
  applies: true,
  ok: true,
  touchesCapabilityPaths: true,
  reason: "能力评估门禁通过",
  signals: [],
  httpStatus: 200,
  httpCode: "ok",
  deliveryState: null,
  verifyPassed: null,
};

test("complete-pr gates a ppeng PR against the recorded delivery, including when replacing the PR URL", async (t) => {
  const fx = makeTempFixture();
  t.after(fx.cleanup);
  const calls: EvaluatePpengGateOptions[] = [];
  const finished: string[] = [];
  let gate = rejectedCapabilityGate;
  const pipeline = new ExecutionPipelineService({
    db: fx.store.db,
    taskPlanning: fx.board,
    evaluatePpengGate: async (opts) => {
      calls.push(opts);
      return gate;
    },
    onTaskFinished: (id) => { finished.push(id); },
  });
  const baseSha = "a".repeat(40);
  const commitSha = "b".repeat(40);
  const ppengPr = "https://github.com/magele758/ppeng-agent-core/pull/3";
  const task = fx.board.createTask({
    project: "opc-os",
    title: "Finish a ppeng PR",
    status: "pr_open",
    metadata: { directDispatch: { repoPath: fx.dir, baseSha, delivery: { commitSha } } },
  });
  const before = fx.board.updateTask(task.id, { prUrl: ppengPr });

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 422);
    return c.json({ error: "internal" }, 500);
  });
  registerExecutionPipelineRoutes(app, pipeline, () => ({ id: "founder", name: "founder" }));
  const response = await app.request(`/api/opc/pipeline/tasks/${task.id}/complete-pr`, {
    method: "POST",
    body: JSON.stringify({ prUrl: "https://github.com/magele758/agent-chatroom/pull/3" }),
  });
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: "capability_eval_degraded", message: rejectedCapabilityGate.reason });
  assert.equal(calls[0]?.repoPath, fx.dir);
  assert.equal(calls[0]?.baseSha, baseSha);
  assert.equal(calls[0]?.targetSha, commitSha);
  assert.deepEqual(fx.board.getTask(task.id), before);
  assert.deepEqual(finished, []);

  fx.board.updateTask(task.id, {
    prUrl: "https://github.com/magele758/agent-chatroom/pull/3",
    metadata: { directDispatch: { repoPath: fx.dir, baseSha, delivery: { commitSha, prUrl: ppengPr } } },
  });
  await assert.rejects(pipeline.completePrAndFinish(task.id), { status: 422, code: "capability_eval_degraded" });

  gate = passedCapabilityGate;
  assert.equal((await pipeline.completePrAndFinish(task.id)).task.status, "done");
  assert.equal(calls.length, 3);
  assert.deepEqual(finished, [task.id]);

  const pendingTask = fx.board.createTask({
    project: "ppeng-agent-core",
    title: "Pending closeout run and recorded verify_failed cannot be bypassed via pipeline finish",
    status: "pr_open",
    metadata: {
      directDispatch: {
        repoPath: fx.dir,
        baseSha,
        delivery: { state: "verify_failed", verifyPassed: false, pendingRunId: "run-pending-ppeng", prUrl: ppengPr },
      },
    },
  });
  async function evaluatePpengCapabilityGateStub(opts: EvaluatePpengGateOptions): Promise<PpengEvalGateResult> {
    if (opts.explicitCallbackVerdict || opts.closeoutRunId === "run-pending-ppeng") return rejectedCapabilityGate;
    return passedCapabilityGate;
  }
  const pipelineStrict = new ExecutionPipelineService({
    db: fx.store.db,
    taskPlanning: fx.board,
    evaluatePpengGate: async (opts) => {
      calls.push(opts);
      return evaluatePpengCapabilityGateStub(opts);
    },
  });
  await assert.rejects(pipelineStrict.completePrAndFinish(pendingTask.id), { status: 422, code: "capability_eval_degraded" });
  const lastCall = calls.at(-1);
  assert.equal(lastCall?.closeoutRunId, "run-pending-ppeng");
  assert.equal(lastCall?.explicitCallbackVerdict, "capability_eval_degraded");
});

test("batch finish declines a ppeng item before cleanup while finishing other eligible items", async (t) => {
  const fx = makeTempFixture();
  t.after(fx.cleanup);
  const checked: Array<string | null | undefined> = [];
  const cleaned: string[] = [];
  const finished: string[] = [];
  let gate = rejectedCapabilityGate;
  const pipeline = new ExecutionPipelineService({
    db: fx.store.db,
    taskPlanning: fx.board,
    resolveRepoPath: () => fx.dir,
    evaluatePpengGate: async (opts) => {
      checked.push(opts.project);
      return gate;
    },
    cleanupTaskTab: (id) => {
      cleaned.push(id);
      const current = fx.board.getTask(id);
      fx.board.updateTask(id, { metadata: { ...current.metadata, tabClosed: true } });
    },
    onTaskFinished: (id) => { finished.push(id); },
  });
  const ordinary = fx.board.createTask({ project: "opc-os", title: "Complete ordinary work" });
  const ppeng = fx.board.createTask({ project: "ppeng-agent-bot", title: "Complete ppeng work" });

  const batch = await pipeline.batchTransitionStage([ordinary.id, ppeng.id], "finish");
  assert.deepEqual(batch.updatedIds, [ordinary.id]);
  assert.deepEqual(batch.failedIds, [{ id: ppeng.id, message: rejectedCapabilityGate.reason }]);
  assert.deepEqual(checked, ["ppeng-agent-bot"]);
  assert.deepEqual(cleaned, [ordinary.id]);
  assert.deepEqual(finished, [ordinary.id]);
  assert.equal(fx.board.getTask(ordinary.id).status, "done");
  assert.equal(fx.board.getTask(ppeng.id).status, "todo");

  gate = passedCapabilityGate;
  assert.deepEqual((await pipeline.batchTransitionStage([ppeng.id], "finish")).updatedIds, [ppeng.id]);
  const completed = fx.board.getTask(ppeng.id);
  assert.equal(completed.status, "done");
  assert.equal(completed.metadata.tabClosed, true);
});

test("the default completion gate requires a ppeng workspace for PR completion and unarchive", async (t) => {
  const fx = makeTempFixture();
  t.after(fx.cleanup);
  const pipeline = new ExecutionPipelineService({ db: fx.store.db, taskPlanning: fx.board });
  const pr = fx.board.createTask({ project: "ppeng-agent-core", title: "PR with no workspace", status: "pr_open" });
  const archived = fx.board.createTask({ project: "ppeng-agent-core", title: "Legacy archive", status: "archived" });
  const error = { status: 422, code: "capability_eval_degraded" };

  await assert.rejects(pipeline.completePrAndFinish(pr.id), error);
  await assert.rejects(pipeline.unarchiveTask(archived.id), error);
  assert.equal(fx.board.getTask(pr.id).status, "pr_open");
  assert.equal(fx.board.getTask(archived.id).status, "archived");
});

test("a passing completion evaluation cannot overwrite a task changed during evaluation", async (t) => {
  const fx = makeTempFixture();
  t.after(fx.cleanup);
  const task = fx.board.createTask({ project: "ppeng-agent-core", title: "PR reassigned during the gate", status: "pr_open" });
  const pipeline = new ExecutionPipelineService({
    db: fx.store.db,
    taskPlanning: fx.board,
    resolveRepoPath: () => fx.dir,
    evaluatePpengGate: async () => {
      fx.board.updateTask(task.id, { status: "in_progress" });
      return passedCapabilityGate;
    },
  });

  await assert.rejects(pipeline.completePrAndFinish(task.id), { status: 409, code: "pipeline_task_changed" });
  assert.equal(fx.board.getTask(task.id).status, "in_progress");
});

class MockHflowHandle implements HflowProcessHandle {
  pid = 42424;
  killed = false;
  private lineCbs: Array<(line: string) => void> = [];
  private exitCbs: Array<(code: number | null, stderr: string) => void> = [];

  onLine(cb: (line: string) => void) {
    this.lineCbs.push(cb);
  }
  onExit(cb: (code: number | null, stderr: string) => void) {
    this.exitCbs.push(cb);
  }
  emitLine(line: string) {
    for (const cb of this.lineCbs) cb(line);
  }
  emitEvent(evt: Record<string, unknown>) {
    this.emitLine(JSON.stringify(evt));
  }
  finish(code: number | null, stderr = "") {
    for (const cb of this.exitCbs) cb(code, stderr);
  }
  kill() {
    this.killed = true;
  }
}

test("ExecutionPipelineService projects 4-stage board and enforces dual-source admission & Focus Gate", async () => {
  const fx = makeTempFixture();
  try {
    let autopilotOn = false;
    const designStarts: string[] = [];
    const workingStarts: Array<{ id: string; formation?: string }> = [];

    const pipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      isAutopilotEnabled: () => autopilotOn,
      startDesign: async (taskId) => {
        designStarts.push(taskId);
        fx.board.updateTask(taskId, { status: "designing" });
      },
      launchWorking: async (taskId, opts) => {
        workingStarts.push({ id: taskId, formation: opts?.formation });
        fx.board.updateTask(taskId, { status: "in_progress" });
      },
    });

    // 1. Founder intake simple task -> auto-advances straight to working (skips design)
    const r1 = await pipeline.admitTask({
      project: "magele758/page-lens",
      title: "Fix retry copy",
      originSource: "intake_chat",
      complexity: "simple",
      formation: "solo",
    });
    assert.equal(r1.autoAdvanced, true);
    assert.equal(r1.stage, "working");
    assert.equal(workingStarts.length, 1);

    // 2. Founder intake complex task -> auto-advances into design
    const r2 = await pipeline.admitTask({
      project: "magele758/agent-chatroom",
      title: "Multi-machine execution architecture",
      originSource: "intake_chat",
      complexity: "complex",
      formation: "decompose",
    });
    assert.equal(r2.autoAdvanced, true);
    assert.equal(r2.stage, "design");
    assert.deepEqual(designStarts, [r2.task.id]);

    // 3. System-discovered repo_evolution stays in todo while Autopilot is OFF
    const r3 = await pipeline.admitTask({
      project: "magele758/agent-chatroom",
      title: "Absorb star repo pattern",
      originSource: "repo_evolution",
      complexity: "medium",
      autoAdvance: true,
    });
    assert.equal(r3.autoAdvanced, false);
    assert.equal(r3.stage, "todo");

    // 4. Turn Autopilot ON: GTM task deferred by Focus Gate STILL stays in todo
    autopilotOn = true;
    const r4 = await pipeline.admitTask({
      project: "magele758/frozen-repo",
      title: "Deferred secondary product fix",
      originSource: "gtm_agent",
      complexity: "simple",
      autoAdvance: true,
      focusGateStatus: "deferred",
      focusGateReason: "FROZEN_ARCHIVE",
    });
    assert.equal(r4.autoAdvanced, false);
    assert.equal(r4.stage, "todo");

    // 5. Mark a task done -> lands in finish
    const doneTask = fx.board.createTask({
      project: "magele758/page-lens",
      title: "Shipped patch",
      status: "done",
    });

    const boardView = await pipeline.getFourStageBoard();
    assert.equal(boardView.counts.todo, 2);
    assert.equal(boardView.counts.design, 1);
    assert.equal(boardView.counts.working, 1);
    assert.equal(boardView.counts.finish, 1);
    assert.ok(boardView.stages.finish.some((t) => t.id === doneTask.id));

    const filtered = await pipeline.getFourStageBoard({ originSource: "gtm_agent" });
    assert.equal(filtered.counts.total, 1);
    assert.equal(filtered.stages.todo[0]?.id, r4.task.id);
  } finally {
    fx.cleanup();
  }
});

test("HflowBridgeService streams NDJSON formation/QA/closeout events, respects protected repo policy, and handles PR finish", async () => {
  const fx = makeTempFixture();
  try {
    const handles: MockHflowHandle[] = [];
    const finishedEvents: Array<{ taskId: string; ok: boolean; status?: string }> = [];
    const finishedPipelineTasks: string[] = [];

    const pipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      onTaskFinished: async (taskId) => {
        finishedPipelineTasks.push(taskId);
      },
    });
    pipeline.setRepoPolicy("magele758/core-protected", { protectedRepo: true, autoPush: true });

    const bridge = new HflowBridgeService({
      taskPlanning: fx.board,
      specDir: join(fx.dir, "specs"),
      resolveRepoPath: () => fx.dir,
      getRepoPolicy: (project) => {
        const p = pipeline.getRepoPolicy(project);
        return { protectedRepo: p.protectedRepo, autoPush: p.autoPush, defaultHost: p.defaultHost };
      },
      spawnHflow: () => {
        const h = new MockHflowHandle();
        handles.push(h);
        return h;
      },
      onExecutionFinished: (evt) => {
        finishedEvents.push({ taskId: evt.taskId, ok: evt.ok, status: evt.execution.closeout?.status });
      },
    });

    // Everyday repo -> auto_merge + full cleanup -> done
    const everyday = fx.board.createTask({
      project: "magele758/everyday-tool",
      title: "Add CLI flag",
      description: "Implement flag",
      verifyCommand: "npm test",
    });
    const spec1 = bridge.buildExecutionSpec(everyday, { formation: "decompose", maxFixRounds: 10 });
    assert.equal(spec1.closeoutPolicy.mode, "auto_merge");
    assert.equal(spec1.closeoutPolicy.protectedRepo, false);
    assert.equal(spec1.qaPolicy.maxFixRounds, 10);

    await bridge.launchExecution(everyday.id, { formation: "decompose" });
    const h1 = handles.at(-1)!;
    h1.emitEvent({ event: "formation_resolved", resolved_mode: "decompose", active_nodes: ["local", "ubuntu2"] });
    h1.emitEvent({ event: "worker_spawned", name: "shard-1", role: "shard", runner: "codex", host: "ubuntu2", status: "WORKING" });
    h1.emitEvent({ event: "qa_round_start", round: 1, max_rounds: 10 });
    h1.emitEvent({ event: "audit_result", passed: false, auditor_runner: "claude", summary: "missing test", defects: ["add edge test"] });
    h1.emitEvent({ event: "qa_escalation", reason: "switch_runner -> claude" });
    h1.emitEvent({ event: "qa_round_start", round: 2, max_rounds: 10 });
    h1.emitEvent({ event: "audit_result", passed: true, auditor_runner: "claude", summary: "all green", defects: [] });
    h1.emitEvent({
      event: "closeout_completed",
      policy: "auto_merge",
      status: "merged",
      commit_sha: "abc1234567890",
      cleaned_worktrees: true,
      cleaned_branches: true,
      cleaned_temp_dirs: true,
      cleaned_terminals: true,
      summary: "merged cleanly",
    });
    h1.finish(0);

    await new Promise((r) => setTimeout(r, 20));
    const after1 = fx.board.getTask(everyday.id);
    assert.equal(after1.status, "done");
    const pipe1 = extractTaskPipelineMetadata(after1.metadata, after1.sourceRef);
    assert.equal(pipe1.execution?.resolvedMode, "decompose");
    assert.deepEqual(pipe1.execution?.activeNodes, ["local", "ubuntu2"]);
    assert.equal(pipe1.execution?.qa.round, 2);
    assert.equal(pipe1.execution?.qa.escalations.length, 1);
    assert.equal(pipe1.execution?.closeout?.cleanedWorktrees, true);
    assert.equal(finishedEvents.length, 1);

    // Protected repo -> open_pr -> pr_open -> completePrAndFinish -> done
    const core = fx.board.createTask({
      project: "magele758/core-protected",
      title: "Refactor auth",
    });
    const spec2 = bridge.buildExecutionSpec(core);
    assert.equal(spec2.closeoutPolicy.mode, "open_pr");
    assert.equal(spec2.closeoutPolicy.protectedRepo, true);

    await bridge.launchExecution(core.id, { formation: "pair" });
    const h2 = handles.at(-1)!;
    h2.emitEvent({
      event: "closeout_completed",
      policy: "open_pr",
      status: "pr_open",
      pr_url: "https://github.com/magele758/core-protected/pull/99",
      cleaned_worktrees: true,
      cleaned_branches: true,
      cleaned_temp_dirs: true,
      cleaned_terminals: true,
    });
    h2.finish(0);

    await new Promise((r) => setTimeout(r, 20));
    const after2 = fx.board.getTask(core.id);
    assert.equal(after2.status, "pr_open");
    assert.equal(after2.prUrl, "https://github.com/magele758/core-protected/pull/99");

    await pipeline.completePrAndFinish(core.id, { summary: "Merged PR #99" });
    assert.equal(fx.board.getTask(core.id).status, "done");
    assert.deepEqual(finishedPipelineTasks, [core.id]);

    // Escalate & Abort
    const stuck = fx.board.createTask({ project: "magele758/everyday-tool", title: "Stuck bug" });
    await bridge.launchExecution(stuck.id, { formation: "solo" });
    const runningHandle = handles.at(-1)!;
    await bridge.escalateTask(stuck.id, "pair");
    assert.equal(runningHandle.killed, true);
    bridge.abortTask(stuck.id);
    assert.equal(fx.board.getTask(stuck.id).status, "failed");

    bridge.dispose();
  } finally {
    fx.cleanup();
  }
});

test("Pipeline & Fleet HTTP routes require authentication and serve board/policies/nodes cleanly", async () => {
  const fx = makeTempFixture();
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
    const bridge = new HflowBridgeService({
      taskPlanning: fx.board,
      execHflow: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          nodes: [{ id: "local", host_alias: "local", os: "darwin", is_local: true, online: true, executor_kind: "herdr", available_clis: ["codex"] }],
        }),
      }),
    });
    const pipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      getFleetNodes: () => bridge.probeFleetNodes(false),
    });
    registerExecutionPipelineRoutes(app, pipeline, requireUser);
    registerHflowBridgeRoutes(app, bridge, requireUser);

    const unauth = await app.request("/api/opc/pipeline/board");
    assert.equal(unauth.status, 401);

    const authedBoard = await app.request("/api/opc/pipeline/board", { headers: { "x-test-user": "founder" } });
    assert.equal(authedBoard.status, 200);
    const body = (await authedBoard.json()) as { counts: { total: number }; fleetNodes: Array<{ hostAlias: string }> };
    assert.equal(body.counts.total, 0);
    assert.equal(body.fleetNodes[0]?.hostAlias, "local");

    const putPolicy = await app.request("/api/opc/pipeline/repo-policies", {
      method: "PUT",
      headers: { "x-test-user": "founder", "content-type": "application/json" },
      body: JSON.stringify({ repo: "magele758/agent-chatroom", protectedRepo: true }),
    });
    assert.equal(putPolicy.status, 200);

    const fleetRes = await app.request("/api/opc/fleet/nodes", { headers: { "x-test-user": "founder" } });
    assert.equal(fleetRes.status, 200);
  } finally {
    fx.cleanup();
  }
});

test("Pipeline task single delete, batch delete, and batch stage transition routes", async () => {
  const fx = makeTempFixture();
  try {
    const cleanedTabs: string[] = [];
    const finishedIds: string[] = [];
    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 400);
      return c.json({ error: "internal" }, 500);
    });
    const requireUser = (c: { req: { header: (k: string) => string | undefined } }) => {
      if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
      return { id: "u1", name: "founder" };
    };
    const pipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      cleanupTaskTab: (taskId) => {
        cleanedTabs.push(taskId);
      },
      onTaskFinished: (taskId) => {
        finishedIds.push(taskId);
      },
    });
    registerExecutionPipelineRoutes(app, pipeline, requireUser);
    const headers = { "x-test-user": "founder", "content-type": "application/json" };

    const t1 = fx.board.createTask({ project: "opc-os", title: "Task One", priority: 10 });
    const t2 = fx.board.createTask({
      project: "opc-os",
      title: "Task Two",
      priority: 8,
      metadata: { design: { status: "grilling" } },
    });
    const t3 = fx.board.createTask({ project: "opc-os", title: "Task Three", priority: 5 });

    // Validation checks
    const badStage = await app.request("/api/opc/pipeline/tasks/batch-stage", {
      method: "POST",
      headers,
      body: JSON.stringify({ taskIds: [t1.id], targetStage: "unknown" }),
    });
    assert.equal(badStage.status, 400);

    const emptyBatch = await app.request("/api/opc/pipeline/tasks/batch-delete", {
      method: "POST",
      headers,
      body: JSON.stringify({ taskIds: [] }),
    });
    assert.equal(emptyBatch.status, 400);

    // Batch move t2 back to todo (resets active design.status) and t1 to working
    const toTodoRes = await app.request("/api/opc/pipeline/tasks/batch-stage", {
      method: "POST",
      headers,
      body: JSON.stringify({ taskIds: [t2.id], targetStage: "todo" }),
    });
    assert.equal(toTodoRes.status, 200);
    assert.equal(fx.board.getTask(t2.id).status, "todo");
    assert.equal((fx.board.getTask(t2.id).metadata as { design?: { status?: string } })?.design?.status, "idle");

    const toWorkingRes = await app.request("/api/opc/pipeline/tasks/batch-stage", {
      method: "POST",
      headers,
      body: JSON.stringify({ taskIds: [t1.id, t2.id], targetStage: "working" }),
    });
    assert.equal(toWorkingRes.status, 200);
    const workingBody = (await toWorkingRes.json()) as { updatedIds: string[]; targetStage: string };
    assert.equal(workingBody.targetStage, "working");
    assert.deepEqual(workingBody.updatedIds, [t1.id, t2.id]);
    assert.equal(fx.board.getTask(t1.id).status, "in_progress");

    // Batch move t1 to finish -> triggers cleanupTaskTab & onTaskFinished
    const toFinishRes = await app.request("/api/opc/pipeline/tasks/batch-stage", {
      method: "POST",
      headers,
      body: JSON.stringify({ taskIds: [t1.id], targetStage: "finish" }),
    });
    assert.equal(toFinishRes.status, 200);
    assert.equal(fx.board.getTask(t1.id).status, "done");
    assert.ok(cleanedTabs.includes(t1.id));
    assert.deepEqual(finishedIds, [t1.id]);

    // Single delete t3
    const delSingleRes = await app.request(`/api/opc/pipeline/tasks/${t3.id}`, {
      method: "DELETE",
      headers: { "x-test-user": "founder" },
    });
    assert.equal(delSingleRes.status, 200);
    const delSingleBody = (await delSingleRes.json()) as { deletedIds: string[] };
    assert.deepEqual(delSingleBody.deletedIds, [t3.id]);
    assert.ok(cleanedTabs.includes(t3.id));

    // Batch delete t1 & t2
    const delBatchRes = await app.request("/api/opc/pipeline/tasks/batch-delete", {
      method: "POST",
      headers,
      body: JSON.stringify({ taskIds: [t1.id, t2.id] }),
    });
    assert.equal(delBatchRes.status, 200);
    const delBatchBody = (await delBatchRes.json()) as { deletedIds: string[]; failedIds: unknown[] };
    assert.equal(delBatchBody.deletedIds.length, 2);
    assert.equal(delBatchBody.failedIds.length, 0);

    const boardAfter = await pipeline.getFourStageBoard();
    assert.equal(boardAfter.counts.total, 0);
  } finally {
    fx.cleanup();
  }
});

test("Finish list archive state persists without deleting, isolates archived view, and rejects non-finished tasks", async () => {
  const fx = makeTempFixture();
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
    const pipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
    });
    registerExecutionPipelineRoutes(app, pipeline, requireUser);
    const headers = { "x-test-user": "founder", "content-type": "application/json" };

    const todoTask = fx.board.createTask({ project: "opc-os", title: "Active Todo", status: "todo" });
    const designTask = fx.board.createTask({ project: "opc-os", title: "Active Design", status: "designing" });
    const workingTask = fx.board.createTask({ project: "opc-os", title: "Active Working", status: "in_progress" });
    const doneTaskA = fx.board.createTask({ project: "opc-os", title: "Done Alpha", status: "done", priority: 6 });
    const doneTaskB = fx.board.createTask({ project: "opc-os", title: "Done Beta", status: "done", priority: 8 });
    const publishedTask = fx.board.createTask({ project: "other-repo", title: "Published Release", status: "published" });
    const legacyArchivedTask = fx.board.createTask({ project: "other-repo", title: "Legacy Archived Item", status: "archived" });

    // Legacy archived item must NOT appear in ordinary finish list
    const initialBoard = await pipeline.getFourStageBoard();
    assert.equal(initialBoard.counts.todo, 1);
    assert.equal(initialBoard.counts.design, 1);
    assert.equal(initialBoard.counts.working, 1);
    assert.equal(initialBoard.counts.finish, 3);
    assert.equal(initialBoard.counts.archived, 1);
    assert.equal(initialBoard.counts.total, 7);
    assert.deepEqual(
      initialBoard.stages.finish.map((t) => t.id).sort(),
      [doneTaskA.id, doneTaskB.id, publishedTask.id].sort(),
    );
    assert.deepEqual(initialBoard.archived.map((t) => t.id), [legacyArchivedTask.id]);
    assert.ok(initialBoard.stages.finish.every((t) => t.status !== "archived"));

    // Unauthenticated archive/unarchive rejected with 401
    assert.equal((await app.request(`/api/opc/pipeline/tasks/${doneTaskA.id}/archive`, { method: "POST" })).status, 401);
    assert.equal((await app.request(`/api/opc/pipeline/tasks/${legacyArchivedTask.id}/unarchive`, { method: "POST" })).status, 401);

    // Non-completed tasks cannot be archived (409) and remain in their original columns
    for (const nonFinished of [todoTask, designTask, workingTask]) {
      const rejectRes = await app.request(`/api/opc/pipeline/tasks/${nonFinished.id}/archive`, {
        method: "POST",
        headers,
      });
      assert.equal(rejectRes.status, 409);
      assert.equal(fx.board.getTask(nonFinished.id).status, nonFinished.status);
    }

    // Archive doneTaskA via HTTP route
    const completedAtBefore = fx.board.getTask(doneTaskA.id).completedAt;
    const archiveRes = await app.request(`/api/opc/pipeline/tasks/${doneTaskA.id}/archive`, {
      method: "POST",
      headers,
    });
    assert.equal(archiveRes.status, 200);
    const archiveBody = (await archiveRes.json()) as { archived: boolean; task: { id: string; status: string; completedAt: string | null } };
    assert.equal(archiveBody.archived, true);
    assert.equal(archiveBody.task.status, "archived");
    assert.equal(archiveBody.task.completedAt, completedAtBefore);

    // Archiving an already archived task is idempotent
    const archiveAgainRes = await app.request(`/api/opc/pipeline/tasks/${doneTaskA.id}/archive`, {
      method: "POST",
      headers,
    });
    assert.equal(archiveAgainRes.status, 200);

    // Task still exists in DB (not deleted) with archivedAt & archivedFromStatus persisted
    const persisted = fx.board.getTask(doneTaskA.id);
    assert.equal(persisted.status, "archived");
    const persistedPipe = extractTaskPipelineMetadata(persisted.metadata, persisted.sourceRef);
    assert.ok(persistedPipe.archivedAt);
    assert.equal(persistedPipe.archivedFromStatus, "done");

    // Re-read board via fresh service instance (simulating page refresh / restart)
    const reloadedPipeline = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
    });
    const boardAfterArchive = await reloadedPipeline.getFourStageBoard({ project: "opc-os" });
    assert.equal(boardAfterArchive.counts.todo, 1);
    assert.equal(boardAfterArchive.counts.design, 1);
    assert.equal(boardAfterArchive.counts.working, 1);
    assert.equal(boardAfterArchive.counts.finish, 1);
    assert.equal(boardAfterArchive.counts.archived, 1);
    assert.deepEqual(boardAfterArchive.stages.finish.map((t) => t.id), [doneTaskB.id]);
    assert.deepEqual(boardAfterArchive.archived.map((t) => t.id), [doneTaskA.id]);

    // Archive publishedTask and verify unarchive restores original "published" status and clears metadata
    const archivePubRes = await app.request(`/api/opc/pipeline/tasks/${publishedTask.id}/archive`, {
      method: "POST",
      headers,
    });
    assert.equal(archivePubRes.status, 200);
    const unarchivePubRes = await app.request(`/api/opc/pipeline/tasks/${publishedTask.id}/unarchive`, {
      method: "POST",
      headers,
    });
    assert.equal(unarchivePubRes.status, 200);
    const restoredPub = fx.board.getTask(publishedTask.id);
    assert.equal(restoredPub.status, "published");
    assert.equal(extractTaskPipelineMetadata(restoredPub.metadata, restoredPub.sourceRef).archivedAt, null);
    assert.equal(extractTaskPipelineMetadata(restoredPub.metadata, restoredPub.sourceRef).archivedFromStatus, null);

    // Unarchiving a non-archived task returns 409
    const badUnarchive = await app.request(`/api/opc/pipeline/tasks/${doneTaskB.id}/unarchive`, {
      method: "POST",
      headers,
    });
    assert.equal(badUnarchive.status, 409);

    // Batch moving an archived task back to finish clears archive metadata and preserves "published" without re-firing onTaskFinished
    const finishedCallbackIds: string[] = [];
    const pipelineWithHook = new ExecutionPipelineService({
      db: fx.store.db,
      taskPlanning: fx.board,
      onTaskFinished: (taskId) => {
        finishedCallbackIds.push(taskId);
      },
    });
    assert.equal(pipelineWithHook.archiveTask(publishedTask.id).archived, true);
    const batchRestore = await pipelineWithHook.batchTransitionStage([doneTaskA.id, publishedTask.id], "finish");
    assert.deepEqual(batchRestore.updatedIds, [doneTaskA.id, publishedTask.id]);
    assert.equal(fx.board.getTask(doneTaskA.id).status, "done");
    assert.equal(fx.board.getTask(publishedTask.id).status, "published");
    assert.deepEqual(finishedCallbackIds, []);
    assert.equal(extractTaskPipelineMetadata(fx.board.getTask(doneTaskA.id).metadata, doneTaskA.sourceRef).archivedAt, null);
    assert.equal(extractTaskPipelineMetadata(fx.board.getTask(doneTaskA.id).metadata, doneTaskA.sourceRef).archivedFromStatus, null);

    // Top-level legacy archivedFromStatus: "published" also restores cleanly
    const legacyPublished = fx.board.createTask({
      project: "other-repo",
      title: "Legacy Top-Level Archived Published",
      status: "archived",
      metadata: { archivedFromStatus: "published", archivedAt: "2026-01-01T00:00:00.000Z" },
    });
    const unarchiveLegacy = await pipelineWithHook.unarchiveTask(legacyPublished.id);
    assert.equal(unarchiveLegacy.task.status, "published");
    assert.equal(extractTaskPipelineMetadata(unarchiveLegacy.task.metadata, unarchiveLegacy.task.sourceRef).archivedAt, null);

    // Re-archive doneTaskA for subsequent cap & reopen persistence test
    assert.equal((await app.request(`/api/opc/pipeline/tasks/${doneTaskA.id}/archive`, { method: "POST", headers })).status, 200);

    // Archived tasks do NOT consume FINISH_CAP (40) budget of ordinary completed tasks
    for (let i = 0; i < 42; i++) {
      fx.board.createTask({ project: "cap-proj", title: `Archived Cap ${i}`, status: "archived", priority: 10 });
    }
    const freshDone = fx.board.createTask({ project: "cap-proj", title: "Fresh Done Low Prio", status: "done", priority: 1 });
    const capBoard = await reloadedPipeline.getFourStageBoard();
    assert.ok(capBoard.stages.finish.some((t) => t.id === freshDone.id));
    assert.ok(capBoard.stages.finish.every((t) => t.status !== "archived"));
    assert.ok(capBoard.archived.every((t) => t.status === "archived"));
    assert.equal(capBoard.counts.archived, 44);

    // Close and reopen SQLite DB on disk to prove durable persistence across restart
    const dbFile = join(fx.dir, "test.db");
    fx.store.db.close();
    const reopenedStore = openStore(dbFile);
    try {
      const reopenedTasks = new TaskPlanningStore(reopenedStore.db);
      const reopenedPipeline = new ExecutionPipelineService({
        db: reopenedStore.db,
        taskPlanning: reopenedTasks,
      });
      const reopenedTask = reopenedTasks.getTask(doneTaskA.id);
      assert.equal(reopenedTask.status, "archived");
      assert.equal(reopenedTask.completedAt, completedAtBefore);
      const reopenedBoard = await reopenedPipeline.getFourStageBoard({ project: "opc-os" });
      assert.deepEqual(reopenedBoard.stages.finish.map((t) => t.id), [doneTaskB.id]);
      assert.deepEqual(reopenedBoard.archived.map((t) => t.id), [doneTaskA.id]);
    } finally {
      reopenedStore.db.close();
    }
  } finally {
    fx.cleanup();
  }
});
