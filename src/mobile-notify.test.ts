import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { Hono } from "hono";
import type { MobileNotifyPayload } from "./mobile-notify-types.ts";
import { ApiError } from "./server/logic.ts";
import {
  MobileNotifyService,
  buildFeishuTaskCard,
  maskWebhookUrl,
  registerMobileNotifyRoutes,
  type MobileNotifyFetch,
} from "./server/mobile-notify.ts";

const ENV_KEYS = ["OPC_FEISHU_WEBHOOK_URL", "OPC_MOBILE_BASE_URL", "OPC_PUBLIC_URL"] as const;
const WEBHOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/abcdEFGHijklMNOP";
const TOKEN = "abcdEFGHijklMNOP";

function freshDb(): DatabaseSync {
  return new DatabaseSync(":memory:");
}

function payload(overrides: Partial<MobileNotifyPayload> = {}): MobileNotifyPayload {
  return {
    event: "task_completed",
    dedupeKey: "task-1:completed",
    taskId: "task 1",
    project: "agent-chatroom",
    title: "接入手机通知",
    summary: "流水线已跑完",
    executorName: "codex",
    host: "macbook-pro",
    branch: "feature/mobile",
    commitSha: "0123456789abcdef",
    prUrl: "https://github.com/acme/repo/pull/9",
    verifyPassed: true,
    auditVerdict: "pass",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetch(handler: (body: unknown) => Response | Promise<Response>): {
  fetchFn: MobileNotifyFetch;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const fetchFn: MobileNotifyFetch = async (_input, init) => {
    calls.push(init?.body ? JSON.parse(String(init.body)) : null);
    return handler(calls.at(-1));
  };
  return { fetchFn, calls };
}

describe("mobile notify", { concurrency: false }, () => {
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  test.before(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });

  test.beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  test.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("persists config, falls back to env, and masks the webhook", () => {
    const db = freshDb();
    const service = new MobileNotifyService(db);
    const initial = service.getStatus().config;
    assert.equal(initial.enabled, true);
    assert.equal(initial.feishuWebhookConfigured, false);
    assert.equal(initial.feishuWebhookMasked, "");
    assert.equal(initial.mobileBaseUrl, "");
    assert.equal(initial.notifyOnCompleted, true);
    assert.equal(initial.notifyOnFailed, true);
    assert.equal(initial.notifyOnDecisionEscalated, true);

    process.env.OPC_FEISHU_WEBHOOK_URL = WEBHOOK;
    process.env.OPC_PUBLIC_URL = "https://public.example";
    process.env.OPC_MOBILE_BASE_URL = "https://mac.tailnet.ts.net:52443";
    const fromEnv = service.getStatus().config;
    assert.equal(fromEnv.feishuWebhookConfigured, true);
    assert.equal(fromEnv.mobileBaseUrl, "https://mac.tailnet.ts.net:52443");
    assert.equal(fromEnv.feishuWebhookMasked, maskWebhookUrl(WEBHOOK));
    assert.equal(JSON.stringify(fromEnv).includes(TOKEN), false);
    assert.match(fromEnv.feishuWebhookMasked, /^https:\/\/open\.feishu\.cn\/open\*\*\*\*MNOP$/);

    delete process.env.OPC_MOBILE_BASE_URL;
    assert.equal(service.getStatus().config.mobileBaseUrl, "https://public.example");

    const updated = service.updateConfig({
      enabled: false,
      feishuWebhookUrl: "https://open.larksuite.com/open-apis/bot/v2/hook/zzzzYYYY00001111",
      mobileBaseUrl: "https://phone.example/opc/",
      notifyOnFailed: false,
      notifyOnPrOpen: false,
    });
    assert.equal(updated.enabled, false);
    assert.equal(updated.mobileBaseUrl, "https://phone.example/opc/");
    assert.equal(updated.notifyOnFailed, false);
    assert.equal(updated.notifyOnCompleted, true);
    assert.equal(updated.feishuWebhookMasked.includes("zzzzYYYY00001111"), false);

    const reopened = new MobileNotifyService(db);
    const stored = reopened.getStatus().config;
    assert.equal(stored.enabled, false);
    assert.equal(stored.mobileBaseUrl, "https://phone.example/opc/");
    assert.equal(stored.notifyOnPrOpen, false);
    assert.equal(stored.feishuWebhookConfigured, true);

    service.updateConfig({ feishuWebhookUrl: "", mobileBaseUrl: "" });
    process.env.OPC_FEISHU_WEBHOOK_URL = WEBHOOK;
    process.env.OPC_MOBILE_BASE_URL = "https://from-env.example";
    const fallback = service.getStatus().config;
    assert.equal(fallback.mobileBaseUrl, "https://from-env.example");
    assert.equal(fallback.feishuWebhookMasked, maskWebhookUrl(WEBHOOK));

    assert.throws(
      () => service.updateConfig({ feishuWebhookUrl: "http://open.feishu.cn/hook/secret" }),
      (error: unknown) => error instanceof ApiError && error.status === 400 && error.code === "notify_config_input",
    );
    assert.throws(
      () => service.updateConfig({ mobileBaseUrl: "ftp://files.example" }),
      (error: unknown) => error instanceof ApiError && error.code === "notify_config_input",
    );
    assert.equal(service.getStatus().config.mobileBaseUrl, "https://from-env.example");

    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'opc_mobile_notify%'").all() as Array<{
      sql: string;
    }>;
    const sql = schema.map((row) => row.sql).join("\n");
    assert.match(sql, /opc_mobile_notify_config/);
    assert.match(sql, /dedupe_key TEXT NOT NULL UNIQUE/);
    assert.doesNotMatch(sql, /PRAGMA/i);
    assert.doesNotMatch(sql, /INSERT OR IGNORE/i);
    db.close();
  });

  test("maskWebhookUrl keeps protocol, host, and four characters on each side", () => {
    assert.equal(maskWebhookUrl(""), "");
    assert.equal(maskWebhookUrl("   "), "");
    assert.equal(maskWebhookUrl(WEBHOOK), "https://open.feishu.cn/open****MNOP");
    assert.equal(maskWebhookUrl("https://open.feishu.cn/short"), "https://open.feishu.cn/****");
    assert.equal(maskWebhookUrl(WEBHOOK).includes(TOKEN), false);
  });

  test("builds a colored interactive card with detail and PR buttons", () => {
    const base = "https://mac.tailnet.ts.net:52443/";
    const summary = "测".repeat(501);
    const card = buildFeishuTaskCard(payload({ summary, detailHash: "#pipeline?task=custom" }), base);
    assert.equal(card.msg_type, "interactive");
    assert.equal(card.card.header.template, "green");
    assert.match(card.card.header.title.content, /已完成/);
    const markdown = card.card.elements.find((element) => element.tag === "markdown");
    assert.ok(markdown && markdown.tag === "markdown");
    assert.match(markdown.content, /\*\*项目\*\* agent-chatroom/);
    assert.match(markdown.content, /\*\*任务\*\* 接入手机通知/);
    assert.match(markdown.content, /\*\*状态\*\* 已完成/);
    assert.match(markdown.content, /\*\*执行者\/机器\*\* codex · macbook-pro/);
    assert.match(markdown.content, /\*\*分支\/SHA\*\* feature\/mobile · 0123456/);
    assert.match(markdown.content, /\*\*验证\*\* 通过/);
    assert.match(markdown.content, /\*\*审计\*\* pass/);
    assert.equal((markdown.content.match(/测/g) ?? []).length, 500);

    const actions = card.card.elements.find((element) => element.tag === "action");
    assert.ok(actions && actions.tag === "action");
    assert.deepEqual(
      actions.actions.map((action) => [action.text.content, action.url]),
      [
        ["查看任务", "https://mac.tailnet.ts.net:52443/#pipeline?task=custom"],
        ["查看 PR", "https://github.com/acme/repo/pull/9"],
      ],
    );

    const linked = buildFeishuTaskCard(payload({ detailHash: null, prUrl: null, verifyPassed: false }), base);
    const linkedActions = linked.card.elements.find((element) => element.tag === "action");
    assert.ok(linkedActions && linkedActions.tag === "action");
    assert.equal(linkedActions.actions[0]?.url, "https://mac.tailnet.ts.net:52443/#dispatch-hub?task=task%201&focus=intervention");
    assert.match(linked.card.elements.find((element) => element.tag === "markdown")?.content ?? "", /未通过/);

    const plain = buildFeishuTaskCard(payload({ taskId: null, detailHash: null, prUrl: null }), base);
    assert.equal(plain.card.elements.some((element) => element.tag === "action"), false);
    const prOnly = buildFeishuTaskCard(payload(), "");
    const prOnlyActions = prOnly.card.elements.find((element) => element.tag === "action");
    assert.ok(prOnlyActions && prOnlyActions.tag === "action");
    assert.deepEqual(
      prOnlyActions.actions.map((action) => [action.text.content, action.url]),
      [["查看 PR", "https://github.com/acme/repo/pull/9"]],
    );
    assert.equal(
      buildFeishuTaskCard(payload({ prUrl: null }), "").card.elements.some((element) => element.tag === "action"),
      false,
    );

    const colors = {
      task_merged: "green",
      task_pr_open: "blue",
      task_awaiting_closeout: "orange",
      decision_escalated: "orange",
      task_failed: "red",
      test: "wathet",
    } as const;
    for (const [event, template] of Object.entries(colors)) {
      assert.equal(buildFeishuTaskCard(payload({ event: event as MobileNotifyPayload["event"] }), "").card.header.template, template);
    }
  });

  test("sends once, treats StatusCode 0 as success, and skips duplicate sent keys", async () => {
    const db = freshDb();
    const recorder = recordingFetch(() => jsonResponse({ code: 0, msg: "success" }));
    const service = new MobileNotifyService(db, { fetchFn: recorder.fetchFn, timeoutMs: 50 });
    service.updateConfig({ feishuWebhookUrl: WEBHOOK, mobileBaseUrl: "https://mobile.example" });

    const first = await service.notify(payload());
    assert.deepEqual(
      { sent: first.sent, skipped: first.skipped, reason: first.reason },
      { sent: true, skipped: false, reason: "sent" },
    );
    assert.ok(first.logId);
    const posted = recorder.calls[0] as { msg_type: string; card: { header: { template: string } } };
    assert.equal(posted.msg_type, "interactive");
    assert.equal(posted.card.header.template, "green");

    const second = await service.notify(payload());
    assert.equal(second.sent, false);
    assert.equal(second.skipped, true);
    assert.equal(second.reason, "duplicate");
    assert.equal(second.logId, first.logId);
    assert.equal(recorder.calls.length, 1);

    const statusCodeDb = freshDb();
    const statusRecorder = recordingFetch(() => jsonResponse({ StatusCode: 0, StatusMessage: "success" }));
    const statusService = new MobileNotifyService(statusCodeDb, { fetchFn: statusRecorder.fetchFn });
    statusService.updateConfig({ feishuWebhookUrl: WEBHOOK });
    const statusResult = await statusService.notify(payload({ dedupeKey: "status-code" }));
    assert.equal(statusResult.sent, true);
    assert.equal(statusRecorder.calls.length, 1);

    const logs = service.getStatus().recentLogs;
    assert.equal(logs[0]?.status, "sent");
    assert.equal(logs[0]?.channel, "feishu_webhook");
    assert.equal(JSON.stringify(logs).includes(TOKEN), false);
    db.close();
    statusCodeDb.close();
  });

  test("skips disabled service, closed event switches, and a missing webhook", async () => {
    const db = freshDb();
    let calls = 0;
    const service = new MobileNotifyService(db, {
      fetchFn: async () => {
        calls += 1;
        return jsonResponse({ code: 0 });
      },
    });

    const missing = await service.notify(payload());
    assert.deepEqual(
      { sent: missing.sent, skipped: missing.skipped, reason: missing.reason },
      { sent: false, skipped: true, reason: "webhook_unconfigured" },
    );

    service.updateConfig({ feishuWebhookUrl: WEBHOOK, enabled: false, notifyOnFailed: false, notifyOnCompleted: false });
    const disabled = await service.notify(payload({ dedupeKey: "disabled" }));
    assert.equal(disabled.reason, "disabled");
    const closed = await service.notify(payload({ event: "task_failed", dedupeKey: "failed" }), { allowDisabled: true });
    assert.equal(closed.reason, "event_disabled");
    const merged = await service.notify(payload({ event: "task_merged", dedupeKey: "merged" }), { allowDisabled: true });
    assert.equal(merged.reason, "event_disabled");

    service.updateConfig({ enabled: true, notifyOnCompleted: true });
    const sent = await service.notify(payload({ dedupeKey: "after-enable" }));
    assert.equal(sent.sent, true);
    assert.equal(calls, 1);

    const testWhileOff = await new MobileNotifyService(db, {
      fetchFn: async () => {
        calls += 1;
        return jsonResponse({ code: 0 });
      },
    });
    testWhileOff.updateConfig({ enabled: false });
    const tested = await testWhileOff.sendTest("通道正常");
    assert.equal(tested.sent, true);
    assert.equal(tested.skipped, false);
    assert.equal(calls, 2);

    testWhileOff.updateConfig({ feishuWebhookUrl: "" });
    const noHook = await testWhileOff.sendTest();
    assert.equal(noHook.skipped, true);
    assert.equal(noHook.reason, "webhook_unconfigured");
    db.close();
  });

  test("records network and HTTP failures without throwing, then allows a retry", async () => {
    const db = freshDb();
    let mode: "throw" | "http" | "ok" = "throw";
    const service = new MobileNotifyService(db, {
      fetchFn: async () => {
        if (mode === "throw") throw new Error(`socket hang up ${WEBHOOK} token ${TOKEN}`);
        if (mode === "http") return jsonResponse({ code: 19001, msg: `bad token ${TOKEN}` }, 200);
        return jsonResponse({ code: 0 });
      },
    });
    service.updateConfig({ feishuWebhookUrl: WEBHOOK });

    const thrown = await service.notify(payload({ dedupeKey: "net" }));
    assert.equal(thrown.sent, false);
    assert.equal(thrown.skipped, false);
    assert.match(thrown.reason, /socket hang up/);
    assert.equal(thrown.reason.includes(TOKEN), false);
    assert.equal(thrown.reason.includes(WEBHOOK), false);

    mode = "http";
    const httpFailed = await service.notify(payload({ dedupeKey: "http" }));
    assert.equal(httpFailed.sent, false);
    assert.match(httpFailed.reason, /HTTP 200/);
    assert.equal(httpFailed.reason.includes(TOKEN), false);

    const failedLogs = service.getStatus().recentLogs.filter((log) => log.status === "failed");
    assert.equal(failedLogs.length, 2);
    assert.equal(JSON.stringify(failedLogs).includes(TOKEN), false);

    mode = "ok";
    const retried = await service.notify(payload({ dedupeKey: "net" }));
    assert.equal(retried.sent, true);
    assert.equal(retried.skipped, false);
    const again = await service.notify(payload({ dedupeKey: "net" }));
    assert.equal(again.reason, "duplicate");
    db.close();
  });

  test("reads and writes notification routes behind the user or submit token", async () => {
    const db = freshDb();
    const calls: string[] = [];
    const service = new MobileNotifyService(db, {
      fetchFn: async (_input, init) => {
        calls.push(String(init?.body ?? ""));
        return jsonResponse({ StatusCode: 0 });
      },
    });
    const app = new Hono();
    const submitToken = "submit-token-0123456789abcdef";
    registerMobileNotifyRoutes(
      app,
      service,
      () => {
        throw new ApiError(401, "auth", "请登录");
      },
      submitToken,
    );
    app.onError((error, c) => {
      if (error instanceof ApiError) return c.json({ error: error.code, message: error.message }, error.status as 400);
      return c.json({ error: "internal", message: "服务出错了" }, 500);
    });

    assert.equal((await app.request("/api/opc/notifications/config")).status, 401);

    const headers = { authorization: `Bearer ${submitToken}`, "content-type": "application/json" };
    const initial = await app.request("/api/opc/notifications/config", { headers });
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("Cache-Control"), "no-store");
    const initialBody = (await initial.json()) as { config: { feishuWebhookConfigured: boolean }; recentLogs: unknown[] };
    assert.equal(initialBody.config.feishuWebhookConfigured, false);
    assert.deepEqual(initialBody.recentLogs, []);

    const invalid = await app.request("/api/opc/notifications/config", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ feishuWebhookUrl: "http://insecure.example/hook" }),
    });
    assert.equal(invalid.status, 400);

    const patched = await app.request("/api/opc/notifications/config", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        enabled: false,
        feishuWebhookUrl: WEBHOOK,
        mobileBaseUrl: "https://mobile.example",
        notifyOnDecisionEscalated: false,
      }),
    });
    assert.equal(patched.status, 200);
    const patchedBody = (await patched.json()) as {
      config: { enabled: boolean; feishuWebhookMasked: string; notifyOnDecisionEscalated: boolean; mobileBaseUrl: string };
    };
    assert.equal(patchedBody.config.enabled, false);
    assert.equal(patchedBody.config.mobileBaseUrl, "https://mobile.example");
    assert.equal(patchedBody.config.notifyOnDecisionEscalated, false);
    assert.equal(JSON.stringify(patchedBody).includes(TOKEN), false);
    assert.equal(patchedBody.config.feishuWebhookMasked, maskWebhookUrl(WEBHOOK));

    const tested = await app.request("/api/opc/notifications/test", {
      method: "POST",
      headers,
      body: JSON.stringify({ note: "你好，手机" }),
    });
    assert.equal(tested.status, 200);
    const testedBody = (await tested.json()) as {
      result: { sent: boolean; skipped: boolean };
      status: { config: { enabled: boolean }; recentLogs: Array<{ summary: string; status: string }> };
    };
    assert.equal(testedBody.result.sent, true);
    assert.equal(testedBody.result.skipped, false);
    assert.equal(testedBody.status.config.enabled, false);
    assert.equal(testedBody.status.recentLogs.some((log) => log.summary === "你好，手机" && log.status === "sent"), true);
    assert.match(calls[0] ?? "", /你好，手机/);
    assert.equal(calls[0]?.includes(TOKEN), false);

    const badTest = await app.request("/api/opc/notifications/test", {
      method: "POST",
      headers,
      body: "{",
    });
    assert.equal(badTest.status, 400);
    db.close();
  });
});
