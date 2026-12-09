import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  MOBILE_NOTIFY_EVENTS,
  type MobileNotifyConfig,
  type MobileNotifyEventKind,
  type MobileNotifyLogRecord,
  type MobileNotifyPayload,
  type MobileNotifySendResult,
  type MobileNotifyStatusResponse,
} from "../mobile-notify-types.ts";
import { ApiError } from "./logic.ts";
import { submitAuth } from "./workflow/http.ts";

const EVENT_SET = new Set<string>(MOBILE_NOTIFY_EVENTS);

const EVENT_LABEL: Record<MobileNotifyEventKind, string> = {
  task_completed: "已完成",
  task_merged: "已合并",
  task_pr_open: "PR 已打开",
  task_failed: "失败",
  task_awaiting_closeout: "待收口",
  decision_escalated: "决策升级",
  test: "测试",
};

const HEADER_TEMPLATE: Record<MobileNotifyEventKind, "green" | "blue" | "orange" | "red" | "wathet"> = {
  task_completed: "green",
  task_merged: "green",
  task_pr_open: "blue",
  task_awaiting_closeout: "orange",
  decision_escalated: "orange",
  task_failed: "red",
  test: "wathet",
};

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  feishuWebhookUrl: z.string().trim().max(2048).optional(),
  mobileBaseUrl: z.string().trim().max(2048).optional(),
  notifyOnCompleted: z.boolean().optional(),
  notifyOnFailed: z.boolean().optional(),
  notifyOnPrOpen: z.boolean().optional(),
  notifyOnAwaitingCloseout: z.boolean().optional(),
  notifyOnDecisionEscalated: z.boolean().optional(),
});

export type MobileNotifyFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface MobileNotifyServiceOptions {
  fetchFn?: MobileNotifyFetch;
  timeoutMs?: number;
}

interface NotifyOptions {
  allowDisabled?: boolean;
}

interface StoredConfig {
  enabled: boolean;
  feishuWebhookUrl: string;
  mobileBaseUrl: string;
  notifyOnCompleted: boolean;
  notifyOnFailed: boolean;
  notifyOnPrOpen: boolean;
  notifyOnAwaitingCloseout: boolean;
  notifyOnDecisionEscalated: boolean;
  updatedAt: string;
}

interface ConfigRow {
  enabled: unknown;
  feishu_webhook_url: unknown;
  mobile_base_url: unknown;
  notify_on_completed: unknown;
  notify_on_failed: unknown;
  notify_on_pr_open: unknown;
  notify_on_awaiting_closeout: unknown;
  notify_on_decision_escalated: unknown;
  updated_at: unknown;
}

interface LogRow {
  id: unknown;
  dedupe_key: unknown;
  event: unknown;
  channel: unknown;
  status: unknown;
  task_id: unknown;
  title: unknown;
  summary: unknown;
  error: unknown;
  created_at: unknown;
}

interface EffectiveConfig extends StoredConfig {
  webhookUrl: string;
  resolvedMobileBaseUrl: string;
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "1" || text === "true") return true;
    if (text === "0" || text === "false") return false;
  }
  return fallback;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

function bit(value: boolean): number {
  return value ? 1 : 0;
}

export function maskWebhookUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return maskLoose(trimmed);
    const secret = `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/^\/+/, "");
    return `${parsed.protocol}//${parsed.host}/${maskSecret(secret)}`;
  } catch {
    return maskLoose(trimmed);
  }
}

function maskSecret(secret: string): string {
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}****${secret.slice(-4)}`;
}

function maskLoose(value: string): string {
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

function redactSecrets(text: string, webhookUrl: string): string {
  let out = text;
  const webhook = webhookUrl.trim();
  if (webhook) {
    out = out.split(webhook).join(maskWebhookUrl(webhook));
    try {
      const token = new URL(webhook).pathname.split("/").filter(Boolean).at(-1) ?? "";
      if (token.length >= 6) out = out.split(token).join("****");
    } catch {
      // 非法 URL 只替换整段原文。
    }
  }
  return clip(out, 500);
}

function assertHttpsWebhook(url: string): void {
  if (!url) return;
  if (!url.startsWith("https://")) {
    throw new ApiError(400, "notify_config_input", "飞书 Webhook 必须以 https:// 开头");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError(400, "notify_config_input", "飞书 Webhook 不是合法 URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ApiError(400, "notify_config_input", "飞书 Webhook 必须以 https:// 开头");
  }
}

function assertMobileBase(url: string): void {
  if (!url) return;
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    throw new ApiError(400, "notify_config_input", "手机入口地址必须以 http:// 或 https:// 开头");
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ApiError(400, "notify_config_input", "手机入口地址必须以 http:// 或 https:// 开头");
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "notify_config_input", "手机入口地址不是合法 URL");
  }
}

function eventSwitchOff(config: StoredConfig, event: MobileNotifyEventKind): boolean {
  switch (event) {
    case "task_completed":
    case "task_merged":
      return !config.notifyOnCompleted;
    case "task_failed":
      return !config.notifyOnFailed;
    case "task_pr_open":
      return !config.notifyOnPrOpen;
    case "task_awaiting_closeout":
      return !config.notifyOnAwaitingCloseout;
    case "decision_escalated":
      return !config.notifyOnDecisionEscalated;
    case "test":
      return false;
  }
}

/** 完成类事件共用一把钥匙，避免同一任务被 hflow 与 Herdr 各推一张飞书完成卡。 */
export function stableCompletionDedupeKey(input: {
  event: string;
  taskId: string;
  commitSha?: string | null;
  prUrl?: string | null;
  updatedAt?: string | null;
}): string {
  if (input.event === "task_completed" || input.event === "task_merged") {
    return `opc:done:${input.taskId}`;
  }
  const stamp = (input.commitSha || input.prUrl || input.updatedAt || "latest").trim() || "latest";
  return `opc:${input.event}:${input.taskId}:${stamp}`;
}

export function mobileDispatchHubHash(taskId: string): string {
  return `#dispatch-hub?task=${encodeURIComponent(taskId)}&focus=intervention`;
}

function mobileDetailUrl(mobileBaseUrl: string, payload: MobileNotifyPayload): string | null {
  const base = mobileBaseUrl.trim();
  if (!base || (!payload.taskId && !payload.detailHash)) return null;
  const target = payload.detailHash || (payload.taskId ? mobileDispatchHubHash(payload.taskId) : "#dispatch-hub?focus=intervention");
  return `${base.replace(/\/+$/, "")}/${target}`;
}

export function buildFeishuTaskCard(payload: MobileNotifyPayload, mobileBaseUrl: string) {
  const event = EVENT_SET.has(payload.event) ? payload.event : "test";
  const title = payload.title.trim() || "（无标题）";
  const summary = clip((payload.summary ?? "").trim(), 500);
  const sha = payload.commitSha?.trim() ? payload.commitSha.trim().slice(0, 7) : "";
  const who = [payload.executorName?.trim(), payload.host?.trim()].filter(Boolean).join(" · ");
  const ref = [payload.branch?.trim(), sha].filter(Boolean).join(" · ");
  const lines = [
    payload.project?.trim() ? `**项目** ${payload.project.trim()}` : "",
    `**任务** ${title}`,
    `**状态** ${EVENT_LABEL[event]}`,
    who ? `**执行者/机器** ${who}` : "",
    ref ? `**分支/SHA** ${ref}` : "",
    payload.verifyPassed == null ? "" : `**验证** ${payload.verifyPassed ? "通过" : "未通过"}`,
    payload.auditVerdict?.trim() ? `**审计** ${payload.auditVerdict.trim()}` : "",
    summary ? `**摘要** ${summary}` : "",
  ].filter(Boolean);

  const elements: Array<
    | { tag: "markdown"; content: string }
    | {
        tag: "action";
        actions: Array<{ tag: "button"; text: { tag: "plain_text"; content: string }; type: string; url: string }>;
      }
  > = [{ tag: "markdown", content: lines.join("\n") }];

  const actions: Array<{ tag: "button"; text: { tag: "plain_text"; content: string }; type: string; url: string }> = [];
  const detailUrl = mobileDetailUrl(mobileBaseUrl, payload);
  if (detailUrl) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "查看任务" },
      type: "primary",
      url: detailUrl,
    });
  }
  if (payload.prUrl?.trim()) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "查看 PR" },
      type: "default",
      url: payload.prUrl.trim(),
    });
  }
  if (actions.length) elements.push({ tag: "action", actions });

  return {
    msg_type: "interactive" as const,
    card: {
      header: {
        template: HEADER_TEMPLATE[event],
        title: { tag: "plain_text" as const, content: `${EVENT_LABEL[event]} · ${title}` },
      },
      elements,
    },
  };
}

function interpretFeishu(status: number, text: string): { ok: boolean; detail: string } {
  let parsed: Record<string, unknown> | null = null;
  if (text.trim()) {
    try {
      const value = JSON.parse(text) as unknown;
      if (value && typeof value === "object") parsed = value as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  const code = parsed?.code;
  const statusCode = parsed?.StatusCode;
  const httpOk = status >= 200 && status < 300;
  const codeOk = code === undefined || code === 0 || code === "0";
  const statusOk = statusCode === undefined || statusCode === 0 || statusCode === "0";
  if (httpOk && codeOk && statusOk) return { ok: true, detail: "sent" };
  const msg = parsed?.msg ?? parsed?.StatusMessage ?? parsed?.message ?? text.trim();
  return { ok: false, detail: clip([`HTTP ${status}`, msg ? String(msg) : ""].filter(Boolean).join(": "), 500) };
}

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) throw new ApiError(400, "bad_json", "请求体不能为空");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
  }
}

export class MobileNotifyService {
  private readonly fetchFn: MobileNotifyFetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly db: DatabaseSync,
    options: MobileNotifyServiceOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.ensureSchema();
  }

  getStatus(limit = 20): MobileNotifyStatusResponse {
    const stored = this.readStored();
    const effective = this.effective(stored);
    const size = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 20));
    const rows = this.db
      .prepare(
        `SELECT id, dedupe_key, event, channel, status, task_id, title, summary, error, created_at
         FROM opc_mobile_notify_log
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(size) as unknown as LogRow[];
    return {
      config: this.toPublic(effective),
      recentLogs: rows.map((row) => this.toLog(row)),
    };
  }

  updateConfig(patch: unknown): MobileNotifyConfig {
    const parsed = patchSchema.safeParse(patch);
    if (!parsed.success) {
      throw new ApiError(
        400,
        "notify_config_input",
        parsed.error.issues.map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message)).join(" / "),
      );
    }
    const current = this.readStored();
    const next: StoredConfig = {
      enabled: parsed.data.enabled ?? current.enabled,
      feishuWebhookUrl: parsed.data.feishuWebhookUrl ?? current.feishuWebhookUrl,
      mobileBaseUrl: parsed.data.mobileBaseUrl ?? current.mobileBaseUrl,
      notifyOnCompleted: parsed.data.notifyOnCompleted ?? current.notifyOnCompleted,
      notifyOnFailed: parsed.data.notifyOnFailed ?? current.notifyOnFailed,
      notifyOnPrOpen: parsed.data.notifyOnPrOpen ?? current.notifyOnPrOpen,
      notifyOnAwaitingCloseout: parsed.data.notifyOnAwaitingCloseout ?? current.notifyOnAwaitingCloseout,
      notifyOnDecisionEscalated: parsed.data.notifyOnDecisionEscalated ?? current.notifyOnDecisionEscalated,
      updatedAt: new Date().toISOString(),
    };
    assertHttpsWebhook(next.feishuWebhookUrl);
    assertMobileBase(next.mobileBaseUrl);
    this.db
      .prepare(
        `INSERT INTO opc_mobile_notify_config (
           singleton, enabled, feishu_webhook_url, mobile_base_url,
           notify_on_completed, notify_on_failed, notify_on_pr_open,
           notify_on_awaiting_closeout, notify_on_decision_escalated, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           enabled = excluded.enabled,
           feishu_webhook_url = excluded.feishu_webhook_url,
           mobile_base_url = excluded.mobile_base_url,
           notify_on_completed = excluded.notify_on_completed,
           notify_on_failed = excluded.notify_on_failed,
           notify_on_pr_open = excluded.notify_on_pr_open,
           notify_on_awaiting_closeout = excluded.notify_on_awaiting_closeout,
           notify_on_decision_escalated = excluded.notify_on_decision_escalated,
           updated_at = excluded.updated_at`,
      )
      .run(
        bit(next.enabled),
        next.feishuWebhookUrl,
        next.mobileBaseUrl,
        bit(next.notifyOnCompleted),
        bit(next.notifyOnFailed),
        bit(next.notifyOnPrOpen),
        bit(next.notifyOnAwaitingCloseout),
        bit(next.notifyOnDecisionEscalated),
        next.updatedAt,
      );
    return this.toPublic(this.effective(next));
  }

  async notify(payload: MobileNotifyPayload, options: NotifyOptions = {}): Promise<MobileNotifySendResult> {
    try {
      return await this.dispatch(payload, options);
    } catch (error) {
      const reason = redactSecrets(error instanceof Error ? error.message : String(error), "");
      return { sent: false, skipped: false, reason };
    }
  }

  async sendTest(note?: string): Promise<MobileNotifySendResult> {
    return this.notify(
      {
        event: "test",
        dedupeKey: `mobile-notify-test:${randomUUID()}`,
        title: "OPC OS 手机通知测试",
        summary: note?.trim() || "这是一条 OPC OS 手机通知测试",
        project: "OPC OS",
      },
      { allowDisabled: true },
    );
  }

  private ensureSchema(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS opc_mobile_notify_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      enabled INTEGER NOT NULL DEFAULT 1,
      feishu_webhook_url TEXT NOT NULL DEFAULT '',
      mobile_base_url TEXT NOT NULL DEFAULT '',
      notify_on_completed INTEGER NOT NULL DEFAULT 1,
      notify_on_failed INTEGER NOT NULL DEFAULT 1,
      notify_on_pr_open INTEGER NOT NULL DEFAULT 1,
      notify_on_awaiting_closeout INTEGER NOT NULL DEFAULT 1,
      notify_on_decision_escalated INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS opc_mobile_notify_log (
      id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      event TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'feishu_webhook',
      status TEXT NOT NULL,
      task_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      error TEXT,
      created_at TEXT NOT NULL
    )`);
    this.db
      .prepare(
        `INSERT INTO opc_mobile_notify_config (
           singleton, enabled, feishu_webhook_url, mobile_base_url,
           notify_on_completed, notify_on_failed, notify_on_pr_open,
           notify_on_awaiting_closeout, notify_on_decision_escalated, updated_at
         ) VALUES (1, 1, '', '', 1, 1, 1, 1, 1, ?)
         ON CONFLICT(singleton) DO NOTHING`,
      )
      .run(new Date().toISOString());
  }

  private readStored(): StoredConfig {
    const row = this.db
      .prepare(
        `SELECT enabled, feishu_webhook_url, mobile_base_url, notify_on_completed, notify_on_failed,
                notify_on_pr_open, notify_on_awaiting_closeout, notify_on_decision_escalated, updated_at
         FROM opc_mobile_notify_config WHERE singleton = 1`,
      )
      .get() as unknown as ConfigRow | undefined;
    if (!row) {
      return {
        enabled: true,
        feishuWebhookUrl: "",
        mobileBaseUrl: "",
        notifyOnCompleted: true,
        notifyOnFailed: true,
        notifyOnPrOpen: true,
        notifyOnAwaitingCloseout: true,
        notifyOnDecisionEscalated: true,
        updatedAt: "",
      };
    }
    return {
      enabled: asBool(row.enabled, true),
      feishuWebhookUrl: asText(row.feishu_webhook_url),
      mobileBaseUrl: asText(row.mobile_base_url),
      notifyOnCompleted: asBool(row.notify_on_completed, true),
      notifyOnFailed: asBool(row.notify_on_failed, true),
      notifyOnPrOpen: asBool(row.notify_on_pr_open, true),
      notifyOnAwaitingCloseout: asBool(row.notify_on_awaiting_closeout, true),
      notifyOnDecisionEscalated: asBool(row.notify_on_decision_escalated, true),
      updatedAt: asText(row.updated_at),
    };
  }

  private effective(stored: StoredConfig): EffectiveConfig {
    const webhookUrl = stored.feishuWebhookUrl.trim() || process.env.OPC_FEISHU_WEBHOOK_URL?.trim() || "";
    const resolvedMobileBaseUrl =
      stored.mobileBaseUrl.trim() || process.env.OPC_MOBILE_BASE_URL?.trim() || process.env.OPC_PUBLIC_URL?.trim() || "";
    return { ...stored, webhookUrl, resolvedMobileBaseUrl };
  }

  private toPublic(config: EffectiveConfig): MobileNotifyConfig {
    return {
      enabled: config.enabled,
      feishuWebhookMasked: maskWebhookUrl(config.webhookUrl),
      feishuWebhookConfigured: Boolean(config.webhookUrl),
      mobileBaseUrl: config.resolvedMobileBaseUrl,
      notifyOnCompleted: config.notifyOnCompleted,
      notifyOnFailed: config.notifyOnFailed,
      notifyOnPrOpen: config.notifyOnPrOpen,
      notifyOnAwaitingCloseout: config.notifyOnAwaitingCloseout,
      notifyOnDecisionEscalated: config.notifyOnDecisionEscalated,
      updatedAt: config.updatedAt,
    };
  }

  private toLog(row: LogRow): MobileNotifyLogRecord {
    const event = asText(row.event);
    return {
      id: asText(row.id),
      dedupeKey: asText(row.dedupe_key),
      event: EVENT_SET.has(event) ? (event as MobileNotifyEventKind) : "test",
      channel: "feishu_webhook",
      status: asText(row.status) === "sent" || asText(row.status) === "failed" ? (asText(row.status) as "sent" | "failed") : "skipped",
      taskId: row.task_id == null || asText(row.task_id) === "" ? null : asText(row.task_id),
      title: asText(row.title),
      summary: asText(row.summary),
      error: row.error == null || asText(row.error) === "" ? null : asText(row.error),
      createdAt: asText(row.created_at),
    };
  }

  private findLog(dedupeKey: string): LogRow | undefined {
    return this.db
      .prepare(
        `SELECT id, dedupe_key, event, channel, status, task_id, title, summary, error, created_at
         FROM opc_mobile_notify_log WHERE dedupe_key = ?`,
      )
      .get(dedupeKey) as unknown as LogRow | undefined;
  }

  private saveLog(input: {
    dedupeKey: string;
    event: MobileNotifyEventKind;
    status: "sent" | "skipped" | "failed";
    taskId: string | null;
    title: string;
    summary: string;
    error: string | null;
  }): string {
    const existing = this.findLog(input.dedupeKey);
    const id = existing ? asText(existing.id) : randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO opc_mobile_notify_log (
           id, dedupe_key, event, channel, status, task_id, title, summary, error, created_at
         ) VALUES (?, ?, ?, 'feishu_webhook', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dedupe_key) DO UPDATE SET
           event = excluded.event,
           channel = excluded.channel,
           status = excluded.status,
           task_id = excluded.task_id,
           title = excluded.title,
           summary = excluded.summary,
           error = excluded.error,
           created_at = excluded.created_at`,
      )
      .run(id, input.dedupeKey, input.event, input.status, input.taskId, input.title, input.summary, input.error, createdAt);
    return id;
  }

  private async dispatch(payload: MobileNotifyPayload, options: NotifyOptions): Promise<MobileNotifySendResult> {
    if (!EVENT_SET.has(payload.event)) return { sent: false, skipped: true, reason: "unknown_event" };
    const dedupeKey = payload.dedupeKey.trim();
    if (!dedupeKey) return { sent: false, skipped: true, reason: "missing_dedupe_key" };
    const title = clip(payload.title.trim() || "（无标题）", 500);
    const summary = clip((payload.summary ?? "").trim(), 500);
    const taskId = payload.taskId?.trim() || null;
    const config = this.effective(this.readStored());

    const skip = (reason: string, status: "skipped" | "failed" = "skipped"): MobileNotifySendResult => {
      const logId = this.saveLog({
        dedupeKey,
        event: payload.event,
        status,
        taskId,
        title,
        summary,
        error: status === "skipped" ? null : reason,
      });
      return { sent: false, skipped: status === "skipped", reason, logId };
    };

    if (!options.allowDisabled && !config.enabled) return skip("disabled");
    if (eventSwitchOff(config, payload.event)) return skip("event_disabled");
    if (!config.webhookUrl) return skip("webhook_unconfigured");

    const existing = this.findLog(dedupeKey);
    if (existing && asText(existing.status) === "sent") {
      return { sent: false, skipped: true, reason: "duplicate", logId: asText(existing.id) };
    }

    const card = buildFeishuTaskCard({ ...payload, title, summary }, config.resolvedMobileBaseUrl);
    try {
      const response = await this.fetchFn(config.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(card),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const interpreted = interpretFeishu(response.status, await response.text());
      if (!interpreted.ok) {
        const reason = redactSecrets(interpreted.detail, config.webhookUrl);
        return skip(reason, "failed");
      }
    } catch (error) {
      const reason = redactSecrets(error instanceof Error ? error.message : String(error), config.webhookUrl);
      return skip(reason || "network_error", "failed");
    }

    const logId = this.saveLog({
      dedupeKey,
      event: payload.event,
      status: "sent",
      taskId,
      title,
      summary,
      error: null,
    });
    return { sent: true, skipped: false, reason: "sent", logId };
  }
}

export function registerMobileNotifyRoutes(
  app: Hono,
  service: MobileNotifyService,
  requireUser: (c: Context) => unknown,
  submitToken?: string,
): void {
  const { permits } = submitAuth(submitToken);
  app.use("/api/opc/notifications/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!permits(c)) requireUser(c);
    await next();
  });

  app.get("/api/opc/notifications/config", (c) => c.json(service.getStatus()));

  app.patch("/api/opc/notifications/config", async (c) => {
    service.updateConfig(await readJson(c));
    return c.json(service.getStatus());
  });

  app.post("/api/opc/notifications/test", async (c) => {
    let note: string | undefined;
    const text = await c.req.text();
    if (text.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
      }
      if (body && typeof body === "object" && "note" in body) {
        const raw = (body as { note?: unknown }).note;
        if (raw != null && typeof raw !== "string") {
          throw new ApiError(400, "notify_test_input", "note 必须是字符串");
        }
        note = typeof raw === "string" ? raw : undefined;
      }
    }
    const result = await service.sendTest(note);
    return c.json({ result, status: service.getStatus() });
  });
}
