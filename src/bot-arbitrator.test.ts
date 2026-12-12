import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { OpcKernel } from "./kernel/index.ts";
import {
  BotArbitratorService,
  parseBotVerdictJson,
  registerBotArbitratorRoutes,
  type BotArbitratorStatusResponse,
  type BotReviewRequest,
  type BotReviewVerdict,
} from "./server/bot-arbitrator.ts";
import { openDatabase } from "./server/db.ts";
import { ApiError } from "./server/logic.ts";
import { StageHomeClient } from "./server/stage-home-client.ts";
import type { ExecutionStatus, LaunchSpec, WorkflowExecutor } from "./server/workflow/executor.ts";
import { WorkflowService } from "./server/workflow/service.ts";
import { workflowMessages } from "./server/zoom-workflow.ts";

function setupReleaseTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS opc_agent_runs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      project TEXT NOT NULL,
      protected_violations TEXT NOT NULL DEFAULT '[]',
      circuit_breaker_reason TEXT,
      verification_json TEXT,
      changed_files TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS opc_releases (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      task_id TEXT,
      project TEXT NOT NULL,
      repo_path TEXT NOT NULL DEFAULT '',
      source_branch TEXT NOT NULL DEFAULT 'agent/agy/test',
      target_branch TEXT NOT NULL DEFAULT 'main',
      mode TEXT NOT NULL DEFAULT 'merge_and_deploy',
      status TEXT NOT NULL DEFAULT 'pending_approval',
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-11-24T10:00:00.000Z',
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS opc_executive_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      config TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    "INSERT OR REPLACE INTO opc_executive_state (singleton, config, updated_at) VALUES (1, ?, ?)",
  ).run(
    JSON.stringify({
      superBotId: "super-bot",
      departmentBotIds: { rd: "bot_rd_vp" },
    }),
    new Date().toISOString(),
  );
}

function seedRelease(
  db: DatabaseSync,
  input: {
    releaseId: string;
    runId: string;
    project: string;
    runStatus?: string;
    verificationPassed?: boolean;
    protectedViolations?: string[];
    releaseStatus?: string;
    sourceBranch?: string;
  },
) {
  db.prepare(
    `INSERT OR REPLACE INTO opc_agent_runs
     (id, status, project, protected_violations, circuit_breaker_reason, verification_json, changed_files)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.runId,
    input.runStatus ?? "completed",
    input.project,
    JSON.stringify(input.protectedViolations ?? []),
    (input.protectedViolations?.length ?? 0) > 0 ? "protected_path_violation" : null,
    JSON.stringify({
      command: "npm test",
      passed: input.verificationPassed ?? true,
      exitCode: input.verificationPassed === false ? 1 : 0,
    }),
    JSON.stringify(["src/index.ts", "src/index.test.ts"]),
  );

  db.prepare(
    `INSERT OR REPLACE INTO opc_releases
     (id, run_id, task_id, project, repo_path, source_branch, target_branch, mode, status)
     VALUES (?, ?, ?, ?, ?, ?, 'main', 'merge_and_deploy', ?)`,
  ).run(
    input.releaseId,
    input.runId,
    `tsk_${input.runId}`,
    input.project,
    "/tmp/repo",
    input.sourceBranch ?? `agent/agy/${input.runId}`,
    input.releaseStatus ?? "pending_approval",
  );
}

async function proposeReleasePacket(
  kernel: OpcKernel,
  releaseId: string,
  project: string,
  title = `生产发布审批：${project} · Add regression tests`,
) {
  return kernel.decisions.propose({
    dedupeKey: `factory:production_release:${releaseId}`,
    domain: "factory",
    kind: "production_release",
    riskLevel: "high",
    projectOrAssetRef: project,
    title,
    backgroundSummary: `验证通过的分支待合入 ${project}`,
    diffOrEvidence: "tests 12 pass 12 fail 0",
    rollbackPlan: "git reset --hard <prev>",
    recommendedOptionId: "approve_deploy",
    tags: ["production_release", "factory", project],
    options: [
      {
        id: "approve_deploy",
        label: "批准合并并上线部署",
        outcome: "approved",
        handlerKey: "factory.release_execute",
        payload: { releaseId, mode: "merge_and_deploy" },
      },
      {
        id: "approve_merge_only",
        label: "仅合并代码（暂不部署）",
        outcome: "approved",
        handlerKey: "factory.release_merge_only",
        payload: { releaseId, mode: "merge_only" },
      },
      {
        id: "reject_release",
        label: "驳回本次发布",
        outcome: "rejected",
        handlerKey: "factory.release_reject",
        payload: { releaseId },
      },
    ],
  });
}

class MockWorkflowExecutor implements WorkflowExecutor {
  readonly name = "herdr";
  async launch(_spec: LaunchSpec) {}
  async status(_attemptId: string): Promise<ExecutionStatus> {
    return { state: "absent" };
  }
}

function createWorkflowFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "opc-arb-wf-"));
  const workspace = join(dir, "repo");
  execFileSync("git", ["init", "-q", workspace]);
  writeFileSync(join(workspace, "README.md"), "# test\n");
  execFileSync("git", ["-C", workspace, "add", "README.md"]);
  execFileSync("git", [
    "-C",
    workspace,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "init",
  ]);
  const db = openDatabase(join(dir, "db"));
  const workflow = new WorkflowService(
    db,
    {
      workspace,
      attemptRoot: join(dir, "attempts"),
      backendKey: "test-backend",
      hostKey: "test-host",
      boardUrl: "http://127.0.0.1:52328",
      implement: ["/usr/bin/true", "implement"],
      review: ["/usr/bin/true", "review"],
    },
    new MockWorkflowExecutor(),
  );
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, workflow, workspace };
}

test("parseBotVerdictJson extracts strict JSON from raw, fenced, and prose-wrapped replies", () => {
  const direct = parseBotVerdictJson('{"verdict":"approve","optionId":"approve_merge_only","reason":"校验全绿","nextStep":"合并"}');
  assert.deepEqual(direct, {
    verdict: "approve",
    optionId: "approve_merge_only",
    reason: "校验全绿",
    nextStep: "合并",
  });

  const fenced = parseBotVerdictJson(
    "审查结论如下：\n```json\n{\"verdict\":\"reject\",\"reason\":\"改动范围越界\",\"nextStep\":\"退回重写\"}\n```\n完成。",
  );
  assert.equal(fenced?.verdict, "reject");
  assert.equal(fenced?.reason, "改动范围越界");

  const embedded = parseBotVerdictJson(
    '经过核验，建议如下：{"verdict":"escalate","reason":"涉及核心逻辑需人工确认"} 谢谢。',
  );
  assert.equal(embedded?.verdict, "escalate");

  assert.equal(parseBotVerdictJson("没有 JSON 的纯文本回答"), null);
  assert.equal(parseBotVerdictJson('{"verdict":"bogus","reason":"x"}'), null);
});

test("BotArbitratorService: off mode skips, advisory logs without resolving, delegated_safe enforces release gates and merge_only", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  setupReleaseTables(db);

  const calls: Array<{ key: string; releaseId: string }> = [];
  kernel.decisions.registerHandler("factory.release_execute", ({ option }) => {
    calls.push({ key: "merge_and_deploy", releaseId: String(option.payload?.releaseId) });
    return { status: "succeeded", mode: "merge_and_deploy" };
  });
  kernel.decisions.registerHandler("factory.release_merge_only", ({ option }) => {
    calls.push({ key: "merge_only", releaseId: String(option.payload?.releaseId) });
    return { status: "succeeded", mode: "merge_only" };
  });
  kernel.decisions.registerHandler("factory.release_reject", ({ option }) => {
    calls.push({ key: "reject", releaseId: String(option.payload?.releaseId) });
    return { status: "rejected" };
  });

  const reviewedReqs: BotReviewRequest[] = [];
  const verdictQueue = new Map<string, BotReviewVerdict>();
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    registry: kernel.registry,
    botReviewer: async (req) => {
      reviewedReqs.push(req);
      return (
        verdictQueue.get(req.targetId) ?? {
          verdict: "approve",
          optionId: "approve_deploy", // Deliberately try to request deploy while policy says merge_only!
          reason: "Diff 简洁且测试全绿，建议合入",
          nextStep: "合入 main 分支",
        }
      );
    },
  });

  // Seed verified release for allowlisted repo
  seedRelease(db, { releaseId: "rel_ok", runId: "run_ok", project: "opc-gtm-kit" });
  const pktOk = await proposeReleasePacket(kernel, "rel_ok", "opc-gtm-kit");

  // 1. Default mode is "off" -> arbitratePending({ dryRun: false }) skips without calling Bot
  const offReport = await service.arbitratePending();
  assert.equal(offReport.effectiveMode, "off");
  assert.equal(offReport.totalProcessed, 0);
  assert.equal(reviewedReqs.length, 0);
  assert.equal(kernel.decisions.get(pktOk.id)?.status, "pending");

  // 2. dryRun=true in off mode previews via advisory without executing or writing audit logs
  const previewReport = await service.arbitratePending({ dryRun: true });
  assert.equal(previewReport.effectiveMode, "advisory");
  assert.equal(previewReport.totalProcessed, 1);
  assert.equal(previewReport.executedCount, 0);
  assert.equal(previewReport.items[0].verdict, "approve");
  assert.equal(previewReport.items[0].optionId, "approve_merge_only");
  assert.equal(service.listLogs().length, 0);
  assert.equal(kernel.decisions.get(pktOk.id)?.status, "pending");

  // 3. Mode "advisory" writes structured log, does NOT resolve
  service.updatePolicy({ arbitrationMode: "advisory" });
  const advisoryRes = await service.arbitrateDecision(pktOk.id);
  assert.equal(advisoryRes.executed, false);
  assert.equal(advisoryRes.verdict, "approve");
  assert.equal(advisoryRes.optionId, "approve_merge_only");
  assert.equal(kernel.decisions.get(pktOk.id)?.status, "pending");
  assert.equal(service.listLogs().length, 1);
  assert.equal(calls.length, 0);

  // 4. Mode "delegated_safe" with autoApproveVerifiedReleases=false -> escalates release
  service.updatePolicy({ arbitrationMode: "delegated_safe", autoApproveVerifiedReleases: false });
  const blockedByFlag = await service.arbitrateDecision(pktOk.id);
  assert.equal(blockedByFlag.executed, false);
  assert.equal(blockedByFlag.escalated, true);
  assert.equal(blockedByFlag.deterministicGate, "auto_release_disabled");
  assert.equal(kernel.decisions.get(pktOk.id)?.status, "pending");

  // 5. Enable autoApproveVerifiedReleases=true (releaseMergeMode="merge_only" default) ->
  //    Even though Bot requested "approve_deploy", service strictly enforces "approve_merge_only"!
  service.updatePolicy({ autoApproveVerifiedReleases: true, releaseMergeMode: "merge_only" });
  const approvedRes = await service.arbitrateDecision(pktOk.id);
  assert.equal(approvedRes.executed, true);
  assert.equal(approvedRes.verdict, "approve");
  assert.equal(approvedRes.optionId, "approve_merge_only");
  assert.equal(approvedRes.actor, "bot:rd-vp");
  assert.equal(approvedRes.botId, "bot_rd_vp");
  assert.deepEqual(calls, [{ key: "merge_only", releaseId: "rel_ok" }]);

  const updatedPacket = kernel.decisions.get(pktOk.id)!;
  assert.equal(updatedPacket.status, "approved");
  assert.equal(updatedPacket.decidedBy, "bot:rd-vp");
  assert.equal(updatedPacket.autoApproved, true);
  assert.match(updatedPacket.decisionNote, /Bot 代理拍板/);

  // Verify kernel event emitted
  const resolvedEvents = kernel.events.list({ topic: "arbitrator.item_resolved" });
  assert.equal(resolvedEvents.length, 1);
  assert.equal(resolvedEvents[0].payload.targetId, pktOk.id);

  // 6. Safety blocks: failed tests, protected violations, unallowlisted project, blocked project, Bot escalate/reject
  seedRelease(db, { releaseId: "rel_fail_test", runId: "run_fail_test", project: "opc-gtm-kit", verificationPassed: false });
  const pktFail = await proposeReleasePacket(kernel, "rel_fail_test", "opc-gtm-kit");
  const failRes = await service.arbitrateDecision(pktFail.id);
  assert.equal(failRes.executed, false);
  assert.equal(failRes.escalated, true);
  assert.equal(failRes.deterministicGate, "verification_not_passed");

  seedRelease(db, { releaseId: "rel_viol", runId: "run_viol", project: "opc-ops-kit", protectedViolations: [".env.prod"] });
  const pktViol = await proposeReleasePacket(kernel, "rel_viol", "opc-ops-kit");
  const violRes = await service.arbitrateDecision(pktViol.id);
  assert.equal(violRes.executed, false);
  assert.equal(violRes.escalated, true);
  assert.equal(violRes.deterministicGate, "protected_path_violation");

  seedRelease(db, { releaseId: "rel_other", runId: "run_other", project: "sensitive-core-repo" });
  const pktOther = await proposeReleasePacket(kernel, "rel_other", "sensitive-core-repo");
  const otherRes = await service.arbitrateDecision(pktOther.id);
  assert.equal(otherRes.executed, false);
  assert.equal(otherRes.escalated, true);
  assert.equal(otherRes.deterministicGate, "project_not_allowlisted");

  // Even with allowedReleaseProjects=["*"], blockedReleaseProjects still blocks!
  service.updatePolicy({ allowedReleaseProjects: ["*"], blockedReleaseProjects: ["sensitive-core-repo"] });
  const blockedProjRes = await service.arbitrateDecision(pktOther.id);
  assert.equal(blockedProjRes.executed, false);
  assert.equal(blockedProjRes.escalated, true);
  assert.equal(blockedProjRes.deterministicGate, "project_blocked");

  // Bot returns "escalate" on verified release -> MUST NOT approve
  seedRelease(db, { releaseId: "rel_bot_esc", runId: "run_bot_esc", project: "opc-commerce-kit" });
  const pktBotEsc = await proposeReleasePacket(kernel, "rel_bot_esc", "opc-commerce-kit");
  verdictQueue.set(pktBotEsc.id, {
    verdict: "escalate",
    reason: "发现潜在边界回归风险，建议人工复核",
    nextStep: "请创始人检查 diff",
  });
  const escRes = await service.arbitrateDecision(pktBotEsc.id);
  assert.equal(escRes.executed, false);
  assert.equal(escRes.escalated, true);
  assert.equal(kernel.decisions.get(pktBotEsc.id)?.status, "pending");

  // Bot returns "reject" on verified release -> executes reject_release cleanly
  seedRelease(db, { releaseId: "rel_bot_rej", runId: "run_bot_rej", project: "opc-commerce-kit" });
  const pktBotRej = await proposeReleasePacket(kernel, "rel_bot_rej", "opc-commerce-kit");
  verdictQueue.set(pktBotRej.id, {
    verdict: "reject",
    reason: "代码包含调试日志残留，打回修改",
    nextStep: "清理日志后重提",
  });
  const rejRes = await service.arbitrateDecision(pktBotRej.id);
  assert.equal(rejRes.executed, true);
  assert.equal(rejRes.verdict, "reject");
  assert.equal(kernel.decisions.get(pktBotRej.id)?.status, "rejected");

  // Duplicate release for an already-succeeded run -> deterministically superseded without calling Bot
  seedRelease(db, {
    releaseId: "rel_prior_done",
    runId: "run_shared_1",
    project: "opc-ops-kit",
    releaseStatus: "succeeded",
    sourceBranch: "agent/agy/shared",
  });
  seedRelease(db, {
    releaseId: "rel_dup_pending",
    runId: "run_shared_1",
    project: "opc-ops-kit",
    releaseStatus: "pending_approval",
    sourceBranch: "agent/agy/shared",
  });
  const pktDup = await proposeReleasePacket(kernel, "rel_dup_pending", "opc-ops-kit");
  const prevReviews = reviewedReqs.length;
  const dupRes = await service.arbitrateDecision(pktDup.id);
  assert.equal(dupRes.executed, true);
  assert.equal(dupRes.verdict, "supersede");
  assert.equal(dupRes.deterministicGate, "already_merged");
  assert.equal(reviewedReqs.length, prevReviews, "duplicate merged release should not call Bot");
  assert.equal(kernel.decisions.get(pktDup.id)?.status, "superseded");

  db.close();
});

test("BotArbitratorService: non-delegable redlines, feature_admission noise filter, and patrol_alert handling", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);

  const actions: string[] = [];
  kernel.decisions.registerHandler("product.signal_promote", () => {
    actions.push("promote");
  });
  kernel.decisions.registerHandler("product.signal_drop", () => {
    actions.push("drop");
  });
  kernel.decisions.registerHandler("product.patrol_snooze", () => {
    actions.push("snooze");
  });
  kernel.decisions.registerHandler("test.pricing", () => {
    actions.push("pricing");
  });

  let botCallCount = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    registry: kernel.registry,
    botReviewer: async (req) => {
      botCallCount++;
      if (req.itemKind === "patrol_alert") {
        return { verdict: "snooze", optionId: "snooze", reason: "非核心任务延后 7 天", nextStep: "下周复查" };
      }
      return { verdict: "approve", reason: "贴合主线且范围明确", nextStep: "入队等待派工" };
    },
  });

  service.updatePolicy({ arbitrationMode: "full_delegated" });

  // 1. pricing_change ALWAYS escalated even in full_delegated
  const pricingPkt = await kernel.decisions.propose({
    dedupeKey: "arb:pricing:1",
    domain: "commercial",
    kind: "pricing_change",
    riskLevel: "critical",
    title: "调整 Pro 套餐价格",
    backgroundSummary: "调价需人工确认",
    options: [{ id: "ok", label: "批准", outcome: "approved", handlerKey: "test.pricing" }],
  });

  // 2. Noisy feature_admission rejected deterministically without calling Bot
  const noisePkt = await kernel.decisions.propose({
    dedupeKey: "arb:noise:1",
    domain: "product",
    kind: "feature_admission",
    riskLevel: "medium",
    title: "候选需求准入评估：GitHub Daily Trending 速览",
    backgroundSummary: "日报摘要",
    options: [
      { id: "promote", label: "准入立项", outcome: "approved", handlerKey: "product.signal_promote" },
      { id: "drop", label: "驳回丢弃", outcome: "rejected", handlerKey: "product.signal_drop" },
    ],
  });

  // 3. Clean feature_admission approved via Bot
  const cleanPkt = await kernel.decisions.propose({
    dedupeKey: "arb:clean:1",
    domain: "product",
    kind: "feature_admission",
    riskLevel: "medium",
    projectOrAssetRef: "pagelens-interpret",
    title: "新增离线字幕导出回归测试",
    backgroundSummary: "明确归属 pagelens-interpret 仓库",
    options: [
      { id: "promote", label: "准入立项", outcome: "approved", handlerKey: "product.signal_promote" },
      { id: "drop", label: "驳回丢弃", outcome: "rejected", handlerKey: "product.signal_drop" },
    ],
  });

  // 4. patrol_alert snoozed via Bot
  const patrolPkt = await kernel.decisions.propose({
    dedupeKey: "arb:patrol:1",
    domain: "product",
    kind: "patrol_alert",
    riskLevel: "medium",
    title: "任务巡检告警：2 项滞留",
    backgroundSummary: "两项非主线任务滞留超过 7 天",
    options: [
      { id: "snooze", label: "延后 7 天", outcome: "snoozed", handlerKey: "product.patrol_snooze" },
    ],
  });

  const report = await service.arbitratePending();
  assert.equal(report.totalProcessed, 4);
  assert.equal(report.escalatedCount, 1);
  assert.equal(report.rejectedCount, 1);
  assert.equal(report.approvedCount, 1);
  assert.equal(report.snoozedCount, 1);
  assert.equal(botCallCount, 2, "only clean feature and patrol should call Bot; pricing & noise handled deterministically");
  assert.equal(kernel.decisions.get(pricingPkt.id)?.status, "pending");
  assert.equal(kernel.decisions.get(noisePkt.id)?.status, "rejected");
  assert.equal(kernel.decisions.get(cleanPkt.id)?.status, "approved");
  assert.equal(kernel.decisions.get(patrolPkt.id)?.status, "snoozed");
  assert.deepEqual(actions.sort(), ["drop", "promote", "snooze"]);

  db.close();
});

test("BotArbitratorService: stale workflow cards auto-close, fresh cards Bot-reviewed, and zoom-workflow labels render clearly", async (t) => {
  const { db, workflow } = createWorkflowFixture(t);
  const kernel = new OpcKernel(db);

  let nowMs = Date.parse("2026-11-24T15:00:00.000Z");

  const staleRun = workflow.submit({
    version: 1,
    requestId: "req_stale_1",
    source: "agent-cli",
    context: "old context",
    goal: "旧计划返修任务",
    constraints: [],
  });
  // Backdate the stale run events & createdAt to 48h ago
  const oldIso = new Date(nowMs - 48 * 3_600_000).toISOString();
  const staleSnap = JSON.parse(
    String((db.prepare("SELECT snapshot FROM workflow_runs WHERE id = ?").get(staleRun.id) as { snapshot: string }).snapshot),
  );
  staleSnap.createdAt = oldIso;
  staleSnap.events = staleSnap.events.map((e: Record<string, unknown>) => ({ ...e, at: oldIso }));
  db.prepare("UPDATE workflow_runs SET created_at = ?, snapshot = ? WHERE id = ?").run(
    oldIso,
    JSON.stringify(staleSnap),
    staleRun.id,
  );

  const freshRun = workflow.submit({
    version: 1,
    requestId: "req_fresh_1",
    source: "agent-cli",
    context: "fresh context",
    goal: "新增单元测试并验证回归",
    constraints: ["保持零破坏性变更"],
  });
  // Set fresh run timestamp to 1h ago
  const freshIso = new Date(nowMs - 1 * 3_600_000).toISOString();
  const freshSnap = JSON.parse(
    String((db.prepare("SELECT snapshot FROM workflow_runs WHERE id = ?").get(freshRun.id) as { snapshot: string }).snapshot),
  );
  freshSnap.createdAt = freshIso;
  freshSnap.events = freshSnap.events.map((e: Record<string, unknown>) => ({ ...e, at: freshIso }));
  db.prepare("UPDATE workflow_runs SET created_at = ?, snapshot = ? WHERE id = ?").run(
    freshIso,
    JSON.stringify(freshSnap),
    freshRun.id,
  );

  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    workflow,
    nowFn: () => nowMs,
    botReviewer: async () => ({
      verdict: "approve",
      reason: "两步计划含独立 review 节点，范围清晰可执行",
      nextStep: "放行进入实现阶段",
    }),
  });
  service.updatePolicy({ arbitrationMode: "delegated_safe", autoCloseStaleWorkflowHours: 24 });

  const statusBefore = service.getStatus();
  assert.equal(statusBefore.pendingWorkflows.length, 2);
  assert.equal(statusBefore.counts.staleWorkflows, 1);

  const report = await service.arbitratePending({ scope: "workflows" });
  assert.equal(report.totalProcessed, 2);
  assert.equal(report.closedStaleCount, 1);
  assert.equal(report.approvedCount, 1);

  // Verify zoom-workflow.ts labels!
  const staleMessages = workflowMessages(workflow.get(staleRun.id));
  const staleReply = staleMessages.find((m) => m.kind === "reply");
  assert.ok(staleReply);
  assert.match(staleReply.body, /Bot 已代拍板/);
  assert.match(staleReply.body, /已过期自动收敛/);

  const freshMessages = workflowMessages(workflow.get(freshRun.id));
  const freshReply = freshMessages.find((m) => m.kind === "reply");
  assert.ok(freshReply);
  assert.match(freshReply.body, /Bot 已代拍板/);
  assert.match(freshReply.body, /已批准/);

  // Status after should have 0 pending workflows
  assert.equal(service.getStatus().pendingWorkflows.length, 0);
});

test("BotArbitratorService: a replacement workflow card starts a new retry budget", async (t) => {
  const { db, workflow } = createWorkflowFixture(t);
  const kernel = new OpcKernel(db);
  const run = workflow.submit({
    version: 1,
    requestId: "req_workflow_retry",
    source: "agent-cli",
    context: "补齐当前工作流的单元测试",
    goal: "验证工作流仲裁重试",
    constraints: [],
  });
  const requests: BotReviewRequest[] = [];
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    workflow,
    maxScheduledRetries: 2,
    botReviewer: async (request) => {
      requests.push(request);
      return { verdict: "escalate", reason: "Bot 评审超时", nextStep: "稍后重试" };
    },
  });
  service.updatePolicy({ arbitrationMode: "advisory" });
  const scheduled = () => service.arbitrateWorkflow(run.id, { trigger: "scheduled" });
  assert.equal((await scheduled()).deterministicGate, "bot_escalated");
  assert.equal((await scheduled()).deterministicGate, "bot_escalated");
  assert.equal((await scheduled()).skipped, true);

  const revised = workflow.revise(run.id, {
    baseRevision: 1,
    reason: "补充验收说明",
    plan: run.revisions[0].plan,
  });
  const newCard = revised.cards.find((card) => card.status === "open");
  assert.ok(newCard);
  assert.equal((await scheduled()).deterministicGate, "bot_escalated");
  assert.deepEqual(requests.map((request) => [request.revisionKey, request.attemptIndex]), [
    [`r1:${run.cards[0].id}`, 0],
    [`r1:${run.cards[0].id}`, 1],
    [`r2:${newCard.id}`, 0],
  ]);
});

test("BotArbitratorService: StageHomeClient polling integration and graceful fallback when offline", async (t) => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  kernel.decisions.registerHandler("test.approve", () => ({ ok: true }));

  let pollCount = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/bot-work/tasks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          task: {
            id: "ah_task_1",
            targetBotId: "super-bot",
            input: "prompt",
            status: "running",
            attempt: 1,
            updatedAt: new Date().toISOString(),
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/bot-work/tasks/ah_task_1") {
      pollCount++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          task: {
            id: "ah_task_1",
            targetBotId: "super-bot",
            input: "prompt",
            status: pollCount >= 2 ? "completed" : "running",
            attempt: 1,
            updatedAt: new Date().toISOString(),
            delivery:
              pollCount >= 2
                ? {
                    taskId: "ah_task_1",
                    attempt: 1,
                    sessionId: "sess_1",
                    executionStatus: "completed",
                    report: '```json\n{"verdict":"approve","optionId":"ok","reason":"风险极低准予执行","nextStep":"执行完成"}\n```',
                    artifacts: [],
                    receipts: [],
                  }
                : undefined,
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  t.after(() => {
    server.close();
    db.close();
  });

  const pkt1 = await kernel.decisions.propose({
    dedupeKey: "ah:test:1",
    domain: "ops",
    kind: "cli_auth_expired",
    riskLevel: "medium",
    title: "测试 Agent Home 轮询评审",
    backgroundSummary: "测试上下文",
    options: [{ id: "ok", label: "确认", outcome: "approved", handlerKey: "test.approve" }],
  });

  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    stageHomeClient: new StageHomeClient({ PPENG_BASE_URL: `http://127.0.0.1:${port}` }),
    pollIntervalMs: 50,
    botTimeoutMs: 5_000,
  });
  service.updatePolicy({ arbitrationMode: "delegated_safe" });

  const res1 = await service.arbitrateDecision(pkt1.id);
  assert.equal(res1.executed, true);
  assert.equal(res1.verdict, "approve");
  assert.equal(res1.botTaskId, "ah_task_1");
  assert.ok(pollCount >= 2);

  // Now close Agent Home server -> graceful escalation without throwing
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const pkt2 = await kernel.decisions.propose({
    dedupeKey: "ah:test:2",
    domain: "ops",
    kind: "cli_auth_expired",
    riskLevel: "medium",
    title: "测试 Agent Home 离线降级",
    backgroundSummary: "测试离线降级",
    options: [{ id: "ok", label: "确认", outcome: "approved", handlerKey: "test.approve" }],
  });

  const res2 = await service.arbitrateDecision(pkt2.id);
  assert.equal(res2.executed, false);
  assert.equal(res2.escalated, true);
  assert.equal(res2.verdict, "escalate");
  assert.equal(kernel.decisions.get(pkt2.id)?.status, "pending");
});

test("registerBotArbitratorRoutes: HTTP endpoints, auth, policy patch, and single/batch arbitration", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  kernel.decisions.registerHandler("test.ok", () => ({ done: true }));

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    return c.json({ error: "internal", message: err.message }, 500);
  });

  const submitToken = "test-submit-token-for-bot-arbitrator-123456";
  let authed = false;
  registerBotArbitratorRoutes(app, db, {
    decisions: kernel.decisions,
    events: kernel.events,
    registry: kernel.registry,
    submitToken,
    requireUser: () => {
      if (!authed) throw new ApiError(401, "unauthorized", "需要登录");
      return { id: "u1", name: "founder" };
    },
    botReviewer: async () => ({
      verdict: "approve",
      optionId: "ok",
      reason: "HTTP 路由测试通过",
      nextStep: "完成",
    }),
  });

  // Unauthenticated blocked
  const unauthRes = await app.request("/api/opc/arbitrator/status");
  assert.equal(unauthRes.status, 401);

  // Authenticated with Bearer submitToken works
  const headers = {
    authorization: `Bearer ${submitToken}`,
    "content-type": "application/json",
  };
  const pkt = await kernel.decisions.propose({
    dedupeKey: "http:test:1",
    domain: "product",
    kind: "feature_admission",
    riskLevel: "medium",
    projectOrAssetRef: "pagelens-interpret",
    title: "新增端到端冒烟验证脚本",
    backgroundSummary: "归属 pagelens-interpret 仓库",
    options: [{ id: "ok", label: "准入", outcome: "approved", handlerKey: "test.ok" }],
  });

  const statusRes = await app.request("/api/opc/arbitrator/status", { headers });
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as BotArbitratorStatusResponse;
  assert.equal(statusBody.policy.arbitrationMode, "off");
  assert.equal(statusBody.pendingDecisions.length, 1);

  // PATCH policy
  const patchRes = await app.request("/api/opc/arbitrator/policy", {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      arbitrationMode: "delegated_safe",
      autoApproveVerifiedReleases: true,
      releaseMergeMode: "merge_only",
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = (await patchRes.json()) as { policy: { arbitrationMode: string; autoApproveVerifiedReleases: boolean } };
  assert.equal(patchBody.policy.arbitrationMode, "delegated_safe");
  assert.equal(patchBody.policy.autoApproveVerifiedReleases, true);
  assert.equal(kernel.decisions.getPolicy().botArbitrationMode, "delegated_safe");

  // POST single decision arbitration
  const decRes = await app.request(`/api/opc/arbitrator/decisions/${pkt.id}`, {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(decRes.status, 200);
  const decBody = (await decRes.json()) as { result: { executed: boolean; verdict: string } };
  assert.equal(decBody.result.executed, true);
  assert.equal(decBody.result.verdict, "approve");

  // POST batch run (now 0 pending)
  authed = true;
  const runRes = await app.request("/api/opc/arbitrator/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "all" }),
  });
  assert.equal(runRes.status, 200);
  const runBody = (await runRes.json()) as { totalProcessed: number };
  assert.equal(runBody.totalProcessed, 0);

  // POST missing workflow returns 404
  const wf404 = await app.request("/api/opc/arbitrator/workflows/does-not-exist", {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(wf404.status, 404);

  // PATCH policy also accepts `mode` alias cleanly
  const aliasRes = await app.request("/api/opc/arbitrator/policy", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ mode: "advisory" }),
  });
  assert.equal(aliasRes.status, 200);
  const aliasBody = (await aliasRes.json()) as { policy: { arbitrationMode: string } };
  assert.equal(aliasBody.policy.arbitrationMode, "advisory");

  db.close();
});

test("BotArbitratorService: real git ancestry check supersedes already-merged branches and reviews unmerged ones", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opc-arb-git-"));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.txt"), "base\n");
  execFileSync("git", ["-C", repo, "add", "a.txt"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"]);

  // Branch 1: already merged into main (ahead=0)
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "agent/agy/merged"]);
  writeFileSync(join(repo, "merged.txt"), "ok\n");
  execFileSync("git", ["-C", repo, "add", "merged.txt"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "merged work"]);
  execFileSync("git", ["-C", repo, "checkout", "-q", "main"]);
  execFileSync("git", ["-C", repo, "merge", "--ff-only", "-q", "agent/agy/merged"]);

  // Branch 2: 1 commit ahead of main (unmerged)
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "agent/agy/unmerged"]);
  writeFileSync(join(repo, "unmerged.txt"), "new\n");
  execFileSync("git", ["-C", repo, "add", "unmerged.txt"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "unmerged work"]);
  execFileSync("git", ["-C", repo, "checkout", "-q", "main"]);

  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const kernel = new OpcKernel(db);
  setupReleaseTables(db);
  const mergedHandled: string[] = [];
  kernel.decisions.registerHandler("factory.release_merge_only", ({ option }) => {
    mergedHandled.push(String(option.payload?.releaseId));
    return { status: "succeeded", mode: "merge_only" };
  });

  // Insert both releases pointing to the real temp git repo
  seedRelease(db, { releaseId: "rel_git_merged", runId: "run_gm", project: "opc-gtm-kit", sourceBranch: "agent/agy/merged" });
  seedRelease(db, { releaseId: "rel_git_unmerged", runId: "run_gu", project: "pagelens-interpret", sourceBranch: "agent/agy/unmerged" });
  db.prepare("UPDATE opc_releases SET repo_path = ?").run(repo);

  const pktMerged = await proposeReleasePacket(kernel, "rel_git_merged", "opc-gtm-kit");
  const pktUnmerged = await proposeReleasePacket(kernel, "rel_git_unmerged", "pagelens-interpret");

  const botReviewed: BotReviewRequest[] = [];
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async (req) => {
      botReviewed.push(req);
      return { verdict: "approve", reason: "未合并分支单测全绿，准予 merge_only", nextStep: "合入 main" };
    },
  });
  service.updatePolicy({
    arbitrationMode: "delegated_safe",
    autoApproveVerifiedReleases: true,
    releaseMergeMode: "merge_only",
  });

  const report = await service.arbitratePending();
  assert.equal(report.closedStaleCount, 1);
  assert.equal(report.approvedCount, 1);
  assert.equal(kernel.decisions.get(pktMerged.id)?.status, "superseded");
  assert.equal(kernel.decisions.get(pktUnmerged.id)?.status, "approved");
  assert.deepEqual(
    botReviewed.map((r) => r.targetId),
    [pktUnmerged.id],
    "already-merged branch should not invoke Bot",
  );
  assert.deepEqual(mergedHandled, ["rel_git_unmerged"]);

  // Verify the release review prompt includes changedFiles, live git diff --stat, delegated auth context, and stays <= 3400 chars
  const prompt = botReviewed[0].prompt;
  assert.ok(prompt.length <= 3400, `prompt length ${prompt.length} must stay <= 3400`);
  assert.match(prompt, /创始人代理拍板授权/);
  assert.match(prompt, /autoApproveVerifiedReleases=true/);
  assert.match(prompt, /变更文件 \(2\)/);
  assert.match(prompt, /src\/index\.test\.ts/);
  assert.match(prompt, /Git Diff 统计/);
  assert.match(prompt, /unmerged\.txt/);
  assert.match(prompt, /可选动作:/);
});

test("BotArbitratorService: release prompt caps cleanly <= 3400 chars even with 40 changed files and huge evidence stdout", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  setupReleaseTables(db);

  const manyFiles = Array.from({ length: 40 }, (_, i) => `tests/regression/suite_${String(i).padStart(2, "0")}_very_long_filename.test.ts`);
  seedRelease(db, { releaseId: "rel_big", runId: "run_big", project: "pagelens-interpret" });
  db.prepare("UPDATE opc_agent_runs SET changed_files = ? WHERE id = ?").run(JSON.stringify(manyFiles), "run_big");

  const hugeStdout = "PASS test line ".repeat(600);
  const pktBig = await kernel.decisions.propose({
    dedupeKey: "factory:production_release:rel_big",
    domain: "factory",
    kind: "production_release",
    riskLevel: "high",
    projectOrAssetRef: "pagelens-interpret",
    title: "生产发布审批：pagelens-interpret · Large regression suite",
    backgroundSummary: "大量单测回归补充 ".repeat(80),
    diffOrEvidence: `### 外部确定性校验 (PASSED)\n${hugeStdout}\n\n### Git Diff 统计\n 40 files changed, 800 insertions(+)`,
    recommendedOptionId: "approve_deploy",
    tags: ["production_release", "factory", "pagelens-interpret"],
    options: [
      { id: "approve_deploy", label: "批准合并并上线部署", outcome: "approved", handlerKey: "factory.release_execute", payload: { releaseId: "rel_big" } },
      { id: "approve_merge_only", label: "仅合并代码（暂不部署）", outcome: "approved", handlerKey: "factory.release_merge_only", payload: { releaseId: "rel_big" } },
      { id: "reject_release", label: "驳回本次发布", outcome: "rejected", handlerKey: "factory.release_reject", payload: { releaseId: "rel_big" } },
    ],
  });

  let capturedPrompt = "";
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async (req) => {
      capturedPrompt = req.prompt;
      return { verdict: "approve", optionId: "approve_merge_only", reason: "仅测试文件，安全", nextStep: "合并" };
    },
  });
  service.updatePolicy({ arbitrationMode: "advisory", autoApproveVerifiedReleases: true });

  await service.arbitrateDecision(pktBig.id);
  assert.ok(capturedPrompt.length > 0 && capturedPrompt.length <= 3400, `prompt length ${capturedPrompt.length} must be <= 3400`);
  assert.match(capturedPrompt, /变更文件 \(40\)/);
  assert.match(capturedPrompt, /suite_00_very_long_filename\.test\.ts/);
  assert.match(capturedPrompt, /40 files changed, 800 insertions/);
  assert.match(capturedPrompt, /可选动作:/);
  assert.match(capturedPrompt, /approve_merge_only/);

  db.close();
});

const SCHEDULED_HOLD_REASON = "同一裁决已升级且没有新证据，定时巡检不再重复派发";
const SUBSTANTIVE_PATROL_REASON = "6 项失败，缺少逐项运行日志";

function proposePatrolPacket(
  kernel: OpcKernel,
  dedupeKey: string,
  backgroundSummary = "六项任务标记失败，审查仍缺逐项运行日志",
  diffOrEvidence?: string,
) {
  return kernel.decisions.propose({
    dedupeKey,
    domain: "product",
    kind: "patrol_alert",
    riskLevel: "medium",
    title: "任务巡检告警：0 项滞留 · 6 项失败",
    backgroundSummary,
    diffOrEvidence,
    options: [
      { id: "requeue", label: "整包重排队", outcome: "approved", handlerKey: "product.patrol_requeue" },
      { id: "snooze", label: "统一延后 7 天", outcome: "snoozed", handlerKey: "product.patrol_snooze" },
      { id: "archive", label: "整包归档", outcome: "rejected", handlerKey: "product.patrol_archive" },
    ],
  });
}

function decisionReviewKey(id: string, revision: string, attempt: number): string {
  const hash = createHash("sha256").update(`decision|${id}|${revision}|${attempt}`).digest("hex");
  return `opc-arb-decision-${id.slice(0, 20)}-${hash.slice(0, 12)}`;
}

test("BotArbitratorService: the same patrol revision and attempt use a stable key and retain long evidence", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kernel = new OpcKernel(db);
  const stageHomeClient = new StageHomeClient({ PPENG_BASE_URL: "http://127.0.0.1" });
  const send = t.mock.method(stageHomeClient, "send", async (botId: string, input: string) => ({
    id: "ah_patrol_review",
    targetBotId: botId,
    input,
    status: "completed",
    attempt: 1,
    updatedAt: new Date().toISOString(),
    result: '{"verdict":"approve","optionId":"requeue","reason":"已逐项核对","nextStep":"重排队"}',
  }));
  const service = new BotArbitratorService(db, { decisions: kernel.decisions, events: kernel.events, stageHomeClient });
  service.updatePolicy({ arbitrationMode: "advisory" });

  const backgroundSummary = `${"巡检".repeat(750)}第六项失败证据${"详情".repeat(600)}`;
  const evidence = "逐项证据".repeat(300);
  const packet = await proposePatrolPacket(kernel, "arb:patrol:stable-key", backgroundSummary, evidence);
  const first = await service.arbitrateDecision(packet.id, { dryRun: true });
  const second = await service.arbitrateDecision(packet.id, { dryRun: true });
  assert.equal(first.verdict, "approve");
  assert.equal(second.verdict, "approve");
  const key = decisionReviewKey(packet.id, packet.updatedAt, 0);
  assert.deepEqual(send.mock.calls.map(({ arguments: args }) => args[2]), [key, key]);
  const prompt = send.mock.calls[0].arguments[1];
  assert.ok(prompt.startsWith("[仲裁]"));
  assert.ok(prompt.includes(backgroundSummary.slice(0, 1550)));
  assert.ok(prompt.length <= 3400, `prompt length ${prompt.length} must stay <= 3400`);

  const revised = await proposePatrolPacket(kernel, "arb:patrol:stable-key", `新证据：${backgroundSummary}`, evidence);
  assert.equal(revised.id, packet.id);
  assert.ok(revised.updatedAt > packet.updatedAt);
  await service.arbitrateDecision(revised.id, { dryRun: true });
  assert.equal(send.mock.calls[2].arguments[2], decisionReviewKey(revised.id, revised.updatedAt, 0));
});

test("BotArbitratorService: scheduled patrol escalate is held until evidence changes, manual review still runs", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  let botCallCount = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async (req) => {
      botCallCount++;
      assert.ok(req.prompt.startsWith("[仲裁]"));
      assert.ok(req.prompt.length <= 3400);
      assert.match(req.prompt, /可选动作:/);
      return {
        verdict: "escalate",
        reason: SUBSTANTIVE_PATROL_REASON,
        nextStep: "先核对两项 P0 的失败日志",
        botTaskId: "btask_patrol_review",
      };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const packet = await proposePatrolPacket(kernel, "arb:patrol:hold");

  const first = await service.arbitrateDecision(packet.id);
  assert.equal(first.deterministicGate, "bot_escalated");
  assert.equal(first.escalated, true);
  assert.equal(first.executed, false);
  assert.equal(first.botTaskId, "btask_patrol_review");
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");
  assert.equal(botCallCount, 1);

  const held = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(held.skipped, true);
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(held.escalated, false);
  assert.equal(held.executed, false);
  assert.equal(held.logId, null);
  assert.equal(held.actor, "policy-guard");
  assert.equal(held.reason, SCHEDULED_HOLD_REASON);
  assert.equal(held.nextStep, first.nextStep);
  assert.equal(botCallCount, 1);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");

  const manual = await service.arbitrateDecision(packet.id, { trigger: "manual" });
  assert.equal(manual.deterministicGate, "bot_escalated");
  assert.equal(botCallCount, 2);

  const heldAgain = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(heldAgain.deterministicGate, "scheduled_hold");
  assert.equal(botCallCount, 2);

  db.prepare("UPDATE opc_decision_packets SET updated_at = ? WHERE id = ?").run(
    "2099-01-01T00:00:00.000Z",
    packet.id,
  );
  const refreshed = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(refreshed.deterministicGate, "bot_escalated");
  assert.equal(botCallCount, 3);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");

  db.close();
});

test("BotArbitratorService: retryable patrol escalations are reviewed again on the next scheduled tick", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  const reasons = [
    { reason: "Bot 返回结构不合法，保守转人工拍板", botTaskId: undefined },
    { reason: "Bot 未完成评审，评审超时", botTaskId: "btask_timeout" },
    { reason: "Bot 未返回合规 JSON", botTaskId: "btask_bad_json" },
    { reason: SUBSTANTIVE_PATROL_REASON, botTaskId: "btask_substantive" },
  ];
  let botCallCount = 0;
  let nowMs = Date.now();
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    nowFn: () => nowMs,
    maxScheduledRetries: reasons.length,
    botReviewer: async () => {
      const step = reasons[botCallCount];
      botCallCount++;
      return {
        verdict: "escalate",
        reason: step.reason,
        nextStep: "下轮再看",
        botTaskId: step.botTaskId,
      };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const packet = await proposePatrolPacket(kernel, "arb:patrol:retry");
  nowMs = Date.parse(packet.updatedAt);

  const results = [];
  for (let i = 0; i < reasons.length; i++) {
    if (i >= 2) nowMs += 20 * 60_000;
    results.push(await service.arbitrateDecision(packet.id, { trigger: "scheduled" }));
  }
  assert.equal(botCallCount, 4);
  assert.deepEqual(
    results.map((r) => r.deterministicGate),
    ["bot_escalated", "bot_escalated", "bot_escalated", "bot_escalated"],
  );
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");

  const held = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(held.skipped, true);
  assert.equal(botCallCount, 4);

  db.close();
});

test("BotArbitratorService: the final poll accepts completion and still cancels if the read fails", { timeout: 5_000 }, async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kernel = new OpcKernel(db);
  const packet = await proposePatrolPacket(kernel, "arb:patrol:final-poll");
  kernel.decisions.registerHandler("product.patrol_requeue", () => ({ ok: true }));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(packet.updatedAt) });

  const stageHomeClient = new StageHomeClient({ PPENG_BASE_URL: "http://127.0.0.1" });
  const runningTask = {
    id: "ah_task_final_poll",
    targetBotId: "super-bot",
    input: "巡检评审",
    status: "running",
    attempt: 1,
    updatedAt: packet.updatedAt,
  };
  const completedTask = {
    ...runningTask,
    status: "completed",
    result: '{"verdict":"approve","optionId":"requeue","reason":"已逐项核对","nextStep":"重排队"}',
  };
  let currentTask = runningTask;
  const send = t.mock.method(stageHomeClient, "send", async () => runningTask);
  const read = t.mock.method(stageHomeClient, "read", async () => currentTask);
  const cancel = t.mock.method(stageHomeClient, "cancel", async () => ({ ...runningTask, status: "cancelled" }));
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    stageHomeClient,
    pollIntervalMs: 100,
    botTimeoutMs: 100,
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });

  const review = service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(75);
  currentTask = completedTask;
  assert.equal(read.mock.callCount(), 0);
  t.mock.timers.tick(25);

  const result = await review;
  assert.deepEqual(read.mock.calls.map(({ arguments: args }) => args), [[runningTask.id]]);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(result.botTaskId, runningTask.id);
  assert.equal(result.verdict, "approve");
  assert.equal(result.reason, "已逐项核对");
  assert.equal(result.executed, true);
  assert.equal(kernel.decisions.get(packet.id)?.status, "approved");

  const unreadable = await proposePatrolPacket(kernel, "arb:patrol:final-poll-read-error");
  const unreadableTaskId = "ah_task_final_poll_read_error";
  send.mock.mockImplementationOnce(async () => ({ ...runningTask, id: unreadableTaskId }));
  read.mock.mockImplementationOnce(async () => { throw new Error("Agent Home read failed"); });

  const timedOutReview = service.arbitrateDecision(unreadable.id, { trigger: "scheduled" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(100);
  const timedOut = await timedOutReview;
  assert.deepEqual(read.mock.calls.map(({ arguments: args }) => args), [[runningTask.id], [unreadableTaskId]]);
  assert.deepEqual(cancel.mock.calls.map(({ arguments: args }) => args), [[unreadableTaskId]]);
  assert.equal(timedOut.botTaskId, unreadableTaskId);
  assert.equal(timedOut.escalated, true);
  assert.match(timedOut.reason, /评审超时/);
  assert.equal(kernel.decisions.get(unreadable.id)?.status, "pending");
});

test("BotArbitratorService: timed-out tasks are cancelled and scheduled retries back off and stop", { timeout: 5_000 }, async (t) => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  const packet = await proposePatrolPacket(kernel, "arb:patrol:timeout");
  let nowMs = Date.parse(packet.updatedAt);
  const taskId = "ah_task/timeout";
  const cancelPath = `/api/bot-work/tasks/${encodeURIComponent(taskId)}/cancel`;
  const requests: string[] = [];
  const sentKeys: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const sending = req.method === "POST" && req.url === "/api/bot-work/tasks";
    const cancelling = req.method === "POST" && req.url === cancelPath;
    if (!sending && !cancelling) {
      res.writeHead(404).end();
      return;
    }
    if (sending) {
      let body = "";
      for await (const chunk of req) body += chunk;
      sentKeys.push(JSON.parse(body).idempotencyKey);
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      task: {
        id: taskId,
        targetBotId: "super-bot",
        input: "巡检评审",
        status: cancelling ? "cancelled" : "in_progress",
        attempt: 1,
        updatedAt: packet.updatedAt,
      },
    }));
  });
  t.after(() => {
    server.close();
    db.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    stageHomeClient: new StageHomeClient({ PPENG_BASE_URL: `http://127.0.0.1:${port}` }),
    nowFn: () => nowMs,
    botTimeoutMs: 0,
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const reviewScheduled = () => service.arbitrateDecision(packet.id, { trigger: "scheduled" });

  const first = await reviewScheduled();
  assert.equal(first.deterministicGate, "bot_escalated");
  assert.equal(first.botTaskId, taskId);
  assert.match(first.reason, /评审超时/);
  assert.deepEqual(requests, ["POST /api/bot-work/tasks", `POST ${cancelPath}`]);

  assert.equal((await reviewScheduled()).deterministicGate, "bot_escalated");
  assert.equal(sentKeys.length, 2);
  nowMs += 20 * 60_000 - 1;
  assert.equal((await reviewScheduled()).skipped, true);
  assert.equal(sentKeys.length, 2);

  nowMs += 1;
  assert.equal((await reviewScheduled()).deterministicGate, "bot_escalated");
  assert.deepEqual(sentKeys, [0, 1, 2].map((attempt) => decisionReviewKey(packet.id, packet.updatedAt, attempt)));

  nowMs += 24 * 60 * 60_000;
  assert.equal((await reviewScheduled()).skipped, true);
  assert.equal(sentKeys.length, 3);

  const manual = await service.arbitrateDecision(packet.id, { trigger: "manual" });
  assert.equal(manual.deterministicGate, "bot_escalated");
  assert.equal(sentKeys[3], decisionReviewKey(packet.id, packet.updatedAt, 3));

  nowMs += 1;
  const updatedAt = new Date(nowMs).toISOString();
  db.prepare("UPDATE opc_decision_packets SET updated_at = ? WHERE id = ?").run(updatedAt, packet.id);
  assert.equal((await reviewScheduled()).deterministicGate, "bot_escalated");
  assert.equal(sentKeys[4], decisionReviewKey(packet.id, updatedAt, 0));
  assert.equal(requests.filter((request) => request === `POST ${cancelPath}`).length, 5);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");
});

test("BotArbitratorService: scheduled release hard-fails hold until release policy changes", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kernel = new OpcKernel(db);
  setupReleaseTables(db);
  kernel.decisions.registerHandler("factory.release_merge_only", () => ({ status: "succeeded" }));
  const project = "opc-scheduled-release";
  seedRelease(db, { releaseId: "rel_scheduled_policy", runId: "run_scheduled_policy", project });
  const packet = await proposeReleasePacket(kernel, "rel_scheduled_policy", project);
  let botCalls = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async () => {
      botCalls++;
      return { verdict: "approve", reason: "外部校验已通过", nextStep: "合入 main" };
    },
  });
  service.updatePolicy({
    arbitrationMode: "full_delegated",
    autoApproveVerifiedReleases: false,
    allowedReleaseProjects: ["opc-first", "opc-second"],
    blockedReleaseProjects: ["opc-blocked-first", "opc-blocked-second"],
  });
  const scheduled = () => service.arbitratePending({ trigger: "scheduled", scope: "decisions" });
  const writeCounts = () => [service.listLogs().length, kernel.events.list({ topic: "arbitrator.item_escalated" }).length];

  assert.equal((await scheduled()).items[0].deterministicGate, "auto_release_disabled");
  assert.deepEqual(writeCounts(), [1, 1]);
  const held = (await scheduled()).items[0];
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(held.logId, null);
  assert.deepEqual(writeCounts(), [1, 1]);

  service.updatePolicy({
    allowedReleaseProjects: ["opc-second", "opc-first"],
    blockedReleaseProjects: ["opc-blocked-second", "opc-blocked-first"],
    autoCloseStaleWorkflowHours: 48,
  });
  assert.equal((await scheduled()).items[0].deterministicGate, "scheduled_hold");
  assert.deepEqual(writeCounts(), [1, 1]);

  service.updatePolicy({ autoApproveVerifiedReleases: true });
  assert.equal((await scheduled()).items[0].deterministicGate, "project_not_allowlisted");
  assert.equal((await scheduled()).items[0].deterministicGate, "scheduled_hold");
  assert.deepEqual(writeCounts(), [2, 2]);
  assert.equal(kernel.decisions.get(packet.id)?.updatedAt, packet.updatedAt);
  assert.equal(botCalls, 0);

  service.updatePolicy({ allowedReleaseProjects: ["opc-second", "opc-first", project] });
  assert.equal((await scheduled()).items[0].executed, true);
  assert.equal(kernel.decisions.get(packet.id)?.status, "approved");
  assert.deepEqual((await scheduled()).items, []);
  assert.deepEqual(writeCounts(), [3, 2]);
  assert.equal(botCalls, 1);
});

test("BotArbitratorService: scheduled unmatched options and substantive release reviews hold while retryable reviews run", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kernel = new OpcKernel(db);
  setupReleaseTables(db);
  const project = "opc-release-review-hold";
  seedRelease(db, { releaseId: "rel_review_hold", runId: "run_review_hold", project });
  const release = await proposeReleasePacket(kernel, "rel_review_hold", project);
  const auth = await kernel.decisions.propose({
    dedupeKey: "arb:auth:no-reject-option",
    domain: "ops",
    kind: "cli_auth_expired",
    riskLevel: "medium",
    title: "CLI 登录续期",
    backgroundSummary: "确认是否完成登录续期",
    options: [{ id: "ok", label: "确认", outcome: "approved", handlerKey: "test.approve" }],
  });
  let releaseReason = "变更涉及关键状态，需创始人复核";
  const reviews: BotReviewRequest[] = [];
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async (request) => {
      reviews.push(request);
      return request.targetId === release.id
        ? { verdict: "escalate", reason: releaseReason, nextStep: "复核变更证据" }
        : { verdict: "reject", reason: "缺少续期后的状态验证", nextStep: "补充验证" };
    },
  });
  service.updatePolicy({
    arbitrationMode: "full_delegated",
    autoApproveVerifiedReleases: true,
    allowedReleaseProjects: [project],
  });
  const scheduled = (id: string) => service.arbitrateDecision(id, { trigger: "scheduled" });

  for (const [id, gate] of [[release.id, "bot_did_not_approve"], [auth.id, "no_matching_option"]]) {
    assert.equal((await scheduled(id)).deterministicGate, gate);
    const held = await scheduled(id);
    assert.equal(held.deterministicGate, "scheduled_hold");
    assert.equal(held.logId, null);
    assert.equal(kernel.decisions.get(id)?.status, "pending");
  }
  assert.equal(service.listLogs().length, 2);
  assert.equal(kernel.events.list({ topic: "arbitrator.item_escalated" }).length, 2);
  assert.equal(reviews.length, 2);

  releaseReason = "Bot 评审超时";
  const manual = await service.arbitrateDecision(release.id, { trigger: "manual" });
  assert.equal(manual.deterministicGate, "bot_did_not_approve");
  assert.equal(manual.reason, releaseReason);
  assert.equal((await scheduled(release.id)).deterministicGate, "bot_did_not_approve");
  assert.deepEqual(reviews.slice(2).map(({ targetId, attemptIndex }) => [targetId, attemptIndex]), [
    [release.id, 0],
    [release.id, 1],
  ]);
});

test("BotArbitratorService: decision execution errors consume the scheduled retry budget", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kernel = new OpcKernel(db);
  const packet = await proposePatrolPacket(kernel, "arb:patrol:execution-error");
  let executions = 0;
  kernel.decisions.registerHandler("product.patrol_requeue", () => {
    executions++;
    throw new Error("排队服务暂时失败");
  });
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    maxScheduledRetries: 3,
    scheduledRetryBackoffMs: 0,
    botReviewer: async () => ({ verdict: "approve", optionId: "requeue", reason: "已核对失败日志", nextStep: "重排队" }),
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });

  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
    assert.equal(result.deterministicGate, "execution_error");
  }
  assert.equal((await service.arbitrateDecision(packet.id, { trigger: "scheduled" })).skipped, true);
  assert.equal(executions, 3);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");
});

test("BotArbitratorService: a late result from an older decision revision does not count against new evidence", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kernel = new OpcKernel(db);
  const dedupeKey = "arb:patrol:revised-in-flight";
  const original = await proposePatrolPacket(kernel, dedupeKey);
  let revised = original;
  let nowMs = Date.parse(original.updatedAt);
  const requests: BotReviewRequest[] = [];
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    nowFn: () => nowMs,
    maxScheduledRetries: 1,
    botReviewer: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        revised = await proposePatrolPacket(kernel, dedupeKey, "追加了逐项失败日志");
        nowMs = Date.parse(revised.updatedAt) + 1;
      }
      return { verdict: "escalate", reason: "Bot 评审超时", nextStep: "稍后重试" };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const scheduled = () => service.arbitrateDecision(original.id, { trigger: "scheduled" });

  assert.equal((await scheduled()).deterministicGate, "bot_escalated");
  assert.equal(revised.id, original.id);
  assert.ok(revised.updatedAt > original.updatedAt);
  assert.equal((await scheduled()).deterministicGate, "bot_escalated");
  assert.deepEqual(requests.map((request) => [request.revisionKey, request.attemptIndex]), [
    [original.updatedAt, 0],
    [revised.updatedAt, 0],
  ]);
  assert.equal((await scheduled()).skipped, true);
});

test("BotArbitratorService: substantive patrol escalate hands off to R&D once and then holds", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  setupReleaseTables(db);
  const sends: Array<{ botId: string; input: string; key: string; requester?: string }> = [];
  const stageHomeClient = {
    send: async (botId: string, input: string, key: string, requester?: string) => {
      sends.push({ botId, input, key, requester });
      return {
        id: "btask_rd_1",
        targetBotId: botId,
        input,
        status: "queued",
        attempt: 0,
        updatedAt: "2026-11-25T12:00:00.000Z",
      };
    },
  } as unknown as StageHomeClient;

  let botCallCount = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    stageHomeClient,
    botReviewer: async (req) => {
      botCallCount++;
      assert.ok(req.prompt.startsWith("[仲裁]"));
      return {
        verdict: "escalate",
        reason: SUBSTANTIVE_PATROL_REASON,
        nextStep: "先核对两项 P0 的失败日志",
        botTaskId: "btask_patrol_review",
      };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const packet = await proposePatrolPacket(kernel, "arb:patrol:handoff");

  const dry = await service.arbitrateDecision(packet.id, { dryRun: true });
  assert.equal(dry.deterministicGate, "bot_escalated");
  assert.equal(dry.logId, null);
  assert.equal(sends.length, 0);

  const handed = await service.arbitrateDecision(packet.id);
  assert.equal(handed.deterministicGate, "patrol_handed_to_rd");
  assert.equal(handed.executed, false);
  assert.equal(handed.escalated, true);
  assert.equal(handed.actor, "bot:super-bot");
  assert.equal(handed.botId, "bot_rd_vp");
  assert.equal(handed.botTaskId, "btask_rd_1");
  assert.equal(handed.nextStep, "已交给研发，逐项取失败日志前不要整包重排队");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].botId, "bot_rd_vp");
  assert.equal(sends[0].requester, "super-bot");
  assert.equal(sends[0].key, `opc-patrol-handoff-${packet.id}`);
  assert.ok(sends[0].input.startsWith("[仲裁]"));
  assert.match(sends[0].input, /逐项/);
  assert.match(sends[0].input, /不要整包/);
  assert.ok(sends[0].input.length <= 3400);
  assert.equal(sends[0].input.includes("tsk_ce5e36301a09"), false);
  assert.equal(sends[0].input.includes("tsk_331b53fa3325"), false);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");
  assert.equal(botCallCount, 2);

  const logs = service.listLogs();
  assert.equal(logs[0]?.deterministicGate, "patrol_handed_to_rd");
  assert.equal(logs[1]?.deterministicGate, "bot_escalated");

  const held = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(held.skipped, true);
  assert.equal(sends.length, 1);
  assert.equal(botCallCount, 2);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");

  db.close();
});

test("BotArbitratorService: a failed R&D handoff retries on the next scheduled tick and then holds", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  setupReleaseTables(db);
  let failSend = true;
  const sends: Array<{ botId: string; input: string; key: string; requester?: string }> = [];
  const stageHomeClient = {
    send: async (botId: string, input: string, key: string, requester?: string) => {
      sends.push({ botId, input, key, requester });
      if (failSend) throw new Error("stage home down");
      return {
        id: "btask_rd_retry",
        targetBotId: botId,
        input,
        status: "queued",
        attempt: 0,
        updatedAt: "2026-11-25T12:00:00.000Z",
      };
    },
  } as unknown as StageHomeClient;
  let botCallCount = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    stageHomeClient,
    botReviewer: async () => {
      botCallCount++;
      return {
        verdict: "escalate",
        reason: SUBSTANTIVE_PATROL_REASON,
        nextStep: "先核对两项 P0 的失败日志",
        botTaskId: "btask_patrol_review",
      };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const packet = await proposePatrolPacket(kernel, "arb:patrol:handoff-retry");

  const first = await service.arbitrateDecision(packet.id);
  assert.equal(first.deterministicGate, "bot_escalated");
  assert.equal(sends.length, 1);
  assert.equal(botCallCount, 1);
  assert.equal(service.listLogs().some((log) => log.deterministicGate === "patrol_handed_to_rd"), false);

  const dryHold = await service.arbitrateDecision(packet.id, { trigger: "scheduled", dryRun: true });
  assert.equal(dryHold.deterministicGate, "scheduled_hold");
  assert.equal(sends.length, 1);

  const retriedHold = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(retriedHold.deterministicGate, "scheduled_hold");
  assert.equal(sends.length, 2);
  assert.equal(botCallCount, 1);
  assert.equal(service.listLogs().some((log) => log.deterministicGate === "patrol_handed_to_rd"), false);

  failSend = false;
  const handed = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(handed.deterministicGate, "patrol_handed_to_rd");
  assert.equal(sends.length, 3);
  assert.equal(sends[2].requester, "super-bot");
  assert.equal(sends[2].key, `opc-patrol-handoff-${packet.id}`);
  assert.ok(sends[2].input.startsWith("[仲裁]"));
  assert.equal(botCallCount, 1);

  const held = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(sends.length, 3);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");

  db.close();
});

test("BotArbitratorService: scheduled redline escalation is not replayed", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  let botCallCount = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async () => {
      botCallCount++;
      return { verdict: "approve", reason: "不应被调用", nextStep: "" };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const packet = await kernel.decisions.propose({
    dedupeKey: "arb:pricing:hold",
    domain: "commercial",
    kind: "pricing_change",
    riskLevel: "critical",
    title: "调整 Pro 套餐价格",
    backgroundSummary: "调价需人工确认",
    options: [{ id: "ok", label: "批准", outcome: "approved", handlerKey: "test.pricing" }],
  });

  const first = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(first.deterministicGate, "non_delegable_redline");
  assert.equal(first.escalated, true);
  const held = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(held.skipped, true);
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(service.listLogs().length, 1);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");
  assert.equal(botCallCount, 0);

  const again = await service.arbitrateDecision(packet.id);
  assert.equal(again.deterministicGate, "non_delegable_redline");
  assert.equal(service.listLogs().length, 2);
  assert.equal(botCallCount, 0);

  db.close();
});

test("BotArbitratorService: a stale patrol snapshot is superseded before a scheduled hold", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  let block = false;
  kernel.decisions.registerActionGuard("product", "patrol_alert", () => (block ? "任务已变化" : undefined));
  let botCallCount = 0;
  const service = new BotArbitratorService(db, {
    decisions: kernel.decisions,
    events: kernel.events,
    botReviewer: async () => {
      botCallCount++;
      return {
        verdict: "escalate",
        reason: SUBSTANTIVE_PATROL_REASON,
        nextStep: "先核对两项 P0 的失败日志",
        botTaskId: "btask_patrol_review",
      };
    },
  });
  service.updatePolicy({ arbitrationMode: "full_delegated" });
  const packet = await proposePatrolPacket(kernel, "arb:patrol:stale");

  const first = await service.arbitrateDecision(packet.id);
  assert.equal(first.deterministicGate, "bot_escalated");
  const held = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(held.deterministicGate, "scheduled_hold");
  assert.equal(botCallCount, 1);

  block = true;
  const superseded = await service.arbitrateDecision(packet.id, { trigger: "scheduled" });
  assert.equal(superseded.deterministicGate, "stale_patrol_snapshot");
  assert.equal(superseded.executed, true);
  assert.equal(superseded.verdict, "supersede");
  assert.equal(kernel.decisions.get(packet.id)?.status, "superseded");
  assert.equal(botCallCount, 1);

  const stale = await proposePatrolPacket(kernel, "arb:patrol:stale-dry");
  const dry = await service.arbitrateDecision(stale.id, { dryRun: true });
  assert.equal(dry.deterministicGate, "stale_patrol_snapshot");
  assert.equal(dry.executed, false);
  assert.equal(dry.logId, null);
  assert.equal(kernel.decisions.get(stale.id)?.status, "pending");
  assert.equal(botCallCount, 1);

  db.close();
});
