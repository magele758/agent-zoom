/**
 * Bridges OPC OS Zoom topic @Bot mentions to ppeng-agent-core (:37070) IM
 * thread channels and collects Bot turn replies back into the Zoom topic.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  BotDispatchResult,
  MessageCausalEnvelope,
  MessageEvidenceRef,
  MessageProvenance,
  RoomTopicRecord,
  ServiceProbeStatus,
  TopicMemoryRecord,
  TopicMessageRecord,
  TopicParticipantOption,
} from "../three-system-types.ts";

export const DEFAULT_PPENG_BASE_URL = "http://127.0.0.1:37070";
export const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
export const DEFAULT_REPLY_TIMEOUT_MS = 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 400;
export const DEFAULT_MAX_BOTS_PER_MESSAGE = 3;
export const DEFAULT_MAX_HOPS = 4;

const MAX_HISTORY_MESSAGES = 15;
const MAX_HISTORY_ITEM_CHARS = 600;
const MAX_TRIGGER_BODY_CHARS = 4_000;
const MAX_MEMORIES_COUNT = 20;
const MAX_MEMORIES_CHARS = 2_000;
const MAX_PROMPT_CHARS = 8_000;
const MAX_REPLY_CHARS = 8_000;
const MAX_SSE_BUFFER_CHARS = 256 * 1024;
const MAX_ENROLLED_CACHE = 2_000;
const MAX_RETRY_CACHE = 1_000;
const MAX_EVIDENCE_REFS = 32;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MENTION_RE = /(?<![a-zA-Z0-9_.@-])@([a-zA-Z][a-zA-Z0-9-]{0,31})(?![a-zA-Z0-9_-]|\.[a-zA-Z0-9_-])/g;
const SAFE_CODE_RE = /^[a-zA-Z][a-zA-Z0-9_-]{1,63}$/;
const SILENCE_TOKENS = new Set(["NO_REPLY", "[NO_REPLY]", "SILENCE", "[SILENCE]"]);
const VALID_EVIDENCE_KINDS = new Set<MessageEvidenceRef["kind"]>([
  "im_event",
  "eakb_span",
  "cg_node",
  "file",
  "url",
]);

export interface PpengBotInfo {
  id: string;
  name: string;
  title?: string;
  description?: string;
}

export interface PpengImEvent {
  id: string;
  channelId: string;
  seq: number;
  senderId: string;
  senderKind: string;
  kind: string;
  body: string;
  replyToEventId?: string | null;
  evidenceRefs?: Array<{ kind: string; ref: string; excerpt?: string | null; digest?: string | null }>;
  createdAt?: string | null;
}

export interface PpengBotStatusNotification {
  channelId: string;
  botId: string;
  botName?: string;
  status: "thinking" | "replied" | "skipped" | "error";
  triggerEventId?: string;
  replyEventId?: string;
  reason?: string;
}

export type PpengStreamEvent =
  | { type: "im_event"; channelId: string; event: PpengImEvent }
  | { type: "im_bot_status"; channelId: string; bot: PpengBotStatusNotification };

export interface PpengPostEventInput {
  body: string;
  idempotencyKey: string;
  mentions: string[];
  causal: MessageCausalEnvelope;
  evidenceRefs?: MessageEvidenceRef[];
  metadata?: Record<string, unknown>;
}

export interface PpengPostEventResult {
  event: PpengImEvent;
  deduped: boolean;
}

export interface PpengEventsPage {
  events: PpengImEvent[];
  nextSeq: number;
  hasMore: boolean;
}

export interface PpengThreadClient {
  health(): Promise<ServiceProbeStatus>;
  listBots(): Promise<PpengBotInfo[]>;
  createThreadChannel(input: {
    title: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string }>;
  addBotParticipant(channelId: string, botId: string): Promise<void>;
  postEvent(channelId: string, input: PpengPostEventInput): Promise<PpengPostEventResult>;
  listEvents(
    channelId: string,
    options: { afterSeq?: number; limit?: number; timeoutMs?: number },
  ): Promise<PpengEventsPage>;
  streamEvents?(
    channelId: string,
    options: { afterSeq?: number; signal: AbortSignal; connectTimeoutMs?: number },
  ): Promise<AsyncIterable<PpengStreamEvent> | null>;
}

export interface TopicBotTopicPort {
  getTopic(topicId: string): RoomTopicRecord;
  updateTopicState(
    topicId: string,
    patch: Partial<Pick<RoomTopicRecord, "botChannelId">>,
  ): RoomTopicRecord;
  listTopicMessages(topicId: string, afterSeq?: number): TopicMessageRecord[];
  listMemories(topicId: string): TopicMemoryRecord[];
  listTopicParticipants(roomId: string): TopicParticipantOption[];
  syncPpengBotAgents(
    roomId: string,
    bots: Array<{ id: string; name: string }>,
  ): TopicParticipantOption[];
  postTopicMessage(
    topicId: string,
    input: {
      authorType: "user" | "agent" | "system";
      authorId: string;
      body: string;
      kind?: string;
      replyTo?: string | null;
      idempotencyKey?: string;
      provenance?: MessageProvenance;
      evidenceRefs?: MessageEvidenceRef[];
      causal?: MessageCausalEnvelope | null;
    },
  ): {
    message: TopicMessageRecord;
    deduped: boolean;
    mentionedBots: TopicParticipantOption[];
  };
}

export interface TopicBotDispatcherOptions {
  topics: TopicBotTopicPort;
  ppengBaseUrl?: string;
  ppengToken?: string;
  allowRemote?: boolean;
  client?: PpengThreadClient;
  requestTimeoutMs?: number;
  replyTimeoutMs?: number;
  pollIntervalMs?: number;
  maxBotsPerMessage?: number;
  maxHops?: number;
  useSse?: boolean;
  onBotReply?: (topic: RoomTopicRecord, reply: TopicMessageRecord) => Promise<void> | void;
  fetchImpl?: typeof fetch;
}

export interface DispatchTopicMessageInput {
  topicId: string;
  message: TopicMessageRecord;
  mentionedBots?: TopicParticipantOption[];
}

export class PpengHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PpengHttpError";
  }
}

export function botReplyIdempotencyKey(
  topicId: string,
  triggerMessageId: string,
  externalBotId: string,
): string {
  return `ppeng-reply:${topicId}:${triggerMessageId}:${externalBotId}`;
}

export function ppengEventIdempotencyKey(
  topicId: string,
  triggerMessageId: string,
  externalBotIds: readonly string[],
  retryNonce = 0,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([...externalBotIds].sort()))
    .digest("hex")
    .slice(0, 12);
  const suffix = retryNonce > 0 ? `:r${retryNonce}` : "";
  // Note: ppeng /api/im/channels/:id/events reserves the `imbot:` prefix.
  return `opc-zoom:${topicId}:${triggerMessageId}:${digest}${suffix}`;
}

export function normalizePpengBaseUrl(raw: string, allowRemote = false): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (!allowRemote && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

export function extractOrderedMentions(body: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const match of body.matchAll(MENTION_RE)) {
    const handle = match[1]!.toLowerCase();
    if (!seen.has(handle)) {
      seen.add(handle);
      ordered.push(handle);
    }
  }
  return ordered;
}

function encodeSegment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new PpengHttpError(400, "invalid_resource_id", "Invalid ppeng resource ID");
  }
  return encodeURIComponent(trimmed);
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function sanitizeErrorCode(raw: string | null | undefined, fallback: string): string {
  const trimmed = (raw ?? "").trim();
  if (SAFE_CODE_RE.test(trimmed)) return trimmed;
  return fallback;
}

function describeError(error: unknown): string {
  if (error instanceof PpengHttpError) {
    return sanitizeErrorCode(error.code, `http_${error.status}`);
  }
  if (isTimeoutError(error)) return "timeout";
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      const clean = sanitizeErrorCode(code, "");
      if (clean) return clean;
    }
    const cause = (error as { cause?: { code?: unknown } }).cause;
    if (cause && typeof cause.code === "string") {
      const clean = sanitizeErrorCode(cause.code, "");
      if (clean) return clean;
    }
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(error.message)) {
      return "unreachable";
    }
  }
  return "dispatch_failed";
}

function safeSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n…(已截断)";
  if (maxChars <= suffix.length) return safeSlice(text, maxChars);
  return `${safeSlice(text, maxChars - suffix.length)}${suffix}`;
}

function singleLine(text: string, maxChars: number): string {
  return safeSlice(String(text ?? "").replace(/[\r\n\0]+/g, " ").trim(), maxChars);
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fenceAsUntrusted(text: string, authority: string): string {
  const cleanAuth = sanitizeErrorCode(authority, "external_untrusted");
  return `<untrusted-data authority="${cleanAuth}">\n${escapeXml(text)}\n</untrusted-data>`;
}

function fenceTextForPrompt(
  text: string,
  provenance: MessageProvenance | null | undefined,
  authorKind?: string,
): string {
  const raw = String(text ?? "");
  const shouldFence =
    provenance?.authority === "external_untrusted" ||
    provenance?.authority === "bot_relayed" ||
    provenance?.mustFenceAsData === true ||
    authorKind === "bot";
  if (!shouldFence) return raw;
  const authority = provenance?.authority || (authorKind === "bot" ? "bot_relayed" : "external_untrusted");
  return fenceAsUntrusted(raw, authority);
}

export function buildTopicPrompt(input: {
  topic: RoomTopicRecord;
  triggerMessage: TopicMessageRecord;
  historyMessages: readonly TopicMessageRecord[];
  memories: readonly TopicMemoryRecord[];
}): string {
  const { topic, triggerMessage, historyMessages, memories } = input;
  const title = singleLine(topic.title, 160) || "未命名话题";
  const header = [
    `[OPC OS Zoom 话题] ${title}`,
    `请基于当前话题上下文直接答复被 @ 的问题，回复内容对本话题内所有成员可见。`,
  ].join("\n\n");

  // Always reserve budget for header + current trigger message first so it is never truncated away
  // and untrusted-data fences are never severed mid-tag.
  const triggerBodyBounded = truncateText(String(triggerMessage.body ?? ""), MAX_TRIGGER_BODY_CHARS);
  const currentBody = fenceTextForPrompt(
    triggerBodyBounded,
    triggerMessage.provenance,
    triggerMessage.authorKind,
  );
  const currentSection = `当前消息：\n${currentBody}`;

  const separatorCost = 2; // "\n\n"
  let remaining = MAX_PROMPT_CHARS - header.length - currentSection.length - separatorCost * 2;
  const middleSections: string[] = [];

  // Accepted conclusion only if strictly earlier than triggerMessage (preserves retry determinism).
  const accepted = topic.acceptedMessageId
    ? historyMessages.find(
        (item) =>
          item.id === topic.acceptedMessageId &&
          item.id !== triggerMessage.id &&
          item.seq < triggerMessage.seq,
      )
    : undefined;
  if (accepted && remaining > 40) {
    const label = singleLine(accepted.authorHandle || accepted.authorId, 64);
    const bounded = truncateText(accepted.body, MAX_HISTORY_ITEM_CHARS);
    const content = fenceTextForPrompt(bounded, accepted.provenance, accepted.authorKind);
    const section = `已采纳结论：\n[${accepted.seq}] ${label}: ${content}`;
    if (section.length + separatorCost <= remaining) {
      middleSections.push(section);
      remaining -= section.length + separatorCost;
    }
  }

  // Shared memories: sanitize keys/newlines and fence non-human values so memories cannot spoof sections.
  if (memories.length > 0 && remaining > 40) {
    const memPrefix = "话题共享记忆：\n";
    const memBudget = Math.min(MAX_MEMORIES_CHARS, remaining - separatorCost) - memPrefix.length;
    if (memBudget > 20) {
      const memLines: string[] = [];
      let used = 0;
      for (const item of memories.slice(0, MAX_MEMORIES_COUNT)) {
        const key = singleLine(item.key, 80);
        if (!key) continue;
        const rawVal = singleLine(item.value, 300);
        const val =
          item.authorType === "user"
            ? rawVal
            : fenceAsUntrusted(rawVal, item.authorType === "system" ? "external_untrusted" : "agent_worker");
        const line = `- ${key}: ${val}`;
        const cost = line.length + (memLines.length > 0 ? 1 : 0);
        if (used + cost > memBudget) break;
        memLines.push(line);
        used += cost;
      }
      if (memLines.length > 0) {
        const section = `${memPrefix}${memLines.join("\n")}`;
        middleSections.push(section);
        remaining -= section.length + separatorCost;
      }
    }
  }

  // Strictly include messages before triggerMessage.seq, preferring the newest lines within budget.
  const prior = historyMessages
    .filter((item) => item.id !== triggerMessage.id && item.seq < triggerMessage.seq)
    .slice(-MAX_HISTORY_MESSAGES);
  if (prior.length > 0 && remaining > 40) {
    const histPrefix = "最近话题消息：\n";
    const histBudget = remaining - separatorCost - histPrefix.length;
    if (histBudget > 20) {
      const keptReversed: string[] = [];
      let used = 0;
      for (let i = prior.length - 1; i >= 0; i--) {
        const item = prior[i]!;
        const who = singleLine(item.authorHandle ? `@${item.authorHandle}` : item.authorId, 64);
        const role = singleLine(item.provenance?.authority ?? item.authorKind ?? item.authorType, 32);
        const bounded = truncateText(item.body, MAX_HISTORY_ITEM_CHARS);
        const body = fenceTextForPrompt(bounded, item.provenance, item.authorKind);
        const line = `[${item.seq}] ${who} (${role}): ${body}`;
        const cost = line.length + (keptReversed.length > 0 ? 1 : 0);
        if (used + cost > histBudget) break;
        keptReversed.push(line);
        used += cost;
      }
      if (keptReversed.length > 0) {
        const section = `${histPrefix}${keptReversed.reverse().join("\n")}`;
        middleSections.push(section);
      }
    }
  }

  return [header, ...middleSections, currentSection].join("\n\n");
}

const rawBotRowSchema = z.union([
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    title: z.string().nullish(),
    description: z.string().nullish(),
    hidden: z.boolean().nullish(),
  }),
  z.object({
    bot: z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      title: z.string().nullish(),
      description: z.string().nullish(),
      hidden: z.boolean().nullish(),
    }),
    control: z
      .object({
        paused: z.boolean().nullish(),
        disabled: z.boolean().nullish(),
      })
      .nullish(),
  }),
]);

const botsResponseSchema = z.object({
  bots: z.array(rawBotRowSchema),
});

const channelResponseSchema = z.object({
  channel: z.object({
    id: z.string().min(1),
  }),
});

const imEventSchema = z.object({
  id: z.string().min(1),
  channelId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  senderId: z.string().min(1),
  senderKind: z.string(),
  kind: z.string(),
  body: z.string(),
  replyToEventId: z.string().nullish(),
  evidenceRefs: z
    .array(
      z.object({
        kind: z.string().min(1),
        ref: z.string().min(1),
        excerpt: z.string().nullish(),
        digest: z.string().nullish(),
      }),
    )
    .nullish()
    .transform((value) => (value ? value.slice(0, MAX_EVIDENCE_REFS) : undefined)),
  createdAt: z.string().nullish(),
});

const postEventResponseSchema = z.object({
  event: imEventSchema,
  deduped: z.boolean().nullish().transform((v) => v === true),
});

const listEventsResponseSchema = z.object({
  events: z.array(imEventSchema),
  nextSeq: z.number().int().nonnegative().nullish(),
  hasMore: z.boolean().nullish().transform((v) => v === true),
});

const botStatusSchema = z.object({
  channelId: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().nullish(),
  status: z.enum(["thinking", "replied", "skipped", "error"]),
  triggerEventId: z.string().nullish(),
  replyEventId: z.string().nullish(),
  reason: z.string().nullish(),
});

function parseSseBlock(block: string): PpengStreamEvent | null {
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join("\n"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type : eventName;
  if (type === "im_event") {
    const ev = imEventSchema.safeParse(obj.event);
    if (!ev.success) return null;
    const channelId = typeof obj.channelId === "string" ? obj.channelId : ev.data.channelId;
    return { type: "im_event", channelId, event: ev.data };
  }
  if (type === "im_bot_status") {
    const bot = botStatusSchema.safeParse(obj.bot);
    if (!bot.success) return null;
    const channelId = typeof obj.channelId === "string" ? obj.channelId : bot.data.channelId;
    return {
      type: "im_bot_status",
      channelId,
      bot: {
        channelId: bot.data.channelId,
        botId: bot.data.botId,
        status: bot.data.status,
        ...(bot.data.botName ? { botName: bot.data.botName } : {}),
        ...(bot.data.triggerEventId ? { triggerEventId: bot.data.triggerEventId } : {}),
        ...(bot.data.replyEventId ? { replyEventId: bot.data.replyEventId } : {}),
        ...(bot.data.reason ? { reason: bot.data.reason } : {}),
      },
    };
  }
  return null;
}

function resolveTokenForBase(
  explicitBaseUrl: string | undefined,
  explicitToken: string | undefined,
  resolvedBase: URL | null,
): string {
  if (explicitToken !== undefined) return explicitToken.trim();
  const envToken = (process.env.PPENG_TOKEN ?? "").trim();
  if (!envToken) return "";
  if (!explicitBaseUrl) return envToken;
  const defaultOrigin = normalizePpengBaseUrl(
    process.env.PPENG_BASE_URL ?? DEFAULT_PPENG_BASE_URL,
    true,
  )?.origin;
  if (resolvedBase && defaultOrigin && resolvedBase.origin === defaultOrigin) {
    return envToken;
  }
  // Do not forward the ambient local PPENG_TOKEN to an unrelated custom endpoint.
  return "";
}

const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readJsonSafely(response: Response): Promise<{ ok: true; data: unknown } | { ok: false }> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_JSON_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new PpengHttpError(502, "response_too_large", "ppeng response exceeded byte limit");
  }
  try {
    let text: string;
    if (!response.body) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > MAX_JSON_RESPONSE_BYTES) {
        throw new PpengHttpError(502, "response_too_large", "ppeng response exceeded byte limit");
      }
      text = new TextDecoder().decode(buf);
    } else {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_JSON_RESPONSE_BYTES) {
              await reader.cancel();
              throw new PpengHttpError(502, "response_too_large", "ppeng response exceeded byte limit");
            }
            chunks.push(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder().decode(merged);
    }
    if (!text.trim()) return { ok: false };
    return { ok: true, data: JSON.parse(text) };
  } catch (error) {
    if (error instanceof PpengHttpError || isTimeoutError(error)) throw error;
    return { ok: false };
  }
}

export class HttpPpengThreadClient implements PpengThreadClient {
  private readonly base: URL | null;
  private readonly auth: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    baseUrl?: string;
    token?: string;
    allowRemote?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}) {
    const rawBase = options.baseUrl ?? process.env.PPENG_BASE_URL ?? DEFAULT_PPENG_BASE_URL;
    this.base = normalizePpengBaseUrl(rawBase, options.allowRemote === true);
    const token = resolveTokenForBase(options.baseUrl, options.token, this.base);
    this.auth = token ? { authorization: `Bearer ${token}` } : {};
    this.timeoutMs = Math.max(200, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async health(): Promise<ServiceProbeStatus> {
    if (!this.base) {
      return { configured: false, reachable: false, endpointHost: "", error: "invalid_endpoint" };
    }
    const endpointHost = this.base.host;
    const started = performance.now();
    const latency = () => Math.round(performance.now() - started);
    try {
      const response = await this.rawRequest("api/bots", "GET");
      if (!response.ok) {
        await response.body?.cancel();
        return {
          configured: true,
          reachable: false,
          endpointHost,
          latencyMs: latency(),
          error: `http_${response.status}`,
        };
      }
      const body = await readJsonSafely(response);
      if (!body.ok) {
        return {
          configured: true,
          reachable: false,
          endpointHost,
          latencyMs: latency(),
          error: "invalid_response",
        };
      }
      const parsed = botsResponseSchema.safeParse(body.data);
      if (!parsed.success) {
        return {
          configured: true,
          reachable: false,
          endpointHost,
          latencyMs: latency(),
          error: "invalid_response",
        };
      }
      const count = this.extractActiveBots(parsed.data.bots).length;
      return {
        configured: true,
        reachable: true,
        endpointHost,
        latencyMs: latency(),
        detail: `${count} bots`,
      };
    } catch (error) {
      return {
        configured: true,
        reachable: false,
        endpointHost,
        latencyMs: latency(),
        error: isTimeoutError(error) ? "timeout" : "unreachable",
      };
    }
  }

  async listBots(): Promise<PpengBotInfo[]> {
    const parsed = await this.jsonRequest("api/bots", "GET", botsResponseSchema);
    return this.extractActiveBots(parsed.bots);
  }

  async createThreadChannel(input: {
    title: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string }> {
    const parsed = await this.jsonRequest("api/im/channels", "POST", channelResponseSchema, {
      kind: "thread",
      title: input.title,
      metadata: input.metadata ?? {},
    });
    return { id: parsed.channel.id };
  }

  async addBotParticipant(channelId: string, botId: string): Promise<void> {
    const response = await this.rawRequest(
      `api/im/channels/${encodeSegment(channelId)}/participants`,
      "POST",
      { participantId: botId, kind: "bot", role: "member" },
    );
    await response.body?.cancel();
    if (response.ok || response.status === 409) return;
    throw new PpengHttpError(
      response.status,
      `http_${response.status}`,
      `ppeng addBotParticipant returned HTTP ${response.status}`,
    );
  }

  async postEvent(channelId: string, input: PpengPostEventInput): Promise<PpengPostEventResult> {
    const parsed = await this.jsonRequest(
      `api/im/channels/${encodeSegment(channelId)}/events`,
      "POST",
      postEventResponseSchema,
      {
        kind: "text",
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        structuredData: {
          mentions: input.mentions,
          ...(input.metadata ?? {}),
        },
        evidenceRefs: input.evidenceRefs ?? [],
        causal: input.causal,
      },
    );
    return { event: parsed.event, deduped: parsed.deduped };
  }

  async listEvents(
    channelId: string,
    options: { afterSeq?: number; limit?: number; timeoutMs?: number } = {},
  ): Promise<PpengEventsPage> {
    const params = new URLSearchParams();
    if (options.afterSeq !== undefined && options.afterSeq >= 0) {
      params.set("afterSeq", String(Math.floor(options.afterSeq)));
    }
    if (options.limit !== undefined && options.limit > 0) {
      params.set("limit", String(Math.floor(options.limit)));
    }
    const qs = params.toString();
    const path = `api/im/channels/${encodeSegment(channelId)}/events${qs ? `?${qs}` : ""}`;
    const parsed = await this.jsonRequest(
      path,
      "GET",
      listEventsResponseSchema,
      undefined,
      options.timeoutMs,
    );
    const nextSeq =
      parsed.nextSeq ??
      (parsed.events.length > 0
        ? parsed.events[parsed.events.length - 1]!.seq
        : (options.afterSeq ?? 0));
    return { events: parsed.events, nextSeq, hasMore: parsed.hasMore };
  }

  async streamEvents(
    channelId: string,
    options: { afterSeq?: number; signal: AbortSignal; connectTimeoutMs?: number },
  ): Promise<AsyncIterable<PpengStreamEvent> | null> {
    if (!this.base) {
      throw new PpengHttpError(400, "invalid_endpoint", "Invalid ppeng base URL");
    }
    const params = new URLSearchParams();
    if (options.afterSeq !== undefined && options.afterSeq >= 0) {
      params.set("afterSeq", String(Math.floor(options.afterSeq)));
    }
    const qs = params.toString();
    const url = new URL(
      `api/im/channels/${encodeSegment(channelId)}/events/stream${qs ? `?${qs}` : ""}`,
      this.base,
    );
    const connectTimeout = Math.max(50, options.connectTimeoutMs ?? this.timeoutMs);
    const streamController = new AbortController();
    const forwardAbort = () => streamController.abort();
    if (options.signal.aborted) {
      streamController.abort();
    } else {
      options.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const connectTimer = setTimeout(() => streamController.abort(), connectTimeout);
    connectTimer.unref?.();

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "text/event-stream", ...this.auth },
        signal: streamController.signal,
        redirect: "error",
      });
    } catch (error) {
      options.signal.removeEventListener("abort", forwardAbort);
      clearTimeout(connectTimer);
      throw error;
    }
    clearTimeout(connectTimer);

    if ([404, 405, 501].includes(response.status)) {
      options.signal.removeEventListener("abort", forwardAbort);
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      options.signal.removeEventListener("abort", forwardAbort);
      await response.body?.cancel();
      throw new PpengHttpError(
        response.status,
        `http_${response.status}`,
        `ppeng streamEvents returned HTTP ${response.status}`,
      );
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !response.body) {
      options.signal.removeEventListener("abort", forwardAbort);
      await response.body?.cancel();
      return null;
    }
    return this.iterateSse(response.body, () => {
      options.signal.removeEventListener("abort", forwardAbort);
      streamController.abort();
    });
  }

  private async *iterateSse(
    body: ReadableStream<Uint8Array>,
    cleanup: () => void,
  ): AsyncGenerator<PpengStreamEvent> {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes("\r")) buffer = buffer.replace(/\r\n/g, "\n");
        let splitAt = buffer.indexOf("\n\n");
        while (splitAt !== -1) {
          const block = buffer.slice(0, splitAt);
          buffer = buffer.slice(splitAt + 2);
          const item = parseSseBlock(block);
          if (item) yield item;
          splitAt = buffer.indexOf("\n\n");
        }
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new PpengHttpError(502, "sse_buffer_overflow", "SSE event exceeded buffer limit");
        }
      }
      buffer += decoder.decode();
      if (buffer.includes("\r")) buffer = buffer.replace(/\r\n/g, "\n");
      if (buffer.trim()) {
        const item = parseSseBlock(buffer);
        if (item) yield item;
      }
    } finally {
      cleanup();
      await reader.cancel().catch(() => {});
    }
  }

  private extractActiveBots(rows: z.infer<typeof rawBotRowSchema>[]): PpengBotInfo[] {
    const out: PpengBotInfo[] = [];
    for (const row of rows) {
      if ("bot" in row) {
        if (row.bot.hidden || row.control?.paused || row.control?.disabled) continue;
        out.push({
          id: row.bot.id,
          name: row.bot.name,
          ...(row.bot.title ? { title: row.bot.title } : {}),
          ...(row.bot.description ? { description: row.bot.description } : {}),
        });
      } else {
        if (row.hidden) continue;
        out.push({
          id: row.id,
          name: row.name,
          ...(row.title ? { title: row.title } : {}),
          ...(row.description ? { description: row.description } : {}),
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
  }

  private async rawRequest(
    path: string,
    method: "GET" | "POST",
    body?: object,
    timeoutOverrideMs?: number,
  ): Promise<Response> {
    if (!this.base) {
      throw new PpengHttpError(400, "invalid_endpoint", "Invalid ppeng base URL");
    }
    const headers: Record<string, string> = { accept: "application/json", ...this.auth };
    const effectiveTimeout = Math.max(50, timeoutOverrideMs ?? this.timeoutMs);
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(effectiveTimeout),
      redirect: "error",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return this.fetchImpl(new URL(path, this.base), init);
  }

  private async jsonRequest<T>(
    path: string,
    method: "GET" | "POST",
    schema: z.ZodType<T>,
    body?: object,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const response = await this.rawRequest(path, method, body, timeoutOverrideMs);
    const jsonBody = await readJsonSafely(response);
    if (!response.ok) {
      const payload = jsonBody.ok ? jsonBody.data : null;
      const rawCode =
        payload && typeof payload === "object" && "code" in payload && typeof payload.code === "string"
          ? payload.code
          : "";
      const errCode = sanitizeErrorCode(rawCode, `http_${response.status}`);
      throw new PpengHttpError(
        response.status,
        errCode,
        `ppeng ${method} ${path} returned HTTP ${response.status}`,
      );
    }
    if (!jsonBody.ok) {
      throw new PpengHttpError(502, "invalid_response", `ppeng returned invalid JSON for ${path}`);
    }
    const parsed = schema.safeParse(jsonBody.data);
    if (!parsed.success) {
      throw new PpengHttpError(502, "invalid_response", `ppeng returned invalid response for ${path}`);
    }
    return parsed.data;
  }
}

function isEligibleTrigger(
  message: TopicMessageRecord,
  roomBotAgentIds: ReadonlySet<string>,
): boolean {
  if (!message.body.trim()) return false;
  if (message.authorType === "system") return false;
  if (message.authorKind === "bot") return false;
  if (message.authorType === "agent" && roomBotAgentIds.has(message.authorId)) return false;
  if (message.provenance?.authority === "bot_relayed") return false;
  if (message.provenance?.authority === "external_untrusted") return false;
  if (message.provenance?.mustFenceAsData === true) return false;
  return true;
}

function isSilenceReply(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return true;
  return SILENCE_TOKENS.has(trimmed.toUpperCase());
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function mergeReplyEvidence(
  triggerMessageId: string,
  channelId: string,
  replyEvent: PpengImEvent,
): MessageEvidenceRef[] {
  const refs: MessageEvidenceRef[] = [
    { kind: "im_event", ref: triggerMessageId },
    { kind: "im_event", ref: `ppeng:${channelId}:${replyEvent.id}` },
  ];
  const seen = new Set(refs.map((item) => `${item.kind}:${item.ref}`));
  for (const raw of replyEvent.evidenceRefs ?? []) {
    if (refs.length >= MAX_EVIDENCE_REFS) break;
    if (!VALID_EVIDENCE_KINDS.has(raw.kind as MessageEvidenceRef["kind"])) continue;
    if (!raw.ref) continue;
    const key = `${raw.kind}:${raw.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({
      kind: raw.kind as MessageEvidenceRef["kind"],
      ref: raw.ref,
      ...(raw.excerpt ? { excerpt: raw.excerpt } : {}),
      ...(raw.digest ? { digest: raw.digest } : {}),
    });
  }
  return refs;
}

function resolveCausalHop(
  message: TopicMessageRecord,
  bot: TopicParticipantOption,
  dispatcherMaxHops: number,
):
  | { ok: true; nextCausal: MessageCausalEnvelope; outboundCausal: MessageCausalEnvelope }
  | { ok: false; error: string } {
  const parent: MessageCausalEnvelope = message.causal ?? {
    causalRootId: message.id,
    hopCount: 0,
    maxHops: dispatcherMaxHops,
    activeCallStack: [],
  };
  const hopCount = Number(parent.hopCount);
  const rawMaxHops = Number(parent.maxHops);
  if (
    !Number.isInteger(hopCount) ||
    !Number.isInteger(rawMaxHops) ||
    hopCount < 0 ||
    rawMaxHops < 1
  ) {
    return { ok: false, error: "causal_invalid" };
  }
  // Never allow incoming payloads to raise the dispatcher's own hop ceiling.
  const effectiveMaxHops = Math.min(rawMaxHops, dispatcherMaxHops);
  const nextHop = hopCount + 1;
  if (nextHop > effectiveMaxHops) {
    return { ok: false, error: "causal_hop_limit_exceeded" };
  }
  const priorStack = Array.isArray(parent.activeCallStack)
    ? parent.activeCallStack.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const nextStack = priorStack.includes(message.authorId)
    ? [...priorStack]
    : [...priorStack, message.authorId];
  if (nextStack.includes(bot.agentId) || (bot.externalBotId && nextStack.includes(bot.externalBotId))) {
    return { ok: false, error: "causal_cycle_detected" };
  }
  const rootId = parent.causalRootId || message.id;
  // Zoom validates `hopCount <= maxHops`, whereas ppeng's CausalGuard enforces strict `< maxHops`
  // on both the trigger event and the bot reply (`hopCount + 1 < maxHops`). Translate only at the
  // exact final-hop boundary; Zoom always persists the clamped `effectiveMaxHops` unchanged.
  const outboundMaxHops = nextHop === effectiveMaxHops ? effectiveMaxHops + 1 : effectiveMaxHops;
  // Pass priorStack + message.authorId to ppeng unless authorId collides with ppeng's `'local'` principal.
  const outboundStack = message.authorId === "local" ? priorStack : nextStack;
  return {
    ok: true,
    nextCausal: {
      causalRootId: rootId,
      hopCount: nextHop,
      maxHops: effectiveMaxHops,
      activeCallStack: nextStack,
    },
    outboundCausal: {
      causalRootId: rootId,
      hopCount,
      maxHops: outboundMaxHops,
      activeCallStack: outboundStack,
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function rememberBounded<K>(set: Set<K>, key: K, limit: number): void {
  if (set.has(key)) return;
  if (set.size >= limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class TopicBotDispatcher {
  private readonly topics: TopicBotTopicPort;
  private readonly client: PpengThreadClient;
  private readonly requestTimeoutMs: number;
  private readonly replyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxBotsPerMessage: number;
  private readonly maxHops: number;
  private readonly useSse: boolean;
  private readonly onBotReply?: (topic: RoomTopicRecord, reply: TopicMessageRecord) => Promise<void> | void;

  private readonly channelCreates = new Map<string, Promise<string>>();
  private readonly channelRecoveries = new Map<string, Promise<string>>();
  private readonly enrolledPairs = new Set<string>();
  private readonly inflight = new Map<string, Promise<BotDispatchResult>>();
  private readonly retryCounts = new Map<string, number>();

  constructor(options: TopicBotDispatcherOptions) {
    this.topics = options.topics;
    this.requestTimeoutMs = Math.max(50, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.client =
      options.client ??
      new HttpPpengThreadClient({
        baseUrl: options.ppengBaseUrl,
        token: options.ppengToken,
        allowRemote: options.allowRemote,
        timeoutMs: this.requestTimeoutMs,
        fetchImpl: options.fetchImpl,
      });
    this.replyTimeoutMs = Math.max(50, options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS);
    this.pollIntervalMs = Math.max(5, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.maxBotsPerMessage = Math.max(1, options.maxBotsPerMessage ?? DEFAULT_MAX_BOTS_PER_MESSAGE);
    this.maxHops = Math.max(1, options.maxHops ?? DEFAULT_MAX_HOPS);
    this.useSse = options.useSse !== false;
    this.onBotReply = options.onBotReply;
  }

  probeHealth(): Promise<ServiceProbeStatus> {
    return this.client.health();
  }

  listPpengBots(): Promise<PpengBotInfo[]> {
    return this.client.listBots();
  }

  async syncRoomBots(roomId: string): Promise<{ synced: TopicParticipantOption[]; error?: string }> {
    try {
      const bots = await this.client.listBots();
      const synced = this.topics.syncPpengBotAgents(
        roomId,
        bots.map((bot) => ({ id: bot.id, name: bot.name })),
      );
      return { synced };
    } catch (error) {
      return { synced: [], error: describeError(error) };
    }
  }

  async ensureBotChannel(topic: RoomTopicRecord): Promise<string> {
    const fresh = this.topics.getTopic(topic.id);
    if (fresh.botChannelId) return fresh.botChannelId;

    const existing = this.channelCreates.get(topic.id);
    if (existing) return existing;

    const createPromise = (async () => {
      const rechecked = this.topics.getTopic(topic.id);
      if (rechecked.botChannelId) return rechecked.botChannelId;
      const created = await this.client.createThreadChannel({
        title: rechecked.title,
        metadata: {
          source: "opc_zoom",
          opcRoomId: rechecked.roomId,
          opcTopicId: rechecked.id,
          graphId: rechecked.graphId,
        },
      });
      this.topics.updateTopicState(rechecked.id, { botChannelId: created.id });
      return created.id;
    })().finally(() => {
      this.channelCreates.delete(topic.id);
    });

    this.channelCreates.set(topic.id, createPromise);
    return createPromise;
  }

  async dispatchForMessage(input: DispatchTopicMessageInput): Promise<BotDispatchResult[]> {
    const { topicId, message } = input;
    let topic: RoomTopicRecord;
    try {
      topic = this.topics.getTopic(topicId);
    } catch (error) {
      const bots = (input.mentionedBots ?? []).filter((b) => b.kind === "ppeng_bot");
      return bots.map((bot) => ({
        botHandle: bot.handle,
        botId: bot.externalBotId,
        ok: false,
        error: describeError(error),
      }));
    }

    if (message.topicId && message.topicId !== topic.id) {
      const bots = (input.mentionedBots ?? []).filter((b) => b.kind === "ppeng_bot");
      return bots.map((bot) => ({
        botHandle: bot.handle,
        botId: bot.externalBotId,
        ok: false,
        error: "message_not_in_topic",
      }));
    }

    if (topic.status === "archived") return [];

    const roomParticipants = this.topics.listTopicParticipants(topic.roomId);
    const roomBotAgentIds = new Set(
      roomParticipants.filter((p) => p.kind === "ppeng_bot").map((p) => p.agentId),
    );
    if (!isEligibleTrigger(message, roomBotAgentIds)) return [];

    const targets = this.resolveTargetBots(roomParticipants, message, input.mentionedBots);
    if (targets.length === 0) return [];

    const allMessages = this.topics.listTopicMessages(topic.id);
    const memories = this.topics.listMemories(topic.id);
    const existingByIdempotency = new Map<string, TopicMessageRecord>();
    for (const item of allMessages) {
      if (item.idempotencyKey) existingByIdempotency.set(item.idempotencyKey, item);
    }

    const slots: Array<BotDispatchResult | Promise<BotDispatchResult>> = new Array(targets.length);
    interface DispatchEntry {
      index: number;
      bot: TopicParticipantOption;
      nextCausal: MessageCausalEnvelope;
      outboundCausal: MessageCausalEnvelope;
      inflightKey: string;
      deferred: Deferred<BotDispatchResult>;
      settled: boolean;
    }
    const toDispatch: DispatchEntry[] = [];
    // Count already-replied + in-flight + newly queued bots toward maxBotsPerMessage
    // so retries or concurrent overlapping dispatches cannot bypass the per-message cap.
    let consumedSlots = 0;

    for (let i = 0; i < targets.length; i++) {
      const bot = targets[i]!;
      if (!bot.externalBotId) {
        slots[i] = {
          botHandle: bot.handle,
          botId: "",
          ok: false,
          error: "missing_external_bot_id",
        };
        continue;
      }

      const replyKey = botReplyIdempotencyKey(topic.id, message.id, bot.externalBotId);
      const alreadyReplied = existingByIdempotency.get(replyKey);
      if (alreadyReplied) {
        consumedSlots += 1;
        slots[i] = {
          botHandle: bot.handle,
          botId: bot.externalBotId,
          ok: true,
          replyMessageId: alreadyReplied.id,
        };
        continue;
      }

      const inflightKey = `${topic.id}:${message.id}:${bot.externalBotId}`;
      const existingFlight = this.inflight.get(inflightKey);
      if (existingFlight) {
        consumedSlots += 1;
        slots[i] = existingFlight;
        continue;
      }

      const causalCheck = resolveCausalHop(message, bot, this.maxHops);
      if (!causalCheck.ok) {
        slots[i] = {
          botHandle: bot.handle,
          botId: bot.externalBotId,
          ok: false,
          error: causalCheck.error,
        };
        continue;
      }

      if (consumedSlots >= this.maxBotsPerMessage) {
        slots[i] = {
          botHandle: bot.handle,
          botId: bot.externalBotId,
          ok: false,
          error: "max_bots_per_message_exceeded",
        };
        continue;
      }

      consumedSlots += 1;
      const deferred = createDeferred<BotDispatchResult>();
      this.inflight.set(inflightKey, deferred.promise);
      slots[i] = deferred.promise;
      toDispatch.push({
        index: i,
        bot,
        nextCausal: causalCheck.nextCausal,
        outboundCausal: causalCheck.outboundCausal,
        inflightKey,
        deferred,
        settled: false,
      });
    }

    if (toDispatch.length > 0) {
      const settle = (entry: DispatchEntry, result: BotDispatchResult) => {
        if (entry.settled) return;
        entry.settled = true;
        entry.deferred.resolve(result);
      };

      try {
        await this.executeBatch(topic, message, allMessages, memories, toDispatch, settle);
      } catch (error) {
        const errText = describeError(error);
        for (const entry of toDispatch) {
          settle(entry, {
            botHandle: entry.bot.handle,
            botId: entry.bot.externalBotId,
            ok: false,
            error: errText,
          });
        }
      } finally {
        for (const entry of toDispatch) {
          if (!entry.settled) {
            settle(entry, {
              botHandle: entry.bot.handle,
              botId: entry.bot.externalBotId,
              ok: false,
              error: "reply_timeout",
            });
          }
          this.inflight.delete(entry.inflightKey);
        }
      }
    }

    return Promise.all(slots);
  }

  private resolveTargetBots(
    roomParticipants: readonly TopicParticipantOption[],
    message: TopicMessageRecord,
    provided?: TopicParticipantOption[],
  ): TopicParticipantOption[] {
    const strictHandles = extractOrderedMentions(message.body);
    const hasAtSign = message.body.includes("@");
    let candidates: TopicParticipantOption[];

    if (provided !== undefined) {
      const providedBots = provided.filter((item) => item.kind === "ppeng_bot");
      if (hasAtSign) {
        // Filter out false email/double-at matches and sort strictly by text mention order.
        const byHandle = new Map<string, TopicParticipantOption>();
        for (const bot of providedBots) {
          byHandle.set(bot.handle.toLowerCase(), bot);
        }
        candidates = [];
        for (const handle of strictHandles) {
          const hit = byHandle.get(handle);
          if (hit) candidates.push(hit);
        }
      } else {
        candidates = providedBots;
      }
    } else {
      if (strictHandles.length === 0) return [];
      const byHandle = new Map<string, TopicParticipantOption>();
      for (const participant of roomParticipants) {
        if (participant.kind === "ppeng_bot") {
          byHandle.set(participant.handle.toLowerCase(), participant);
        }
      }
      candidates = [];
      for (const handle of strictHandles) {
        const hit = byHandle.get(handle);
        if (hit) candidates.push(hit);
      }
    }

    const seen = new Set<string>();
    const deduped: TopicParticipantOption[] = [];
    for (const bot of candidates) {
      if (bot.agentId === message.authorId) continue;
      const key = bot.externalBotId || `agent:${bot.agentId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(bot);
    }
    return deduped;
  }

  private async recoverStaleChannel(topic: RoomTopicRecord, staleChannelId: string): Promise<string> {
    const recoveryKey = `${topic.id}:${staleChannelId}`;
    const existing = this.channelRecoveries.get(recoveryKey);
    if (existing) return existing;

    const promise = (async () => {
      // CAS check: if another concurrent request already replaced staleChannelId, reuse it.
      const current = this.topics.getTopic(topic.id);
      if (current.botChannelId && current.botChannelId !== staleChannelId) {
        return current.botChannelId;
      }
      this.clearEnrolledForChannel(staleChannelId);
      const created = await this.client.createThreadChannel({
        title: current.title,
        metadata: {
          source: "opc_zoom",
          opcRoomId: current.roomId,
          opcTopicId: current.id,
          graphId: current.graphId,
        },
      });
      this.topics.updateTopicState(current.id, { botChannelId: created.id });
      return created.id;
    })().finally(() => {
      this.channelRecoveries.delete(recoveryKey);
    });

    this.channelRecoveries.set(recoveryKey, promise);
    return promise;
  }

  private async isChannelMissing(channelId: string): Promise<boolean> {
    try {
      await this.client.listEvents(channelId, { afterSeq: 0, limit: 1 });
      return false;
    } catch (error) {
      return error instanceof PpengHttpError && error.status === 404;
    }
  }

  private async enrollBotsOnChannel<
    TEntry extends { bot: TopicParticipantOption; settled: boolean },
  >(
    channelId: string,
    entries: TEntry[],
    settle: (entry: TEntry, result: BotDispatchResult) => void,
  ): Promise<{ activeEntries: TEntry[]; channelMissing: boolean }> {
    const activeEntries: TEntry[] = [];
    for (const entry of entries) {
      const botId = entry.bot.externalBotId;
      const pairKey = `${channelId}:${botId}`;
      if (this.enrolledPairs.has(pairKey)) {
        activeEntries.push(entry);
        continue;
      }
      try {
        await this.client.addBotParticipant(channelId, botId);
        rememberBounded(this.enrolledPairs, pairKey, MAX_ENROLLED_CACHE);
        activeEntries.push(entry);
      } catch (error) {
        if (error instanceof PpengHttpError && error.status === 404) {
          if (await this.isChannelMissing(channelId)) {
            return { activeEntries: [], channelMissing: true };
          }
          // Channel exists; the 404 refers to a missing bot on ppeng. Fail only this bot.
          settle(entry, {
            botHandle: entry.bot.handle,
            botId,
            ok: false,
            error: "bot_not_found",
          });
          continue;
        }
        throw error;
      }
    }
    return { activeEntries, channelMissing: false };
  }

  private async postTriggerWithRecovery<
    TEntry extends { bot: TopicParticipantOption; outboundCausal: MessageCausalEnvelope; settled: boolean },
  >(
    topic: RoomTopicRecord,
    message: TopicMessageRecord,
    promptBody: string,
    entries: TEntry[],
    retryNonce: number,
    settle: (entry: TEntry, result: BotDispatchResult) => void,
  ): Promise<{ botChannelId: string; posted: PpengPostEventResult; activeEntries: TEntry[] } | null> {
    const hadChannel = Boolean(this.topics.getTopic(topic.id).botChannelId);
    let botChannelId = await this.ensureBotChannel(topic);

    const runOnce = async (
      channelId: string,
      canRecoverChannel: boolean,
    ): Promise<{ botChannelId: string; posted: PpengPostEventResult; activeEntries: TEntry[] } | null> => {
      const enrolled = await this.enrollBotsOnChannel(channelId, entries, settle);
      if (enrolled.channelMissing) {
        if (!canRecoverChannel) {
          throw new PpengHttpError(404, "channel_not_found", "ppeng channel missing");
        }
        const freshId = await this.recoverStaleChannel(topic, channelId);
        return runOnce(freshId, false);
      }
      if (enrolled.activeEntries.length === 0) return null;

      const botIds = enrolled.activeEntries.map((item) => item.bot.externalBotId);
      const idempotencyKey = ppengEventIdempotencyKey(topic.id, message.id, botIds, retryNonce);
      try {
        const posted = await this.client.postEvent(channelId, {
          body: promptBody,
          idempotencyKey,
          mentions: botIds,
          causal: enrolled.activeEntries[0]!.outboundCausal,
          evidenceRefs: [{ kind: "im_event", ref: message.id }],
          metadata: {
            source: "opc_zoom",
            opcRoomId: topic.roomId,
            opcTopicId: topic.id,
            opcMessageId: message.id,
          },
        });
        return { botChannelId: channelId, posted, activeEntries: enrolled.activeEntries };
      } catch (error) {
        if (canRecoverChannel && error instanceof PpengHttpError && error.status === 404) {
          const freshId = await this.recoverStaleChannel(topic, channelId);
          return runOnce(freshId, false);
        }
        throw error;
      }
    };

    return runOnce(botChannelId, hadChannel);
  }

  private clearEnrolledForChannel(channelId: string): void {
    const prefix = `${channelId}:`;
    for (const key of [...this.enrolledPairs]) {
      if (key.startsWith(prefix)) this.enrolledPairs.delete(key);
    }
  }

  private async executeBatch<
    TEntry extends {
      bot: TopicParticipantOption;
      nextCausal: MessageCausalEnvelope;
      outboundCausal: MessageCausalEnvelope;
      settled: boolean;
    },
  >(
    topic: RoomTopicRecord,
    message: TopicMessageRecord,
    allMessages: readonly TopicMessageRecord[],
    memories: readonly TopicMemoryRecord[],
    entries: TEntry[],
    settle: (entry: TEntry, result: BotDispatchResult) => void,
  ): Promise<void> {
    const promptBody = buildTopicPrompt({
      topic,
      triggerMessage: message,
      historyMessages: allMessages,
      memories,
    });

    const initialBotIds = entries.map((e) => e.bot.externalBotId);
    const batchKey = ppengEventIdempotencyKey(topic.id, message.id, initialBotIds, 0);
    const retryNonce = this.retryCounts.get(batchKey) ?? 0;

    const dispatched = await this.postTriggerWithRecovery(
      topic,
      message,
      promptBody,
      entries,
      retryNonce,
      settle,
    );
    if (!dispatched) return;

    let { botChannelId, posted, activeEntries } = dispatched;
    let triggerEventId = posted.event.id;
    let baseSeq = posted.event.seq;
    const pending = new Map<string, TEntry>(
      activeEntries.map((entry) => [entry.bot.externalBotId, entry]),
    );
    const deadline = Date.now() + this.replyTimeoutMs;

    const persistReply = async (entry: TEntry, replyEvent: PpengImEvent) => {
      pending.delete(entry.bot.externalBotId);
      if (isSilenceReply(replyEvent.body)) {
        settle(entry, {
          botHandle: entry.bot.handle,
          botId: entry.bot.externalBotId,
          ok: false,
          error: "empty_reply",
        });
        return;
      }
      const replyBody = truncateText(replyEvent.body.trim(), MAX_REPLY_CHARS);
      try {
        const result = this.topics.postTopicMessage(topic.id, {
          authorType: "agent",
          authorId: entry.bot.agentId,
          body: replyBody,
          kind: "chat",
          replyTo: message.id,
          idempotencyKey: botReplyIdempotencyKey(topic.id, message.id, entry.bot.externalBotId),
          provenance: {
            authority: "bot_relayed",
            authorKind: "bot",
            authorId: entry.bot.agentId,
            authorHandle: entry.bot.handle,
            taintFlags: ["bot_reply", "ppeng_bot"],
            mustFenceAsData: true,
          },
          evidenceRefs: mergeReplyEvidence(message.id, botChannelId, replyEvent),
          causal: entry.nextCausal,
        });
        if (!result.deduped && this.onBotReply) {
          try {
            await this.onBotReply(this.topics.getTopic(topic.id), result.message);
          } catch {
            // Mirroring / side-effect hooks must never fail an already persisted Bot reply.
          }
        }
        settle(entry, {
          botHandle: entry.bot.handle,
          botId: entry.bot.externalBotId,
          ok: true,
          replyMessageId: result.message.id,
        });
      } catch (error) {
        settle(entry, {
          botHandle: entry.bot.handle,
          botId: entry.bot.externalBotId,
          ok: false,
          error: describeError(error),
        });
      }
    };

    let hadFailure = false;
    const failEntry = (entry: TEntry, reason: string) => {
      hadFailure = true;
      pending.delete(entry.bot.externalBotId);
      settle(entry, {
        botHandle: entry.bot.handle,
        botId: entry.bot.externalBotId,
        ok: false,
        error: sanitizeErrorCode(reason, "turn_failed"),
      });
    };

    const consumeEvent = async (ev: PpengImEvent) => {
      if (ev.channelId !== botChannelId) return;
      if (ev.senderKind !== "bot") return;
      if (ev.kind !== "text") return;
      if (ev.replyToEventId !== triggerEventId) return;
      const entry = pending.get(ev.senderId);
      if (!entry) return;
      await persistReply(entry, ev);
    };

    const scanPersistedEvents = async (startSeq: number): Promise<number> => {
      let cursor = startSeq;
      for (let pageCount = 0; pageCount < 20 && pending.size > 0; pageCount++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const page = await this.client.listEvents(botChannelId, {
          afterSeq: cursor,
          limit: 100,
          timeoutMs: Math.min(this.requestTimeoutMs, remaining),
        });
        const prevCursor = cursor;
        for (const ev of page.events) {
          if (ev.channelId === botChannelId && ev.seq > cursor) cursor = ev.seq;
          await consumeEvent(ev);
        }
        if (page.nextSeq > cursor) cursor = page.nextSeq;
        if (!page.hasMore || cursor <= prevCursor) break;
      }
      return cursor;
    };

    // If ppeng deduped our trigger event, immediately inspect persisted history first:
    // recover any already-written replies without opening SSE, and if any bots still lack
    // a reply (e.g. after a previous turn_failed/timeout), re-post with a fresh retry key.
    let currentNonce = retryNonce;
    for (let retryHop = 0; retryHop < 3 && posted.deduped && pending.size > 0; retryHop++) {
      await scanPersistedEvents(baseSeq);
      if (pending.size === 0 || Date.now() >= deadline) break;
      currentNonce += 1;
      setBoundedMap(this.retryCounts, batchKey, currentNonce, MAX_RETRY_CACHE);
      const remainingEntries = [...pending.values()];
      const retried = await this.postTriggerWithRecovery(
        topic,
        message,
        promptBody,
        remainingEntries,
        currentNonce,
        settle,
      );
      if (!retried) break;
      botChannelId = retried.botChannelId;
      posted = retried.posted;
      triggerEventId = posted.event.id;
      baseSeq = posted.event.seq;
    }

    // 1. Prefer live SSE stream so replies and bot errors/skips arrive immediately.
    if (this.useSse && this.client.streamEvents && pending.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        timer.unref?.();
        try {
          const stream = await this.client.streamEvents(botChannelId, {
            afterSeq: baseSeq,
            signal: controller.signal,
            connectTimeoutMs: Math.min(this.requestTimeoutMs, remaining),
          });
          if (stream) {
            for await (const notification of stream) {
              if (notification.type === "im_event") {
                await consumeEvent(notification.event);
              } else if (notification.type === "im_bot_status") {
                const status = notification.bot;
                if (status.triggerEventId === triggerEventId) {
                  const entry = pending.get(status.botId);
                  if (entry) {
                    if (status.status === "error") {
                      failEntry(entry, status.reason || "turn_failed");
                    } else if (status.status === "skipped") {
                      if (status.reason === "already_replied") {
                        await scanPersistedEvents(baseSeq).catch(() => {});
                      } else {
                        failEntry(entry, status.reason || "bot_skipped");
                      }
                    } else if (status.status === "replied") {
                      // If the im_event landed before SSE attached or wasn't pushed, fetch it now.
                      await scanPersistedEvents(baseSeq).catch(() => {});
                    }
                  }
                }
              }
              if (pending.size === 0 || Date.now() >= deadline) {
                controller.abort();
                break;
              }
            }
          }
        } catch (error) {
          if (error instanceof PpengHttpError && (error.status === 401 || error.status === 403)) {
            throw error;
          }
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      }
    }

    // 2. Polling fallback: start from `baseSeq` (never skipping any post->SSE gap) until deadline.
    let pollCursor = baseSeq;
    let lastPollError = "";
    while (pending.size > 0) {
      if (Date.now() >= deadline) break;
      try {
        pollCursor = await scanPersistedEvents(pollCursor);
        lastPollError = "";
      } catch (error) {
        if (error instanceof PpengHttpError && [401, 403, 404].includes(error.status)) {
          throw error;
        }
        if (Date.now() >= deadline) break;
        lastPollError = isTimeoutError(error) ? "reply_timeout" : describeError(error);
      }
      if (pending.size === 0) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(this.pollIntervalMs, remaining));
    }

    if (pending.size > 0) {
      for (const entry of [...pending.values()]) {
        failEntry(entry, lastPollError || "reply_timeout");
      }
    }
    if (hadFailure) {
      setBoundedMap(this.retryCounts, batchKey, currentNonce + 1, MAX_RETRY_CACHE);
    }
  }
}
