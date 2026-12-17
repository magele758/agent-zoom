import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { WorkflowDetail, WorkflowEvidence } from "./workflow-types.ts";
import { openDatabase } from "./server/db.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { planSchema } from "./server/workflow/contract.ts";
import type { ExecutionStatus, LaunchSpec, WorkflowExecutor } from "./server/workflow/executor.ts";
import { WorkflowService } from "./server/workflow/service.ts";

class TestHost implements WorkflowExecutor {
  readonly name = "herdr";
  launched: LaunchSpec[] = [];

  async launch(spec: LaunchSpec) {
    this.launched.push(spec);
  }

  async status(): Promise<ExecutionStatus> {
    return { state: "running", terminal: "t1" };
  }
}

const request = { version: 1 as const, requestId: "once", source: "agent-cli", context: "origin:42", goal: "fixed change" };

function fixture(t: TestContext, overrides: Partial<ConstructorParameters<typeof WorkflowService>[1]> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "kunlun-p0-"));
  const workspace = join(directory, "project");
  execFileSync("git", ["init", "-q", workspace]);
  writeFileSync(join(workspace, "example.txt"), "baseline\n");
  execFileSync("git", ["-C", workspace, "add", "example.txt"]);
  execFileSync("git", ["-C", workspace, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"]);
  const db = openDatabase(join(directory, "db"));
  const service = new WorkflowService(db, {
    workspace, attemptRoot: join(directory, "attempts"), backendKey: "test", boardUrl: "http://localhost",
    implement: ["/usr/bin/true", "implement"], review: ["/usr/bin/true", "review"], ...overrides,
  }, new TestHost());
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  return service;
}

function planCard(run: WorkflowDetail) {
  const current = run.cards.find(item => item.revision === run.summary.revision && item.kind === "plan");
  assert.ok(current);
  return { cardId: current.id, revision: current.revision };
}

function receipt(run: WorkflowDetail, id: string): WorkflowEvidence {
  const attempt = run.attempts.find(item => item.id === id);
  assert.ok(attempt);
  return {
    runId: run.id, nodeId: attempt.nodeId, attemptId: attempt.id, revision: attempt.revision,
    outcome: "succeeded", summary: "verified output", patch: "", artifacts: [],
    checks: [{ name: "verify", exitCode: 0, output: "ok" }],
  };
}

async function dispatched(t: TestContext, overrides: Partial<ConstructorParameters<typeof WorkflowService>[1]>) {
  const service = fixture(t, overrides);
  let run = service.submit(request);
  service.decide(run.id, { ...planCard(run), action: "approve" }, "人");
  await service.tick();
  run = service.get(run.id);
  const attempt = run.attempts[0];
  assert.ok(attempt);
  assert.equal(existsSync(attempt.worktree), true);
  return { service, run, attempt };
}

test("a success receipt fails when the registered verify command exits non-zero", async t => {
  const { service, run, attempt } = await dispatched(t, {
    resolveAssetVerifyCommand: () => "node -e \"process.exit(3)\"",
  });
  const recorded = service.recordReceipt(run.id, receipt(run, attempt.id));
  assert.equal(recorded.attempts.length, 1);
  assert.equal(recorded.attempts[0].state, "failed");
  assert.equal(recorded.attempts[0].evidence?.outcome, "failed");
  assert.match(recorded.attempts[0].problem ?? "", /退出码 3/);
  assert.equal(recorded.attempts[0].costSource, "unknown");
});

test("a receipt command that differs from the asset registry is rejected", async t => {
  const { service, run, attempt } = await dispatched(t, {
    resolveAssetVerifyCommand: () => "npm test",
  });
  assert.throws(() => service.recordReceipt(run.id, { ...receipt(run, attempt.id), command: "echo ok" }), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal(error.message, "校验命令与资产档案不一致");
    return true;
  });
  const fresh = service.get(run.id);
  assert.equal(fresh.attempts[0].evidence, undefined);
  assert.equal(fresh.attempts[0].state, "running");
});

test("reportTest keeps a pass from becoming done when the registered command fails", () => {
  const store = openStore(":memory:");
  const session = store.session("磊");
  const user = store.userBySession(session.token);
  assert.ok(user && user.type === "user");
  const roomId = store.listRooms(user.id)[0].id;
  const enroll = (handle: string, tags: string) => {
    const joined = store.enroll(store.createJoinCode(user, roomId).code, handle, "codex", tags, 1);
    const agent = store.agentByToken(joined.token);
    assert.ok(agent && agent.type === "agent");
    return agent;
  };
  const coder = enroll("coder", "lab");
  const reviewer = enroll("critic", "review");
  const qa = enroll("probe", "test");
  const taskId = store.postMessage(user, roomId, { kind: "instruction", body: "补测试", tags: "lab" }).task!.id;
  store.claim(coder, taskId, "implementer");
  store.deliver(coder, taskId, "workspace:button", "已交付");
  store.claim(reviewer, taskId, "reviewer");
  store.review(reviewer, taskId, "approve", "通过。");
  store.claim(qa, taskId, "tester");
  store.resolveTaskVerifyCommand = () => "npm test";
  assert.throws(() => store.reportTest(qa, taskId, "pass", "command: echo ok\n看起来过了"), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "verify_command_conflict");
    assert.equal(error.message, "校验命令与资产档案不一致");
    return true;
  });
  store.resolveTaskVerifyCommand = () => "node -e \"process.exit(2)\"";
  const failed = store.reportTest(qa, taskId, "pass", "本机复核");
  assert.equal(failed.status, "changes");
  assert.notEqual(failed.status, "done");
});

test("reserve does not create an attempt when ledger spend is over the node budget", async t => {
  const service = fixture(t, { ledgerSpendUsd: () => ({ ledgerUsd: 5, unknown: false }) });
  const plan = {
    nodes: [
      { id: "build", kind: "implement" as const, title: "实现", instruction: "写代码", dependsOn: [], budgetUsd: 1 },
      { id: "audit", kind: "review" as const, title: "评审", instruction: "看差异", dependsOn: ["build"] },
    ],
    acceptance: ["audit"],
  };
  let run = service.submit({ ...request, requestId: "budget", plan });
  service.decide(run.id, { ...planCard(run), action: "approve" }, "人");
  await service.tick();
  await service.tick();
  run = service.get(run.id);
  assert.equal(run.attempts.length, 0);
  assert.equal(run.events.filter(event => event.kind === "budget_blocked").length, 1);
});

test("unknown ledger cost blocks a side-effect node and still dispatches other work", async t => {
  const service = fixture(t, { ledgerSpendUsd: () => ({ ledgerUsd: 0, unknown: true }) });
  const plan = {
    nodes: [
      { id: "pay", kind: "implement" as const, title: "付款", instruction: "完成付款", dependsOn: [] },
      { id: "build", kind: "implement" as const, title: "实现", instruction: "写代码", dependsOn: [] },
      { id: "audit", kind: "review" as const, title: "评审", instruction: "看差异", dependsOn: ["pay", "build"] },
    ],
    acceptance: ["audit"],
  };
  let run = service.submit({ ...request, requestId: "unknown-cost", plan });
  service.decide(run.id, { ...planCard(run), action: "approve" }, "人");
  await service.tick();
  run = service.get(run.id);
  assert.deepEqual(run.attempts.map(attempt => attempt.nodeId), ["build"]);
  assert.equal(run.events.filter(event => event.kind === "budget_blocked" && event.nodeId === "pay").length, 1);
});

test("side-effect nodes default omitted maxRetries to 0", () => {
  const pay = planSchema.parse({
    nodes: [
      { id: "pay", kind: "implement", title: "付款", instruction: "完成付款", dependsOn: [] },
      { id: "audit", kind: "review", title: "复核", instruction: "检查付款", dependsOn: ["pay"] },
    ],
    acceptance: ["audit"],
  });
  assert.equal(pay.nodes[0].maxRetries, 0);
  assert.equal(Object.hasOwn(pay.nodes[1], "maxRetries"), false);

  const titled = planSchema.parse({
    nodes: [
      { id: "bill", kind: "implement", title: "客户支付", instruction: "发起支付", dependsOn: [] },
      { id: "audit", kind: "review", title: "复核", instruction: "检查账单", dependsOn: ["bill"] },
    ],
    acceptance: ["audit"],
  });
  assert.equal(titled.nodes[0].maxRetries, 0);

  const explicit = planSchema.parse({
    nodes: [
      { id: "pay", kind: "implement", title: "付款", instruction: "完成付款", dependsOn: [], maxRetries: 2 },
      { id: "audit", kind: "review", title: "复核", instruction: "检查付款", dependsOn: ["pay"] },
    ],
    acceptance: ["audit"],
  });
  assert.equal(explicit.nodes[0].maxRetries, 2);

  const normal = planSchema.parse({
    nodes: [
      { id: "build", kind: "implement", title: "实现", instruction: "写代码", dependsOn: [] },
      { id: "audit", kind: "review", title: "评审", instruction: "看差异", dependsOn: ["build"] },
    ],
    acceptance: ["audit"],
  });
  assert.equal(Object.hasOwn(normal.nodes[0], "maxRetries"), false);
  assert.equal(normal.nodes[0].maxRetries, undefined);
});
