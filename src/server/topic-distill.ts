/**
 * Distills a resolved room topic into Context Graph v0.3 (human_pinned decision)
 * and an EAKB Knowledge PR, backed by the `room_topic_distill_queue` retry table.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type {
  CgBundleView,
  CgNodeView,
  EakbProposalView,
  MessageEvidenceRef,
  RoomTopicRecord,
  TopicMemoryRecord,
  TopicMessageRecord,
} from "../three-system-types.ts";
import { fenceUntrustedText } from "./room-topics.ts";

export interface DistillCgClient {
  ensureGraph(graphId: string, title?: string): Promise<boolean>;
  addNode(
    graphId: string,
    input: {
      kind: string;
      content: string;
      authority?: string;
      tier?: string;
      resourceKey?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<CgNodeView>;
  exportKnowledgeBundle(graphId: string): Promise<CgBundleView>;
}

export interface DistillEakbClient {
  submitProposal(input: {
    corpusId?: string;
    title: string;
    content: string;
    authorityTier: "l2_agent_draft";
    evidenceRefs: MessageEvidenceRef[];
    sourceGraphId?: string;
    sourceChannelId?: string;
    idempotencyKey: string;
  }): Promise<{ proposal: EakbProposalView; deduped: boolean }>;
}

export interface DistillTopicPort {
  getTopic(topicId: string): RoomTopicRecord;
  updateTopicState(
    topicId: string,
    patch: Partial<Pick<RoomTopicRecord, "distillState" | "distillError" | "proposalId">>,
  ): unknown;
  listTopicMessages(topicId: string): TopicMessageRecord[];
  listMemories(topicId: string): TopicMemoryRecord[];
  postTopicMessage(
    topicId: string,
    input: { authorType: "system"; authorId: string; body: string; kind: string; idempotencyKey: string },
  ): unknown;
}

export interface TopicDistillOptions {
  db: DatabaseSync;
  topics: DistillTopicPort;
  cg: DistillCgClient;
  eakb: DistillEakbClient;
  corpusId?: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  now?: () => Date;
}

interface QueueRow {
  id: string;
  topic_id: string;
  idempotency_key: string;
  status: "pending" | "submitted" | "failed" | "superseded";
  attempts: number;
  proposal_id: string;
}

const MAX_EXCERPT_MESSAGES = 30;
const MAX_EXCERPT_CHARS = 1000;

export function distillIdempotencyKey(topic: RoomTopicRecord): string {
  const revision = `${topic.resolvedAt || "resolved"}:${topic.acceptedMessageId || "auto"}`;
  return createHash("sha256").update(`opc-topic:${topic.id}:${revision}`).digest("hex");
}

/** Blockquote so that message text can never forge a section heading in the PR. */
function quote(text: string): string {
  return text.split(/\r\n|\r|\n/).map((line) => `> ${line}`).join("\n");
}

function isHuman(message: TopicMessageRecord): boolean {
  return message.provenance ? message.provenance.authority === "human_direct" : message.authorType === "user";
}

function findConclusion(topic: RoomTopicRecord, messages: TopicMessageRecord[]): TopicMessageRecord | undefined {
  return (
    messages.find((message) => message.id === topic.acceptedMessageId) ??
    messages.findLast((message) => isHuman(message) && message.kind !== "question")
  );
}

export class TopicDistillService {
  private readonly options: TopicDistillOptions;
  private readonly inflight = new Map<string, Promise<void>>();
  /** Queue items whose CG decision node is already written, so retries don't duplicate it. */
  private readonly pinned = new Set<string>();

  constructor(options: TopicDistillOptions) {
    this.options = options;
  }

  /** Fail-open copy of proposals, artifacts and relayed bot replies into the topic graph. */
  async mirrorMessageToContextGraph(topic: RoomTopicRecord, message: TopicMessageRecord): Promise<void> {
    const kind =
      message.kind === "fact_proposal"
        ? "fact"
        : message.kind === "artifact_ref"
          ? "artifact"
          : message.provenance?.authority === "bot_relayed"
            ? "observation"
            : null;
    if (!kind || !topic.graphId) return;
    try {
      await this.options.cg.ensureGraph(topic.graphId, topic.title);
      await this.options.cg.addNode(topic.graphId, {
        kind,
        content: message.body,
        authority: "agent_proposal",
        tier: "working_subgraph",
        metadata: { topicId: topic.id, messageId: message.id },
      });
    } catch {
      // Mirroring is best effort; the message itself is already stored in the topic.
    }
  }

  /** Never throws for CG/EAKB failures. Callers that need an instant response may skip awaiting. */
  async enqueueTopicDistill(topicId: string): Promise<RoomTopicRecord> {
    const { db, topics } = this.options;
    const topic = topics.getTopic(topicId);
    if (topic.status === "open") return topic;

    const key = distillIdempotencyKey(topic);
    const now = this.timestamp();
    // An older resolution that never got through must not be submitted alongside this one.
    db.prepare(
      `UPDATE room_topic_distill_queue SET status = 'superseded', updated_at = ?
       WHERE topic_id = ? AND idempotency_key != ? AND status != 'submitted'`,
    ).run(now, topicId, key);
    db.prepare(
      `INSERT INTO room_topic_distill_queue
         (id, topic_id, room_id, idempotency_key, next_retry_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    ).run(randomUUID(), topicId, topic.roomId, key, now, now, now);
    const row = db
      .prepare("SELECT * FROM room_topic_distill_queue WHERE idempotency_key = ?")
      .get(key) as unknown as QueueRow;

    if (row.status === "submitted") {
      topics.updateTopicState(topicId, {
        distillState: "submitted",
        distillError: "",
        proposalId: row.proposal_id,
      });
      return topics.getTopic(topicId);
    }
    if (row.status !== "pending") this.reset(row.id);
    topics.updateTopicState(topicId, { distillState: "pending", distillError: "" });
    await this.processQueueItem(row.id);
    return topics.getTopic(topicId);
  }

  async retryTopic(topicId: string): Promise<RoomTopicRecord> {
    const topic = this.options.topics.getTopic(topicId);
    const row = this.options.db
      .prepare("SELECT id, status FROM room_topic_distill_queue WHERE idempotency_key = ?")
      .get(distillIdempotencyKey(topic)) as unknown as Pick<QueueRow, "id" | "status"> | undefined;
    if (row && row.status !== "submitted") this.reset(row.id);
    return this.enqueueTopicDistill(topicId);
  }

  /** Retries due items; returns how many were attempted. */
  async tick(): Promise<number> {
    const due = this.options.db
      .prepare(
        `SELECT id FROM room_topic_distill_queue
         WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at`,
      )
      .all(this.timestamp()) as unknown as Array<{ id: string }>;
    for (const row of due) await this.processQueueItem(row.id);
    return due.length;
  }

  /** Single-flight per queue item so a double click and the timer cannot both submit. */
  processQueueItem(queueId: string): Promise<void> {
    let running = this.inflight.get(queueId);
    if (!running) {
      running = this.process(queueId).finally(() => this.inflight.delete(queueId));
      this.inflight.set(queueId, running);
    }
    return running;
  }

  private async process(queueId: string): Promise<void> {
    const row = this.options.db
      .prepare("SELECT * FROM room_topic_distill_queue WHERE id = ?")
      .get(queueId) as unknown as QueueRow | undefined;
    if (!row || row.status !== "pending") return;
    try {
      const topic = this.options.topics.getTopic(row.topic_id);
      if (!this.isCurrent(topic, row)) {
        this.setStatus(queueId, "superseded");
        return;
      }
      await this.submit(topic, row);
    } catch (error) {
      this.recordFailure(row, error instanceof Error ? error.message : String(error));
    }
  }

  private async submit(topic: RoomTopicRecord, row: QueueRow): Promise<void> {
    const { topics, cg, eakb, corpusId } = this.options;
    const messages = topics.listTopicMessages(topic.id);
    const conclusion = findConclusion(topic, messages);

    let nodes: CgNodeView[] = [];
    if (topic.graphId) {
      try {
        await cg.ensureGraph(topic.graphId, topic.title);
        if (conclusion && !this.pinned.has(row.id)) {
          await cg.addNode(topic.graphId, {
            kind: "decision",
            content: conclusion.body,
            authority: "human_pinned",
            tier: "stable_frame",
            metadata: { topicId: topic.id, messageId: conclusion.id },
          });
          this.pinned.add(row.id);
        }
        const bundle = await cg.exportKnowledgeBundle(topic.graphId);
        nodes = bundle.nodes.filter((node) => node.status !== "superseded" && node.status !== "retracted");
      } catch {
        // CG unreachable: the PR is built from topic messages and shared memories below.
      }
    }

    const refs: MessageEvidenceRef[] = [
      ...(conclusion ? [{ kind: "im_event" as const, ref: conclusion.id }, ...conclusion.evidenceRefs] : []),
      ...messages.flatMap((message) => message.evidenceRefs),
      ...nodes.map((node) => ({ kind: "cg_node" as const, ref: node.id })),
    ];
    const evidenceRefs = [...new Map(refs.map((ref) => [`${ref.kind}:${ref.ref}`, ref])).values()];

    const { proposal } = await eakb.submitProposal({
      corpusId,
      title: `[话题结论] ${topic.title}`,
      content: this.render(topic, conclusion, messages, nodes, evidenceRefs),
      authorityTier: "l2_agent_draft",
      evidenceRefs,
      sourceGraphId: topic.graphId || undefined,
      sourceChannelId: `opc:${topic.roomId}:${topic.id}`,
      idempotencyKey: row.idempotency_key,
    });

    this.options.db
      .prepare(
        `UPDATE room_topic_distill_queue
         SET status = 'submitted', proposal_id = ?, last_error = '', updated_at = ? WHERE id = ?`,
      )
      .run(proposal.id, this.timestamp(), row.id);
    // The topic may have been reopened or re-resolved while EAKB was answering.
    if (!this.isCurrent(topics.getTopic(topic.id), row)) return;
    topics.updateTopicState(topic.id, { distillState: "submitted", distillError: "", proposalId: proposal.id });
    try {
      await topics.postTopicMessage(topic.id, {
        authorType: "system",
        authorId: "opc-distill",
        kind: "kb_pr_submitted",
        body: `已提交知识提案 ${proposal.id}（L2 草稿），等待负责人评审。`,
        idempotencyKey: `kb-pr-receipt:${row.id}`,
      });
    } catch {
      // The proposal is already in EAKB; a missing receipt (e.g. archived topic) must not resubmit it.
    }
  }

  private render(
    topic: RoomTopicRecord,
    conclusion: TopicMessageRecord | undefined,
    messages: TopicMessageRecord[],
    nodes: CgNodeView[],
    evidenceRefs: MessageEvidenceRef[],
  ): string {
    const memories = this.options.topics.listMemories(topic.id);
    const sections = [
      "## 已采纳核心结论",
      conclusion ? quote(conclusion.body) : "（本话题没有人工结论消息）",
      "## 共享记忆",
      memories.map((memory) => `- **${memory.key}**\n${quote(memory.value)}`).join("\n") || "（无）",
      "## 活跃上下文节点",
      nodes.map((node) => `- [${node.kind}] ${node.id}\n${quote(node.content)}`).join("\n") || "（无）",
    ];
    if (nodes.length === 0) {
      const excerpt = messages
        .filter((message) => message.kind !== "kb_pr_submitted")
        .slice(-MAX_EXCERPT_MESSAGES)
        .map((message) => {
          const author = message.provenance?.authority ?? message.authorType;
          const sliced = message.body.slice(0, MAX_EXCERPT_CHARS);
          const safeText = message.provenance ? fenceUntrustedText(sliced, message.provenance) : sliced;
          return `- ${author} · ${message.id}\n${quote(safeText)}`;
        });
      sections.push("## 话题讨论摘录", excerpt.join("\n") || "（无）");
    }
    sections.push("## 证据引用", evidenceRefs.map((ref) => `- ${ref.kind}: ${ref.ref}`).join("\n") || "（无）");
    return sections.join("\n\n");
  }

  private recordFailure(row: QueueRow, reason: string): void {
    const { db, topics, maxAttempts = 5, baseDelayMs = 5000 } = this.options;
    const attempts = Number(row.attempts) + 1;
    const nextRetryAt = new Date(this.now().getTime() + baseDelayMs * 2 ** (attempts - 1)).toISOString();
    try {
      db.prepare(
        `UPDATE room_topic_distill_queue
         SET status = ?, attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ?`,
      ).run(attempts >= maxAttempts ? "failed" : "pending", attempts, reason, nextRetryAt, this.timestamp(), row.id);
      if (this.isCurrent(topics.getTopic(row.topic_id), row)) {
        topics.updateTopicState(row.topic_id, { distillState: "failed", distillError: reason });
      }
    } catch (error) {
      console.error("[topic-distill] failed to record failure", row.id, error);
    }
  }

  /** Archived topics still count: they were resolved, only a reopen invalidates the item. */
  private isCurrent(topic: RoomTopicRecord, row: QueueRow): boolean {
    return topic.status !== "open" && distillIdempotencyKey(topic) === row.idempotency_key;
  }

  private reset(queueId: string): void {
    const now = this.timestamp();
    this.options.db
      .prepare(
        `UPDATE room_topic_distill_queue
         SET status = 'pending', attempts = 0, next_retry_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(now, now, queueId);
  }

  private setStatus(queueId: string, status: QueueRow["status"]): void {
    this.options.db
      .prepare("UPDATE room_topic_distill_queue SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, this.timestamp(), queueId);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}
