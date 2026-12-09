import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import type { HflowDeliverySummary } from "./hflow-v3-fusion-types.ts";
import type { MobileNotifyPayload } from "./mobile-notify-types.ts";
import { ApiError } from "./server/logic.ts";
import { buildFeishuTaskCard, stableCompletionDedupeKey } from "./server/mobile-notify.ts";
import {
  countActiveHflowWorkers,
  InterventionHub,
  registerInterventionHubRoutes,
  type InterventionTaskView,
} from "./server/intervention-hub.ts";
import { extractInboxReplyText, PlannotatorBridgeService, type PlannotatorTransport } from "./server/plannotator-bridge.ts";

function delivery(patch: Partial<HflowDeliverySummary> = {}): HflowDeliverySummary {
  return {
    deliveryId: "del-1",
    runId: "run-1",
    repoPath: "/tmp/repo-a",
    subjectSha: "abc123",
    autonomy: "manual",
    target: "local_commit",
    targetBranch: "main",
    status: "needs_human",
    decision: null,
    confidence: null,
    judgeRunner: null,
    rulePack: null,
    prUrl: null,
    commitSha: null,
    summary: "需要人看一眼",
    inboxNotified: true,
    inboxMessageId: "msg-1",
    escalation: {
      prompt: "现在交付吗",
      context: "审查置信度不够",
      reasons: ["judge_low_confidence"],
      options: [
        { label: "Approve and deliver now" },
        { label: "Return to fix round" },
        { label: "Hold and inspect locally" },
      ],
      recommended: "Approve and deliver now",
    },
    updatedAt: "2026-12-09T01:00:00.000Z",
    ...patch,
  };
}

function task(patch: Partial<InterventionTaskView> & { pipeline?: Record<string, unknown> } = {}): InterventionTaskView {
  const { pipeline, metadata, ...rest } = patch;
  return {
    id: "task-a",
    title: "交付卡片",
    project: "agent-chatroom",
    status: "in_progress",
    updatedAt: "2026-12-09T02:00:00.000Z",
    createdAt: "2026-12-09T00:00:00.000Z",
    metadata: metadata ?? { pipeline: pipeline ?? {} },
    ...rest,
  };
}

function direct(patch: Record<string, unknown> = {}) {
  return {
    channel: "herdr_coding_agent",
    executorId: "codex",
    executorName: "codex",
    repoPath: "/tmp/repo-a",
    herdrTerminal: "term-a",
    status: "running",
    dispatchedAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T02:00:00.000Z",
    ...patch,
  };
}

function harness(seed?: {
  deliveries?: HflowDeliverySummary[];
  tasks?: InterventionTaskView[];
  reply?: string | null;
  ppengGateOk?: boolean;
}) {
  const calls = {
    exec: [] as string[][],
    closeout: [] as Array<{ taskId: string; opts?: { approveDeliver?: boolean; resumeDeliveryId?: string | null } }>,
    waive: [] as Array<{ taskId: string; reason: string }>,
    followup: [] as Array<{ taskId: string; message: string }>,
    focus: [] as string[],
    dismiss: [] as Array<{ messageId: string; projectPath?: string }>,
    answers: [] as Array<{ taskId: string; questionId: string; answer: string }>,
    gate: 0,
    notified: [] as string[],
  };
  const dir = mkdtempSync(join(tmpdir(), "intervention-hub-"));
  const db = new DatabaseSync(join(dir, "opc.db"));
  const hub = new InterventionHub({
    db,
    now: () => new Date("2026-12-09T03:00:00.000Z"),
    ledger: { listOpenHumanDeliveries: () => seed?.deliveries ?? [] },
    taskPlanning: { listTasks: () => seed?.tasks ?? [] },
    herdrDirectDispatch: {
      applyCloseout: async (taskId, opts) => {
        calls.closeout.push({ taskId, opts });
        return { ok: true };
      },
      waiveUiVerify: async (taskId, reason) => {
        calls.waive.push({ taskId, reason });
        return { ok: true };
      },
      sendFollowup: async (taskId, message) => {
        calls.followup.push({ taskId, message });
        return { ok: true };
      },
    },
    herdrController: {
      focusTerminal: async (address) => {
        calls.focus.push(address);
        return { ok: true, address };
      },
    },
    designStage: {
      answerQuestion: async (taskId, input) => {
        calls.answers.push({ taskId, questionId: input.questionId, answer: input.answer });
        return { id: taskId };
      },
    },
    plannotator: {
      readInboxMessageReply: async () => (seed?.reply === undefined ? null : { reply: seed.reply }),
      dismissInboxMessage: async (messageId, projectPath) => {
        calls.dismiss.push({ messageId, projectPath });
        return { resolved: true };
      },
    },
    mobileNotify: {
      notify: async (payload: MobileNotifyPayload) => {
        calls.notified.push(payload.dedupeKey);
        return { sent: true };
      },
    },
    evaluatePpengGate: async () => {
      calls.gate += 1;
      return {
        applies: true,
        ok: seed?.ppengGateOk !== false,
        touchesCapabilityPaths: true,
        reason: seed?.ppengGateOk === false ? "能力评估下降，禁止交付" : "ok",
        signals: seed?.ppengGateOk === false ? ["regressed"] : [],
        httpStatus: seed?.ppengGateOk === false ? 422 : 200,
        httpCode: seed?.ppengGateOk === false ? "capability_eval_degraded" : "ok",
        deliveryState: seed?.ppengGateOk === false ? "verify_failed" : null,
        verifyPassed: null,
      };
    },
    execHflow: async (_file, args) => {
      calls.exec.push(args);
      return { stdout: "{\"ok\":true}\n", stderr: "" };
    },
  });
  return {
    hub,
    calls,
    dir,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("aggregates human deliveries, ui blocks, herdr permission, closeout and design without duplicating a covered run", () => {
  const fx = harness({
    deliveries: [delivery()],
    tasks: [
      task({
        id: "task-a",
        pipeline: {
          directDispatch: direct({
            activeRunId: "run-1",
            delivery: { state: "awaiting_closeout", pendingRunId: "run-1", checkedAt: "2026-12-09T02:00:00.000Z" },
          }),
        },
      }),
      task({
        id: "task-ui",
        title: "画面终验",
        pipeline: {
          directDispatch: direct({
            repoPath: "/tmp/repo-ui",
            herdrTerminal: "term-ui",
            activeRunId: "run-ui",
            delivery: {
              state: "verify_failed",
              pendingRunId: "run-ui",
              checkedAt: "2026-12-09T02:00:00.000Z",
              uiVerify: { blocked: true, state: "blocked", reason: "按钮被挡住", findings: [{ severity: "p0", summary: "主按钮不可点", timestampSec: 1 }] },
            },
          }),
        },
      }),
      task({
        id: "task-blocked",
        title: "权限弹窗",
        pipeline: {
          directDispatch: direct({
            status: "blocked",
            repoPath: "/tmp/repo-blocked",
            herdrTerminal: "term-blocked",
            delivery: { state: "awaiting_closeout", pendingRunId: "run-blocked", checkedAt: "2026-12-09T02:00:00.000Z" },
          }),
          workspacePresence: { rawStatus: "blocked", tab: "open", process: "live", spaceId: null, spaceName: null, checkedAt: "2026-12-09T02:00:00.000Z" },
        },
      }),
      task({
        id: "task-closeout",
        title: "待收口",
        pipeline: {
          directDispatch: direct({
            repoPath: "/tmp/repo-close",
            herdrTerminal: "term-close",
            delivery: { state: "awaiting_closeout", pendingRunId: "run-close", summary: "等合并", checkedAt: "2026-12-09T02:00:00.000Z" },
          }),
        },
      }),
      task({
        id: "task-design",
        title: "设计追问",
        status: "designing",
        pipeline: {
          design: {
            status: "grilling",
            summary: "还有一个问题",
            startedAt: "2026-12-09T00:30:00.000Z",
            updatedAt: "2026-12-09T01:30:00.000Z",
            questions: [
              { id: "q1", prompt: "用哪种隔离？", answer: "" },
              { id: "q2", prompt: "已回答", answer: "worktree" },
            ],
          },
        },
      }),
    ],
  });
  try {
    const first = fx.hub.list();
    const second = fx.hub.list();
    assert.deepEqual(first.items.map((item) => item.id), second.items.map((item) => item.id));
    const ids = first.items.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes("hflow_delivery:del-1"));
    assert.ok(ids.includes("ui_verify_blocked:task-ui"));
    assert.ok(ids.includes("herdr_blocked:task-blocked"));
    assert.ok(ids.includes("pipeline_closeout:task-closeout"));
    assert.ok(ids.includes("pipeline_design:task-design:q1"));
    assert.equal(ids.includes("pipeline_design:task-design:q2"), false);
    assert.equal(ids.includes("pipeline_closeout:task-a"), false);
    assert.equal(ids.includes("pipeline_closeout:task-ui"), false);
    const human = first.items.find((item) => item.id === "hflow_delivery:del-1");
    assert.equal(human?.taskId, "task-a");
    assert.equal(human?.runId, "run-1");
    assert.equal(human?.inboxMessageId, "msg-1");
    assert.deepEqual(human?.options.map((choice) => choice.action).sort(), ["approve_deliver", "hold", "resume_deliver", "return_to_fix"]);
    assert.equal(human?.deepLinkHash, "#dispatch-hub?task=task-a&focus=intervention");
    const blocked = first.items.find((item) => item.id === "herdr_blocked:task-blocked");
    assert.equal(blocked?.isBlockedPermission, true);
    assert.deepEqual(blocked?.options.map((choice) => choice.action), ["focus_herdr"]);
    assert.equal(first.byKind.hflow_delivery, 1);
    assert.equal(first.byKind.pipeline_design, 1);
  } finally {
    fx.close();
  }
});

test("Approve and deliver now runs hflow deliver --approve and dismisses the inbox card", async () => {
  const repo = mkdtempSync(join(tmpdir(), "intervention-repo-"));
  const fx = harness({
    deliveries: [delivery({ repoPath: repo, inboxMessageId: "msg-approve" })],
    reply: "Approve and deliver now",
  });
  try {
    const synced = await fx.hub.syncPlannotatorDeliveries();
    await fx.hub.flushDismissals();
    assert.equal(synced.approved, 1);
    assert.equal(synced.applied, 1);
    assert.equal(fx.calls.gate, 0);
    assert.equal(fx.calls.closeout.length, 0);
    assert.deepEqual(fx.calls.exec[0], ["-C", repo, "deliver", "--run", "run-1", "--approve", "--no-inbox", "--json"]);
    assert.deepEqual(fx.calls.dismiss, [{ messageId: "msg-approve", projectPath: repo }]);
    const again = await fx.hub.syncPlannotatorDeliveries();
    assert.equal(again.applied, 0);
    assert.equal(again.skipped, 1);
    assert.equal(fx.calls.exec.length, 1);
  } finally {
    fx.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("ppeng capability gate blocks an unbound approve before hflow deliver", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ppeng-gate-"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "@ppeng/agent-workspace" }));
  const fx = harness({
    deliveries: [delivery({ repoPath: repo })],
    ppengGateOk: false,
  });
  try {
    const item = fx.hub.list().items.find((candidate) => candidate.sourceKind === "hflow_delivery");
    assert.ok(item);
    assert.equal(item.taskId, null);
    await assert.rejects(
      () => fx.hub.resolveIntervention(item.id, { action: "approve_deliver" }),
      (error: unknown) => error instanceof ApiError && error.code === "capability_eval_degraded" && error.status === 422,
    );
    assert.equal(fx.calls.gate, 1);
    assert.equal(fx.calls.exec.length, 0);
    assert.equal(fx.calls.closeout.length, 0);
  } finally {
    fx.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a bound approve goes through applyCloseout, waive and focus stay on their own actions", async () => {
  const fx = harness({
    tasks: [
      task({
        id: "task-bound",
        project: "ppeng-agent-core",
        pipeline: {
          directDispatch: direct({
            activeRunId: "run-bound",
            delivery: {
              state: "awaiting_closeout",
              pendingRunId: "run-bound",
              checkedAt: "2026-12-09T02:00:00.000Z",
              deliveryEngine: delivery({ deliveryId: "del-bound", runId: "run-bound", inboxMessageId: "msg-bound" }),
              uiVerify: { blocked: true, state: "blocked", reason: "闪屏", findings: [] },
            },
          }),
        },
      }),
      task({
        id: "task-herdr",
        pipeline: {
          directDispatch: direct({ status: "blocked", herdrTerminal: "term-herdr", repoPath: "/tmp/herdr" }),
        },
      }),
    ],
    deliveries: [delivery({ deliveryId: "del-bound", runId: "run-bound", inboxMessageId: "msg-bound", repoPath: "/tmp/bound" })],
  });
  try {
    const items = fx.hub.list().items;
    const human = items.find((item) => item.id === "hflow_delivery:del-bound");
    assert.equal(human?.taskId, "task-bound");
    await fx.hub.resolveIntervention(human!.id, { action: "approve_deliver" });
    await fx.hub.flushDismissals();
    assert.deepEqual(fx.calls.closeout, [{ taskId: "task-bound", opts: { approveDeliver: true, resumeDeliveryId: null } }]);
    assert.equal(fx.calls.exec.length, 0);
    assert.equal(fx.calls.gate, 0);
    assert.deepEqual(fx.calls.dismiss, [{ messageId: "msg-bound", projectPath: human?.repoPath }]);

    const ui = items.find((item) => item.id === "ui_verify_blocked:task-bound");
    assert.ok(ui);
    await fx.hub.resolveIntervention(ui.id, { action: "waive_ui_verify", reason: "画面可接受" });
    assert.deepEqual(fx.calls.waive, [{ taskId: "task-bound", reason: "画面可接受" }]);

    const blocked = items.find((item) => item.id === "herdr_blocked:task-herdr");
    assert.equal(blocked?.isBlockedPermission, true);
    await assert.rejects(
      () => fx.hub.resolveIntervention(blocked!.id, { action: "return_to_fix" }),
      (error: unknown) => error instanceof ApiError && error.code === "intervention_action_rejected",
    );
    assert.equal(fx.calls.followup.length, 0);
    await fx.hub.resolveIntervention(blocked!.id, { action: "focus_herdr" });
    assert.deepEqual(fx.calls.focus, ["term-herdr"]);
  } finally {
    fx.close();
  }
});

test("return to fix sends a follow-up and hold from the inbox is recorded once", async () => {
  const fx = harness({
    deliveries: [delivery({ inboxMessageId: "msg-fix" })],
    tasks: [task({ pipeline: { directDispatch: direct({ activeRunId: "run-1" }) } })],
    reply: "Return to fix round",
  });
  try {
    const synced = await fx.hub.syncPlannotatorDeliveries();
    await fx.hub.flushDismissals();
    assert.equal(synced.returned, 1);
    assert.deepEqual(fx.calls.followup, [{ taskId: "task-a", message: "请根据审查拦截意见修复后重新验证交付" }]);
    assert.equal(fx.calls.dismiss.length, 1);
  } finally {
    fx.close();
  }

  const held = harness({
    deliveries: [delivery({ inboxMessageId: "msg-hold", deliveryId: "del-hold" })],
    reply: "Hold and inspect locally",
  });
  try {
    const synced = await held.hub.syncPlannotatorDeliveries();
    await held.hub.flushDismissals();
    assert.equal(synced.held, 1);
    assert.equal(held.calls.exec.length, 0);
    assert.equal(held.calls.followup.length, 0);
    assert.deepEqual(held.calls.dismiss, [{ messageId: "msg-hold", projectPath: "/tmp/repo-a" }]);
    const again = await held.hub.syncPlannotatorDeliveries();
    assert.equal(again.skipped, 1);
  } finally {
    held.close();
  }
});

test("feishu completion cards share one dedupe key and deep-link into the intervention hub", () => {
  const completed = stableCompletionDedupeKey({ event: "task_completed", taskId: "task 1", commitSha: "abc", updatedAt: "t1" });
  const merged = stableCompletionDedupeKey({ event: "task_merged", taskId: "task 1", updatedAt: "t2" });
  assert.equal(completed, merged);
  assert.equal(completed, "opc:done:task 1");
  const counts = countActiveHflowWorkers({
    fleetNodes: [{ hostAlias: "mac", activeHflowJobs: 4 }, { hostAlias: "4090", activeHflowJobs: 3 }],
    childWorkers: [
      { host: "h20-direct", name: "hf-audit", state: "live" },
      { host: "h20-direct", name: "shell", state: "live" },
      { host: "local", name: "hf-stale", state: "ended" },
    ],
  });
  assert.equal(counts.local, 4);
  assert.equal(counts.Win4090, 3);
  assert.equal(counts.H20, 1);

  const payload: MobileNotifyPayload = {
    event: "decision_escalated",
    dedupeKey: "opc:done:task 1",
    taskId: "task 1",
    title: "接入手机通知",
    summary: "待决",
    project: "agent-chatroom",
  };
  const card = buildFeishuTaskCard(payload, "https://mac.tailnet.ts.net:52443/");
  const actions = card.card.elements.find((element) => element.tag === "action");
  assert.ok(actions && actions.tag === "action");
  assert.equal(actions.actions[0]?.url, "https://mac.tailnet.ts.net:52443/#dispatch-hub?task=task%201&focus=intervention");
});

test("plannotator bridge reads a deliver reply by message id and resolveMessage dismisses it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plannotator-bridge-"));
  const db = new DatabaseSync(join(dir, "opc.db"));
  const seen: Array<Record<string, unknown>> = [];
  const transport: PlannotatorTransport = {
    healthCheck: async () => ({ available: true, running: true, state: "running", url: null, port: null, version: null, cliPath: "plannotator", reason: null }),
    sendMessage: async () => {
      throw new Error("unused");
    },
    readThread: async (input) => {
      seen.push({ ...input });
      return {
        threadId: "thread-1",
        subject: "hflow-deliver-run-1",
        resolvedAt: null,
        messageCount: 2,
        openQuestions: [],
        messages: [
          { id: "msg-1", authorKind: "agent", body: "需要拍板", createdAt: "2026-12-09T00:00:00.000Z" },
          { id: "msg-2", authorKind: "person", replyTo: "msg-1", body: "Approve and deliver now", createdAt: "2026-12-09T00:01:00.000Z" },
        ],
      };
    },
    listThreads: async () => [],
    resolveMessage: async (input) => {
      seen.push({ ...input });
      return { resolved: true, threadId: "thread-1" };
    },
  };
  try {
    const bridge = new PlannotatorBridgeService(db, { transport, projectPath: dir });
    const reply = await bridge.readInboxMessageReply("msg-1", dir);
    assert.equal(reply?.reply, "Approve and deliver now");
    assert.equal(seen[0]?.messageId, "msg-1");
    assert.equal(extractInboxReplyText({
      threadId: "thread-1",
      subject: "",
      resolvedAt: null,
      messageCount: 1,
      openQuestions: [],
      messages: [{ id: "m", authorKind: "person", body: "批准并交付", createdAt: "" }],
    }), "批准并交付");
    const dismissed = await bridge.dismissInboxMessage("msg-1", dir);
    assert.equal(dismissed.resolved, true);
    assert.equal(seen[1]?.messageId, "msg-1");
    assert.equal(seen[1]?.resolved, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intervention routes list, resolve and sync inbox", async () => {
  const fx = harness({
    deliveries: [delivery({ repoPath: mkdtempSync(join(tmpdir(), "route-repo-")) })],
    reply: "批准，可以交付",
  });
  const repo = fx.hub.list().items[0]?.repoPath ?? "";
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.code, message: error.message }, error.status as 400);
    return c.json({ error: "internal" }, 500);
  });
  registerInterventionHubRoutes(app, fx.hub, async (_c, next) => {
    await next();
  });
  try {
    mkdirSync(repo, { recursive: true });
    const listed = await app.request("/api/opc/interventions");
    assert.equal(listed.status, 200);
    const body = await listed.json() as { total: number; items: Array<{ id: string }> };
    assert.equal(body.total, 1);
    const synced = await app.request("/api/opc/interventions/sync-inbox", { method: "POST" });
    assert.equal(synced.status, 200);
    await fx.hub.flushDismissals();
    const syncBody = await synced.json() as { approved: number };
    assert.equal(syncBody.approved, 1);
    assert.equal(fx.calls.exec[0]?.includes("--approve"), true);
    const missing = await app.request("/api/opc/interventions/missing/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "hold" }),
    });
    assert.equal(missing.status, 404);
  } finally {
    fx.close();
    if (repo) rmSync(repo, { recursive: true, force: true });
  }
});
