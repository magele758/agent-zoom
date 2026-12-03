import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import {
  PPENG_PROTECTED_FLOOR_FILES,
  type PpengCapabilityArtifacts,
  type PpengCompareReportSummary,
  type PpengEvalSignal,
} from "./ppeng-eval-gate-types.ts";
import { ApiError } from "./server/logic.ts";
import { checkPpengCapabilityGate, classifyPpengCapabilityEvidence, evaluatePpengCapabilityGate, isPpengAgentCoreTarget, ppengTaskTarget, type PpengGateEvaluator } from "./server/ppeng-eval-gate.ts";
import { registerTaskPlanningRoutes } from "./server/task-planning.ts";

const headSha = "a".repeat(40);
const fastEval = { exitCode: 0, daemonOk: true, totalCases: 3, passedCases: 3, failedCases: 0, skippedCases: 0 };
const docs: PpengCapabilityArtifacts = { diffKnown: true, changedPaths: ["doc/guide.md"], headSha, fastEval, wiringVerifyExitCode: 0 };
const live: PpengCompareReportSummary = {
  evaluationKind: "live",
  gitSha: headSha,
  dirty: false,
  control: false,
  promotionEligible: true,
  verdict: "non_inferior",
  baselinePassRate: 0.9,
  candidatePassRate: 0.9,
  categoryDrops: [{ category: "tools", drop: 0 }],
  tokenRatio: 1,
  latencyRatio: 1,
};
const capability = { ...docs, changedPaths: ["./packages/agent-loop/src/runtime.ts"], liveCompare: live };

function assertBlocked(artifacts: PpengCapabilityArtifacts, signal: PpengEvalSignal) {
  const gate = classifyPpengCapabilityEvidence(artifacts);
  assert.equal(gate.applies, true);
  assert.equal(gate.ok, false);
  assert.equal(gate.httpStatus, 422);
  assert.equal(gate.httpCode, "capability_eval_degraded");
  assert.equal(gate.deliveryState, "verify_failed");
  assert.equal(gate.verifyPassed, false);
  assert.ok(gate.signals.includes(signal), gate.reason);
}

function planningHttpFixture(t: TestContext, evaluatePpengGate?: PpengGateEvaluator) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const app = new Hono();
  app.onError((error, c) => {
    if (!(error instanceof ApiError)) throw error;
    return c.json({ error: error.code }, error.status as 422);
  });
  const store = registerTaskPlanningRoutes(app, db, undefined, () => ({ id: "founder" }), { evaluatePpengGate });
  const patch = (path: string, body: object) => app.request(`/api/opc/planning/tasks/${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { store, patch };
}

test("both planning PATCH routes enforce the ppeng completion gate", async (t) => {
  const { store, patch } = planningHttpFixture(t);
  const guarded = store.createTask({ project: "ppeng-agent-bot", title: "Needs capability evidence" });
  const ordinary = store.createTask({ project: "ordinary", title: "Ordinary planning task" });
  for (const [path, body] of [
    [guarded.id, { status: "done", project: "ordinary", metadata: {} }],
    [`${guarded.id}/status`, { status: "published" }],
    [ordinary.id, { status: "done", project: "ppeng-agent-core" }],
  ] as const) {
    const res = await patch(path, body);
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: "capability_eval_degraded" });
  }
  assert.equal(store.getTask(guarded.id).status, "todo");
  assert.equal(store.getTask(ordinary.id).status, "todo");
  assert.equal((await patch(`${ordinary.id}/status`, { status: "done" })).status, 200);
});

test("planning completion uses the persisted run and preserves a failure written during evaluation", async (t) => {
  const repoPath = mkdtempSync(join(tmpdir(), "opc-ppeng-planning-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  let onStarted!: () => void;
  let allowEvaluation!: () => void;
  const started = new Promise<void>(resolve => { onStarted = resolve; });
  const finish = new Promise<void>(resolve => { allowEvaluation = resolve; });
  const { store, patch } = planningHttpFixture(t, async options => {
    assert.equal(options.closeoutRunId, "run-123");
    assert.equal(options.targetSha, undefined);
    onStarted();
    await finish;
    return classifyPpengCapabilityEvidence(docs);
  });
  const delivery = { state: "awaiting_closeout", pendingRunId: "run-123", headSha };
  const task = store.createTask({
    project: "ppeng-agent-core", title: "Concurrent completion",
    metadata: { directDispatch: { repoPath, delivery } },
  });
  const pending = patch(task.id, { status: "done", metadata: { draft: "stale" } });
  await started;
  const failed = { ...delivery, state: "verify_failed", verifyPassed: false };
  store.updateTask(task.id, { metadata: { directDispatch: { repoPath, delivery: failed } } });
  allowEvaluation();
  const res = await pending;
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: "capability_eval_degraded" });
  assert.deepEqual(store.getTask(task.id).metadata.directDispatch, { repoPath, delivery: failed });
  assert.equal(store.getTask(task.id).status, "todo");
});

test("planning completion accepts a ppeng target after the evaluator passes", async (t) => {
  const repoPath = mkdtempSync(join(tmpdir(), "opc-ppeng-planning-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "@ppeng/agent-workspace" }));
  let evaluated = 0;
  const { store, patch } = planningHttpFixture(t, async options => {
    assert.equal(options.repoPath, repoPath);
    evaluated += 1;
    return classifyPpengCapabilityEvidence(docs);
  });
  store.setCompletionRepoResolver(() => repoPath);
  const task = store.createTask({ project: "internal-alias", title: "Known checkout" });
  assert.equal((await patch(task.id, { status: "published" })).status, 200);
  assert.equal(evaluated, 1);
  assert.equal(store.getTask(task.id).status, "published");
});

test("ppeng target identity matches aliases, canonical metadata, repository slugs, and the package manifest", (t) => {
  const repoPath = mkdtempSync(join(tmpdir(), "opc-ppeng-target-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  for (const target of [
    { project: " ppeng-agent-core " },
    { project: "Magele758/ppeng-agent-core" },
    { projectKey: "PPENG-AGENT-BOT" },
    { canonicalProject: "ppeng-agent-bot" },
    { repoFullName: "Magele758/ppeng-agent-core" },
    { repoFullName: "magele758/ppeng-agent-bot" },
  ]) assert.equal(isPpengAgentCoreTarget(target), true);

  assert.equal(isPpengAgentCoreTarget({ project: "ppeng-agent-core-docs", repoFullName: "other/ppeng-agent-core" }), false);
  writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "@other/agent-workspace" }));
  assert.equal(isPpengAgentCoreTarget({ repoPath }), false);
  writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "@ppeng/agent-workspace" }));
  assert.equal(isPpengAgentCoreTarget({ repoPath }), true);
});

test("a ppeng PR already stored on the task is retained when a different PR is reported", () => {
  const target = ppengTaskTarget({
    project: "opc-os",
    prUrl: "https://github.com/magele758/ppeng-agent-core/pull/23",
  }, null, "https://github.com/magele758/agent-chatroom/pull/15");
  assert.equal(target.repoFullName, "magele758/ppeng-agent-core");
  assert.equal(isPpengAgentCoreTarget(target), true);
});

test("ppeng gate rejects a missing or unrelated workspace before running any eval commands", async (t) => {
  const repoPath = mkdtempSync(join(tmpdir(), "opc-ppeng-unrelated-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  for (const path of [null, join(repoPath, "missing"), repoPath]) {
    const gate = await evaluatePpengCapabilityGate({
      project: "ppeng-agent-core",
      repoPath: path,
      exec: () => assert.fail("unverified checkout must not run eval commands"),
    });
    assert.equal(gate.applies, true);
    assert.equal(gate.httpCode, "capability_eval_degraded");
    assert.deepEqual(gate.signals, ["invalid"]);
  }
  let evaluated = false;
  const reason = await checkPpengCapabilityGate({ project: "ppeng-agent-core", repoPath: null }, async () => {
    evaluated = true;
    return classifyPpengCapabilityEvidence(docs);
  });
  assert.equal(evaluated, true);
  assert.match(reason ?? "", /invalid/);
});

test("non-ppeng targets do not invoke the evaluator commands even with a negative verdict", async () => {
  const gate = await evaluatePpengCapabilityGate({
    project: "another-agent",
    explicitCallbackVerdict: "degraded",
    exec: () => assert.fail("non-ppeng evaluator command"),
  });
  assert.equal(gate.applies, false);
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.signals, []);
});

test("fast failures, skipped cases, daemon exit 2, and timeouts block delivery", () => {
  assertBlocked({ ...docs, fastEval: { ...fastEval, exitCode: 1, passedCases: 2, failedCases: 1 } }, "fast_failed");
  assertBlocked({ ...docs, fastEval: { ...fastEval, passedCases: 2, skippedCases: 1 } }, "fast_skipped");
  assertBlocked({ ...docs, fastEval: { ...fastEval, exitCode: 2 } }, "daemon_missing");
  assertBlocked({ ...docs, fastEval: { ...fastEval, timedOut: true } }, "fast_timeout");
  assertBlocked({ ...docs, fastEval: { ...fastEval, totalCases: 0, passedCases: 0 } }, "fast_failed");
});

test("wiring failures, floor tampering, and dropped frozen cases block delivery", () => {
  assertBlocked({ ...docs, wiringVerifyExitCode: 1 }, "verify_wiring_failed");
  for (const path of PPENG_PROTECTED_FLOOR_FILES) {
    assertBlocked({ ...docs, changedPaths: [path] }, "floor_tampered");
    assert.equal(classifyPpengCapabilityEvidence({ ...docs, changedPaths: [path], allowFloorUpdate: true }).ok, true);
  }
  assertBlocked({ ...docs, floorCheck: { verdict: "dropped", droppedTaskIds: ["session-history"] } }, "dropped");
});

test("regressed, dropped, blocked and inconclusive live verdicts block delivery", () => {
  for (const verdict of ["regressed", "dropped", "blocked", "inconclusive"] as const) {
    assertBlocked({ ...capability, liveCompare: { ...live, verdict } }, verdict);
  }
  assertBlocked({ ...capability, liveCompare: { ...live, regressions: ["session-history"] } }, "regressed");
  assertBlocked({ ...capability, liveCompare: { ...live, blockers: ["tool-routing"] } }, "blocked");
});

test("five percentage points of pass-rate and category drop are allowed at the inclusive boundary", () => {
  const boundary = { ...live, baselinePassRate: 0.9, candidatePassRate: 0.85, categoryDrops: [{ category: "tools", drop: 0.9 - 0.85 }] };
  assert.equal(classifyPpengCapabilityEvidence({ ...capability, liveCompare: boundary }).ok, true);
  assertBlocked({ ...capability, liveCompare: { ...boundary, candidatePassRate: 0.8499 } }, "pass_rate_drop");
  assertBlocked({ ...capability, liveCompare: { ...boundary, categoryDrops: [{ category: "tools", drop: 0.0501 }] } }, "category_drop");
});

test("token and latency ratios respect their own limits and weakened policy blocks otherwise passing evidence", () => {
  assert.equal(classifyPpengCapabilityEvidence({ ...capability, liveCompare: { ...live, tokenRatio: 1.2, latencyRatio: 1.5 } }).ok, true);
  assertBlocked({ ...capability, liveCompare: { ...live, tokenRatio: 1.21 } }, "budget_regression");
  assertBlocked({ ...capability, liveCompare: { ...live, latencyRatio: 1.51 } }, "budget_regression");
  assertBlocked({ ...capability, liveCompare: { ...live, policyWeakened: true } }, "weakened_policy");
});

test("documentation can pass without live evidence while capability changes need live evidence bound to clean HEAD", () => {
  const docsGate = classifyPpengCapabilityEvidence(docs);
  assert.equal(docsGate.applies, true);
  assert.equal(docsGate.touchesCapabilityPaths, false);
  assert.equal(docsGate.ok, true);
  assertBlocked({ ...capability, liveCompare: null }, "missing_live_evidence");
  assertBlocked({ ...docs, diffKnown: false }, "missing_live_evidence");
  assert.equal(classifyPpengCapabilityEvidence(capability).touchesCapabilityPaths, true);
  for (const invalid of [{ evaluationKind: "simulation" }, { gitSha: "b".repeat(40) }, { dirty: true }, { control: true }]) {
    assertBlocked({ ...capability, liveCompare: { ...live, ...invalid } }, "live_capability_not_established");
  }
});

test("a negative callback is sufficient to block a ppeng target without a local workspace", async () => {
  const gate = await evaluatePpengCapabilityGate({
    project: "ppeng-agent-bot",
    explicitCallbackVerdict: " RegresSed ",
    exec: () => assert.fail("explicit degradation should fail before starting commands"),
  });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.signals, ["explicit_degraded_claim"]);
});

test("a pending hflow closeout must resolve to an evaluated worktree of the dispatch repository", async (t) => {
  const hflowHome = mkdtempSync(join(tmpdir(), "opc-ppeng-hflow-"));
  t.after(() => rmSync(hflowHome, { recursive: true, force: true }));
  const repoPath = join(hflowHome, "ppeng-agent-core");
  const unrelated = join(hflowHome, "unrelated");
  for (const dir of [repoPath, unrelated]) {
    mkdirSync(dir);
    execFileSync("git", ["init", "-q"], { cwd: dir });
  }
  writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "@ppeng/agent-workspace" }));
  const ledger = new DatabaseSync(join(hflowHome, "ledger.db"));
  ledger.exec("CREATE TABLE runs (run_id TEXT, repo_path TEXT, base_sha TEXT, summary TEXT)");
  ledger.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run("run-cross-repo", repoPath, headSha, JSON.stringify({
    work_dir: unrelated,
    subject_sha: headSha,
  }));
  ledger.close();
  for (const closeoutRunId of ["run-missing", "run-cross-repo"]) {
    const gate = await evaluatePpengCapabilityGate({
      project: "ppeng-agent-core", repoPath, hflowHome, closeoutRunId,
      exec: () => assert.fail("unbound worktrees must fail before running eval commands"),
    });
    assert.equal(gate.ok, false);
    assert.ok(gate.signals.includes("invalid"));
    assert.ok(gate.signals.includes("missing_live_evidence"));
  }
});
