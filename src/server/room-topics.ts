import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  MessageAuthorKind,
  MessageCausalEnvelope,
  MessageEvidenceRef,
  MessageProvenance,
  RoomTopicRecord,
  TopicDistillState,
  TopicMemoryRecord,
  TopicMessageRecord,
  TopicParticipantOption,
  TopicStatus,
} from "../three-system-types.ts";
import { ApiError, PRESENCE_MS, type Store } from "./logic.ts";

const HANDLE_RE = /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/;
const MENTION_RE = /@([a-zA-Z][a-zA-Z0-9-]{0,31})/g;
const TITLE_LIMIT = 120;
const BODY_LIMIT = 8000;
const MEMORY_KEY_LIMIT = 80;
const MEMORY_VALUE_LIMIT = 4000;

const nowIso = () => new Date().toISOString();

function monotonicTopicStamp(topic: Pick<RoomTopicRecord, "updatedAt" | "resolvedAt">): string {
  const prevMs = Math.max(
    Date.parse(topic.updatedAt || "0") || 0,
    Date.parse(topic.resolvedAt || "0") || 0,
  );
  return new Date(Math.max(Date.now(), prevMs + 1)).toISOString();
}

type TopicRow = {
  id: string;
  room_id: string;
  title: string;
  status: string;
  accepted_message_id: string | null;
  graph_id: string;
  bot_channel_id: string;
  distill_state: string;
  distill_error: string;
  proposal_id: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
};

type MemoryRow = {
  id: string;
  topic_id: string;
  room_id: string;
  mem_key: string;
  mem_value: string;
  author_type: string;
  author_id: string;
  updated_at: string;
};

type MessageRow = {
  id: string;
  room_id: string;
  topic_id: string;
  seq: number;
  author_type: string;
  author_id: string;
  kind: string;
  body: string;
  reply_to: string | null;
  idempotency_key: string;
  addressed_json: string;
  provenance_json: string;
  evidence_json: string;
  causal_json: string;
  created_at: string;
  agent_handle: string | null;
  agent_kind: string | null;
};

type RoomAgentRow = {
  id: string;
  handle: string;
  kind: string;
  external_bot_id: string;
  paused: number;
  last_seen_at: string | null;
};

export type TopicStatePatch = {
  botChannelId?: string;
  distillState?: TopicDistillState;
  distillError?: string;
  proposalId?: string;
  acceptedMessageId?: string | null;
};

export type PostTopicMessageInput = {
  authorType: "user" | "agent" | "system";
  authorId: string;
  body: string;
  kind?: string;
  replyTo?: string | null;
  idempotencyKey?: string;
  provenance?: MessageProvenance;
  evidenceRefs?: MessageEvidenceRef[];
  causal?: MessageCausalEnvelope | null;
};

export type PostTopicMessageResult = {
  message: TopicMessageRecord;
  deduped: boolean;
  mentionedBots: TopicParticipantOption[];
};

export function computeTopicGraphId(roomId: string, topicId: string): string {
  return "chan_" + createHash("sha256").update("opc:" + roomId + ":" + topicId).digest("hex").slice(0, 24);
}

export function validateCausalEnvelope(
  causal: MessageCausalEnvelope,
  nextActorId: string,
): void {
  if (!causal || typeof causal !== "object") {
    throw new ApiError(400, "causal_loop_detected", "因果信封无效");
  }
  const hopCount = Number(causal.hopCount);
  const maxHops = Number(causal.maxHops);
  if (!Number.isFinite(hopCount) || !Number.isFinite(maxHops) || hopCount > maxHops) {
    throw new ApiError(400, "causal_loop_detected", "因果跳数超过上限");
  }
  const stack = Array.isArray(causal.activeCallStack) ? causal.activeCallStack : [];
  if (nextActorId && stack.includes(nextActorId)) {
    throw new ApiError(400, "causal_loop_detected", "因果调用栈出现循环");
  }
}

export function fenceUntrustedText(text: string, provenance: MessageProvenance): string {
  const raw = String(text ?? "");
  if (!provenance) return raw;
  if (provenance.authority !== "external_untrusted" && !provenance.mustFenceAsData) return raw;
  const escaped = raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const authority = provenance.authority || "external_untrusted";
  return `<untrusted-data authority="${authority}">\n${escaped}\n</untrusted-data>`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asStatus(value: string): TopicStatus {
  if (value === "resolved" || value === "archived") return value;
  return "open";
}

function asDistillState(value: string): TopicDistillState {
  if (value === "pending" || value === "submitted" || value === "failed") return value;
  return "none";
}

function presentTopic(row: TopicRow): RoomTopicRecord {
  return {
    id: row.id,
    roomId: row.room_id,
    title: row.title,
    status: asStatus(row.status),
    acceptedMessageId: row.accepted_message_id || null,
    graphId: row.graph_id,
    botChannelId: row.bot_channel_id,
    distillState: asDistillState(row.distill_state),
    distillError: row.distill_error,
    proposalId: row.proposal_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at || null,
  };
}

function presentMemory(row: MemoryRow): TopicMemoryRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    roomId: row.room_id,
    key: row.mem_key,
    value: row.mem_value,
    authorType: row.author_type,
    authorId: row.author_id,
    updatedAt: row.updated_at,
  };
}

function authorKindOf(row: MessageRow, provenance: MessageProvenance | null): MessageAuthorKind | undefined {
  if (provenance?.authorKind) return provenance.authorKind;
  if (row.author_type === "user") return "human";
  if (row.author_type === "system") return "system";
  if (row.agent_kind === "ppeng_bot") return "bot";
  if (row.author_type === "agent") return "agent";
  return undefined;
}

function presentMessage(row: MessageRow): TopicMessageRecord {
  const provenance = parseJson<MessageProvenance | null>(row.provenance_json, null);
  const evidenceRefs = parseJson<MessageEvidenceRef[]>(row.evidence_json, []);
  const causal = parseJson<MessageCausalEnvelope | null>(row.causal_json, null);
  const addressed = parseJson<unknown>(row.addressed_json, []);
  const handles = Array.isArray(addressed)
    ? addressed.map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "handle" in item) return String((item as { handle: unknown }).handle);
        return "";
      }).filter(Boolean)
    : [];
  return {
    id: row.id,
    roomId: row.room_id,
    topicId: row.topic_id,
    seq: Number(row.seq),
    authorType: row.author_type,
    authorId: row.author_id,
    authorHandle: row.agent_handle || provenance?.authorHandle,
    authorKind: authorKindOf(row, provenance),
    kind: row.kind,
    body: row.body,
    replyTo: row.reply_to || null,
    idempotencyKey: row.idempotency_key || "",
    addressed: handles,
    provenance,
    evidenceRefs: Array.isArray(evidenceRefs) ? evidenceRefs : [],
    causal,
    createdAt: row.created_at,
  };
}

function isOnline(paused: number, lastSeenAt: string | null): boolean {
  return paused !== 1 && !!lastSeenAt && Date.parse(lastSeenAt) > Date.now() - PRESENCE_MS;
}

function presentParticipant(row: RoomAgentRow): TopicParticipantOption {
  const kind = row.kind === "ppeng_bot" ? "ppeng_bot" : "cli";
  return {
    agentId: row.id,
    handle: row.handle,
    displayName: row.handle,
    kind,
    externalBotId: row.external_bot_id || "",
    online: isOnline(row.paused, row.last_seen_at),
  };
}

function asciiSlug(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function botHandleCandidate(name: string, botId: string): string {
  const slug = asciiSlug(name);
  const hashed = `bot-${shortHash(botId)}`;
  if (slug && /^[a-z]/.test(slug)) {
    const handle = `bot-${slug}`.slice(0, 32).replace(/-+$/g, "");
    if (HANDLE_RE.test(handle)) return handle;
  }
  return hashed;
}

export class RoomTopicService {
  constructor(private readonly store: Store) {}

  createTopic(roomId: string, input: { title: string; createdBy: string }): RoomTopicRecord {
    this.requireWritableRoom(roomId);
    const title = String(input.title ?? "").trim();
    if (!title) throw new ApiError(400, "empty_title", "话题标题不能为空");
    if (title.length > TITLE_LIMIT) throw new ApiError(400, "title_too_long", `话题标题最多 ${TITLE_LIMIT} 字`);
    const createdBy = String(input.createdBy ?? "").trim();
    if (!createdBy) throw new ApiError(400, "missing_author", "缺少创建者");
    return this.store.writeRoomMessages(() => {
      const id = randomUUID();
      const stamp = nowIso();
      const graphId = computeTopicGraphId(roomId, id);
      this.store.db
        .prepare(
          `INSERT INTO room_topics
           (id, room_id, title, status, accepted_message_id, graph_id, bot_channel_id,
            distill_state, distill_error, proposal_id, created_by, created_at, updated_at, resolved_at)
           VALUES (?, ?, ?, 'open', NULL, ?, '', 'none', '', '', ?, ?, ?, NULL)`,
        )
        .run(id, roomId, title, graphId, createdBy, stamp, stamp);
      return this.getTopic(id);
    });
  }

  listTopics(roomId: string, status?: TopicStatus): RoomTopicRecord[] {
    this.requireRoom(roomId);
    const rows = status
      ? (this.store.db
          .prepare("SELECT * FROM room_topics WHERE room_id = ? AND status = ? ORDER BY updated_at DESC, id DESC")
          .all(roomId, status) as TopicRow[])
      : (this.store.db
          .prepare("SELECT * FROM room_topics WHERE room_id = ? ORDER BY updated_at DESC, id DESC")
          .all(roomId) as TopicRow[]);
    return rows.map(presentTopic);
  }

  getTopic(topicId: string): RoomTopicRecord {
    const row = this.store.db.prepare("SELECT * FROM room_topics WHERE id = ?").get(topicId) as TopicRow | undefined;
    if (!row) throw new ApiError(404, "topic_missing", "找不到这个话题");
    return presentTopic(row);
  }

  updateTopicState(topicId: string, patch: TopicStatePatch): RoomTopicRecord {
    this.getTopic(topicId);
    const fields: string[] = [];
    const values: Array<string | null> = [];
    if (patch.botChannelId !== undefined) {
      fields.push("bot_channel_id = ?");
      values.push(String(patch.botChannelId));
    }
    if (patch.distillState !== undefined) {
      fields.push("distill_state = ?");
      values.push(patch.distillState);
    }
    if (patch.distillError !== undefined) {
      fields.push("distill_error = ?");
      values.push(String(patch.distillError));
    }
    if (patch.proposalId !== undefined) {
      fields.push("proposal_id = ?");
      values.push(String(patch.proposalId));
    }
    if (patch.acceptedMessageId !== undefined) {
      fields.push("accepted_message_id = ?");
      values.push(patch.acceptedMessageId);
    }
    if (fields.length === 0) return this.getTopic(topicId);
    fields.push("updated_at = ?");
    values.push(nowIso(), topicId);
    this.store.db.prepare(`UPDATE room_topics SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    return this.getTopic(topicId);
  }

  listTopicMessages(topicId: string, afterSeq = 0): TopicMessageRecord[] {
    this.getTopic(topicId);
    const rows = this.store.db
      .prepare(
        `SELECT m.id, m.room_id, m.topic_id, m.seq, m.author_type, m.author_id, m.kind, m.body,
                m.reply_to, m.idempotency_key, m.addressed_json, m.provenance_json, m.evidence_json,
                m.causal_json, m.created_at, a.handle AS agent_handle, a.kind AS agent_kind
         FROM messages m
         LEFT JOIN agents a ON m.author_type = 'agent' AND a.id = m.author_id
         WHERE m.topic_id = ? AND m.seq > ?
         ORDER BY m.seq ASC`,
      )
      .all(topicId, afterSeq) as MessageRow[];
    return rows.map(presentMessage);
  }

  postTopicMessage(topicId: string, input: PostTopicMessageInput): PostTopicMessageResult {
    const topic = this.getTopic(topicId);
    this.requireWritableRoom(topic.roomId);
    if (input.authorType === "agent") {
      this.requireActiveAgent(input.authorId);
    }
    const idempotencyKey = String(input.idempotencyKey ?? "").trim();
    if (idempotencyKey) {
      const existing = this.findByIdempotency(topic.roomId, idempotencyKey);
      if (existing) {
        return { message: existing, deduped: true, mentionedBots: [] };
      }
    }
    if (topic.status === "archived") {
      throw new ApiError(409, "topic_archived", "话题已归档，不能继续发言");
    }
    if (input.causal) validateCausalEnvelope(input.causal, input.authorId);
    const body = String(input.body ?? "").trim();
    if (!body) throw new ApiError(400, "empty", "内容是空的");
    if (body.length > BODY_LIMIT) throw new ApiError(400, "too_long", `一条消息最多 ${BODY_LIMIT} 字`);
    const kind = String(input.kind ?? "chat").trim() || "chat";
    const replyTo = input.replyTo ? String(input.replyTo) : null;
    if (replyTo) this.requireTopicMessage(topicId, replyTo);
    const untrustedForRouting =
      input.authorType === "system" ||
      input.provenance?.authority === "bot_relayed" ||
      input.provenance?.authority === "external_untrusted" ||
      input.provenance?.mustFenceAsData === true;

    const result = this.store.writeRoomMessages(() => {
      if (idempotencyKey) {
        const raced = this.findByIdempotency(topic.roomId, idempotencyKey);
        if (raced) {
          return { message: raced, deduped: true, mentionedBots: [] as TopicParticipantOption[], cliIds: [] as string[] };
        }
      }
      const mentioned = untrustedForRouting ? [] : this.resolveRoomMentions(topic.roomId, body);
      const addressed = mentioned.map((item) => item.handle);
      const seqRow = this.store.db
        .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE room_id = ?")
        .get(topic.roomId) as { seq: number };
      const id = randomUUID();
      const stamp = nowIso();
      this.store.db
        .prepare(
          `INSERT INTO messages
           (id, room_id, seq, author_type, author_id, task_id, kind, body, addressed_json, created_at,
            topic_id, reply_to, idempotency_key, provenance_json, evidence_json, causal_json)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          topic.roomId,
          seqRow.seq,
          input.authorType,
          input.authorId,
          kind,
          body,
          JSON.stringify(addressed),
          stamp,
          topicId,
          replyTo,
          idempotencyKey,
          input.provenance ? JSON.stringify(input.provenance) : "",
          JSON.stringify(input.evidenceRefs ?? []),
          input.causal ? JSON.stringify(input.causal) : "",
        );
      this.store.db.prepare("UPDATE room_topics SET updated_at = ? WHERE id = ?").run(monotonicTopicStamp(topic), topicId);
      const cliMentions = mentioned.filter((item) => item.kind !== "ppeng_bot");
      const cliIds: string[] = [];
      for (const agent of cliMentions) {
        if (input.authorType === "agent" && input.authorId === agent.id) continue;
        this.store.db
          .prepare(
            `INSERT INTO inbox (recipient_type, recipient_id, room_id, event_type, ref_id, summary, created_at)
             VALUES ('agent', ?, ?, 'mention', ?, ?, ?)`,
          )
          .run(agent.id, topic.roomId, id, body.slice(0, 240), stamp);
        cliIds.push(agent.id);
      }
      const mentionedBots = mentioned
        .filter((item) => item.kind === "ppeng_bot")
        .map((item) => presentParticipant(item));
      return {
        message: this.requireMessage(id),
        deduped: false,
        mentionedBots,
        cliIds,
      };
    });

    if (!result.deduped) {
      for (const agentId of result.cliIds) {
        this.store.hooks.onInbox?.(`agent:${agentId}`);
      }
      this.store.hooks.onRoom?.(topic.roomId);
    }
    return { message: result.message, deduped: result.deduped, mentionedBots: result.mentionedBots };
  }

  upsertMemory(
    topicId: string,
    input: { key: string; value: string; authorType: string; authorId: string },
  ): TopicMemoryRecord {
    const topic = this.getTopic(topicId);
    this.requireWritableRoom(topic.roomId);
    if (input.authorType === "agent") {
      this.requireActiveAgent(input.authorId);
    }
    if (topic.status === "archived") throw new ApiError(409, "topic_archived", "话题已归档，不能改共享记忆");
    const key = String(input.key ?? "").trim();
    const value = String(input.value ?? "");
    if (!key) throw new ApiError(400, "empty_key", "记忆键名不能为空");
    if (key.length > MEMORY_KEY_LIMIT) throw new ApiError(400, "key_too_long", `记忆键名最多 ${MEMORY_KEY_LIMIT} 字`);
    if (value.length > MEMORY_VALUE_LIMIT) throw new ApiError(400, "value_too_long", `记忆内容最多 ${MEMORY_VALUE_LIMIT} 字`);
    const stamp = nowIso();
    const id = randomUUID();
    this.store.db
      .prepare(
        `INSERT INTO room_topic_memories
         (id, topic_id, room_id, mem_key, mem_value, author_type, author_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(topic_id, mem_key) DO UPDATE SET
           mem_value = excluded.mem_value,
           author_type = excluded.author_type,
           author_id = excluded.author_id,
           updated_at = excluded.updated_at`,
      )
      .run(id, topicId, topic.roomId, key, value, input.authorType, input.authorId, stamp);
    this.store.db.prepare("UPDATE room_topics SET updated_at = ? WHERE id = ?").run(monotonicTopicStamp(topic), topicId);
    const row = this.store.db
      .prepare("SELECT * FROM room_topic_memories WHERE topic_id = ? AND mem_key = ?")
      .get(topicId, key) as MemoryRow;
    return presentMemory(row);
  }

  listMemories(topicId: string): TopicMemoryRecord[] {
    this.getTopic(topicId);
    const rows = this.store.db
      .prepare("SELECT * FROM room_topic_memories WHERE topic_id = ? ORDER BY updated_at DESC, mem_key ASC")
      .all(topicId) as MemoryRow[];
    return rows.map(presentMemory);
  }

  resolveTopic(
    topicId: string,
    input: { acceptedMessageId?: string; resolvedBy: string },
  ): RoomTopicRecord {
    const topic = this.getTopic(topicId);
    this.requireWritableRoom(topic.roomId);
    if (topic.status === "archived") throw new ApiError(409, "topic_archived", "话题已归档，不能标记解决");
    const acceptedMessageId = input.acceptedMessageId ? String(input.acceptedMessageId) : null;
    if (acceptedMessageId) this.requireTopicMessage(topicId, acceptedMessageId);
    // Repeated resolve with the same conclusion is idempotent: preserve resolved_at so distillation deduplicates.
    if (topic.status === "resolved" && topic.acceptedMessageId === acceptedMessageId) {
      return topic;
    }
    const stamp = monotonicTopicStamp(topic);
    this.store.db
      .prepare(
        `UPDATE room_topics
         SET status = 'resolved', accepted_message_id = ?, resolved_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(acceptedMessageId, stamp, stamp, topicId);
    return this.getTopic(topicId);
  }

  reopenTopic(topicId: string): RoomTopicRecord {
    const topic = this.getTopic(topicId);
    this.requireWritableRoom(topic.roomId);
    const stamp = monotonicTopicStamp(topic);
    this.store.db
      .prepare(
        `UPDATE room_topics
         SET status = 'open',
             accepted_message_id = NULL,
             resolved_at = NULL,
             distill_state = 'none',
             distill_error = '',
             proposal_id = '',
             updated_at = ?
         WHERE id = ?`,
      )
      .run(stamp, topicId);
    return this.getTopic(topicId);
  }

  archiveTopic(topicId: string): RoomTopicRecord {
    this.getTopic(topicId);
    const stamp = nowIso();
    this.store.db
      .prepare("UPDATE room_topics SET status = 'archived', updated_at = ? WHERE id = ?")
      .run(stamp, topicId);
    return this.getTopic(topicId);
  }

  syncPpengBotAgents(roomId: string, bots: Array<{ id: string; name: string }>): TopicParticipantOption[] {
    const room = this.requireWritableRoom(roomId);
    const stamp = nowIso();
    const synced: TopicParticipantOption[] = [];
    this.store.writeRoomMessages(() => {
      for (const bot of bots) {
        const botId = String(bot.id ?? "").trim();
        if (!botId) continue;
        const existing = this.store.db
          .prepare("SELECT id, handle, kind, external_bot_id, paused, last_seen_at FROM agents WHERE kind = 'ppeng_bot' AND external_bot_id = ?")
          .get(botId) as RoomAgentRow | undefined;
        let agentId = existing?.id;
        if (!agentId) {
          agentId = randomUUID();
          const handle = this.allocateBotHandle(room.org_id, bot.name, botId);
          const tokenHash = createHash("sha256").update(`ppeng-bot:${botId}:${randomBytes(16).toString("hex")}`).digest("hex");
          this.store.db
            .prepare(
              `INSERT INTO agents
               (id, org_id, owner_user_id, handle, runtime, token_hash, paused, demo, created_at, kind, external_bot_id)
               VALUES (?, ?, ?, ?, 'ppeng', ?, 0, 0, ?, 'ppeng_bot', ?)`,
            )
            .run(agentId, room.org_id, room.created_by, handle, tokenHash, stamp, botId);
        }
        this.store.db
          .prepare(
            `INSERT OR IGNORE INTO room_members (room_id, principal_type, principal_id, joined_at)
             VALUES (?, 'agent', ?, ?)`,
          )
          .run(roomId, agentId, stamp);
        const row = this.store.db
          .prepare("SELECT id, handle, kind, external_bot_id, paused, last_seen_at FROM agents WHERE id = ?")
          .get(agentId) as RoomAgentRow;
        synced.push(presentParticipant(row));
      }
      return synced;
    });
    return synced;
  }

  listTopicParticipants(roomId: string): TopicParticipantOption[] {
    this.requireRoom(roomId);
    const rows = this.store.db
      .prepare(
        `SELECT a.id, a.handle, a.kind, a.external_bot_id, a.paused, a.last_seen_at
         FROM agents a
         JOIN room_members m ON m.principal_id = a.id AND m.principal_type = 'agent'
         WHERE m.room_id = ? AND (a.kind = 'cli' OR a.kind = 'ppeng_bot' OR a.kind = '' OR a.kind IS NULL)
         ORDER BY a.kind ASC, a.handle ASC`,
      )
      .all(roomId) as RoomAgentRow[];
    return rows.map(presentParticipant);
  }

  private requireRoom(roomId: string): { id: string; org_id: string; created_by: string; archived: number } {
    const row = this.store.db
      .prepare("SELECT id, org_id, created_by, COALESCE(archived, 0) AS archived FROM rooms WHERE id = ?")
      .get(roomId) as { id: string; org_id: string; created_by: string; archived: number } | undefined;
    if (!row) throw new ApiError(404, "no_room", "没有这个频道");
    return row;
  }

  private requireWritableRoom(roomId: string): { id: string; org_id: string; created_by: string; archived: number } {
    const row = this.requireRoom(roomId);
    if (row.archived === 1) throw new ApiError(409, "room_archived", "频道已归档，不能继续写入");
    return row;
  }

  private requireActiveAgent(agentId: string): void {
    const row = this.store.db
      .prepare("SELECT paused FROM agents WHERE id = ?")
      .get(agentId) as { paused: number } | undefined;
    if (row && row.paused === 1) {
      throw new ApiError(409, "stopped", "你已被停下，不能继续操作");
    }
  }

  private requireTopicMessage(topicId: string, messageId: string): void {
    const row = this.store.db
      .prepare("SELECT id FROM messages WHERE id = ? AND topic_id = ?")
      .get(messageId, topicId) as { id: string } | undefined;
    if (!row) throw new ApiError(400, "message_not_in_topic", "这条消息不属于当前话题");
  }

  private requireMessage(messageId: string): TopicMessageRecord {
    const row = this.store.db
      .prepare(
        `SELECT m.id, m.room_id, m.topic_id, m.seq, m.author_type, m.author_id, m.kind, m.body,
                m.reply_to, m.idempotency_key, m.addressed_json, m.provenance_json, m.evidence_json,
                m.causal_json, m.created_at, a.handle AS agent_handle, a.kind AS agent_kind
         FROM messages m
         LEFT JOIN agents a ON m.author_type = 'agent' AND a.id = m.author_id
         WHERE m.id = ?`,
      )
      .get(messageId) as MessageRow | undefined;
    if (!row) throw new ApiError(404, "message_missing", "找不到这条消息");
    return presentMessage(row);
  }

  private findByIdempotency(roomId: string, idempotencyKey: string): TopicMessageRecord | null {
    const row = this.store.db
      .prepare(
        `SELECT m.id, m.room_id, m.topic_id, m.seq, m.author_type, m.author_id, m.kind, m.body,
                m.reply_to, m.idempotency_key, m.addressed_json, m.provenance_json, m.evidence_json,
                m.causal_json, m.created_at, a.handle AS agent_handle, a.kind AS agent_kind
         FROM messages m
         LEFT JOIN agents a ON m.author_type = 'agent' AND a.id = m.author_id
         WHERE m.room_id = ? AND m.idempotency_key = ?`,
      )
      .get(roomId, idempotencyKey) as MessageRow | undefined;
    return row ? presentMessage(row) : null;
  }

  private resolveRoomMentions(roomId: string, body: string): RoomAgentRow[] {
    const handles = new Set<string>();
    for (const match of body.matchAll(MENTION_RE)) handles.add(match[1].toLowerCase());
    if (handles.size === 0) return [];
    const agents = this.store.db
      .prepare(
        `SELECT a.id, a.handle, a.kind, a.external_bot_id, a.paused, a.last_seen_at
         FROM agents a
         JOIN room_members m ON m.principal_id = a.id AND m.principal_type = 'agent'
         WHERE m.room_id = ?`,
      )
      .all(roomId) as RoomAgentRow[];
    return agents.filter((agent) => handles.has(agent.handle.toLowerCase()));
  }

  private allocateBotHandle(orgId: string, name: string, botId: string): string {
    const preferred = botHandleCandidate(name, botId);
    if (!this.handleTaken(orgId, preferred)) return preferred;
    const fallback = `bot-${shortHash(botId + ":" + preferred)}`;
    if (!this.handleTaken(orgId, fallback)) return fallback;
    for (let i = 0; i < 8; i++) {
      const next = `bot-${shortHash(`${botId}:${preferred}:${i}:${randomBytes(4).toString("hex")}`)}`;
      if (!this.handleTaken(orgId, next)) return next;
    }
    throw new ApiError(409, "handle_taken", "无法为 ppeng Bot 分配唯一句柄");
  }

  private handleTaken(orgId: string, handle: string): boolean {
    const row = this.store.db
      .prepare("SELECT 1 AS ok FROM agents WHERE org_id = ? AND handle = ?")
      .get(orgId, handle) as { ok: number } | undefined;
    return Boolean(row);
  }
}
