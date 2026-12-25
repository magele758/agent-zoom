import type { Context, Hono } from "hono";
import { z } from "zod";
import type {
  BotDispatchResult,
  MessageCausalEnvelope,
  MessageEvidenceRef,
  MessageProvenance,
  RoomTopicRecord,
  ServiceProbeStatus,
  ThreeSystemHealthView,
  TopicStatus,
} from "../three-system-types.ts";
import { ApiError, type Principal, type Store } from "./logic.ts";
import { RoomTopicService } from "./room-topics.ts";
import {
  ContextGraphClient,
  EakbClient,
  EakbClientError,
  readThreeSystemConfig,
  type ThreeSystemConfig,
} from "./three-system-clients.ts";
import {
  TopicBotDispatcher,
  type PpengThreadClient,
} from "./topic-bot-dispatcher.ts";
import { TopicDistillService } from "./topic-distill.ts";

const BASE = "/api/opc/three-system";

const createTopicSchema = z.object({
  title: z.string().trim().min(1, "话题标题不能为空").max(120, "话题标题最多 120 字"),
});

const evidenceRefSchema = z.object({
  kind: z.enum(["im_event", "eakb_span", "cg_node", "file", "url"]),
  ref: z.string().trim().min(1).max(512),
  excerpt: z.string().max(1000).optional(),
  digest: z.string().max(256).optional(),
});

const causalSchema = z.object({
  causalRootId: z.string().trim().min(1).max(128),
  hopCount: z.number().int().min(0).max(32),
  maxHops: z.number().int().min(1).max(32),
  activeCallStack: z.array(z.string().min(1).max(128)).max(32),
});

const postMessageSchema = z.object({
  body: z.string().trim().min(1, "内容是空的").max(8000, "一条消息最多 8000 字"),
  kind: z
    .enum([
      "chat",
      "question",
      "decision",
      "fact_proposal",
      "artifact_ref",
      "progress",
      "direction",
      "blocked",
      "review",
    ])
    .optional(),
  replyTo: z.string().trim().min(1).max(128).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
  evidenceRefs: z.array(evidenceRefSchema).max(32).optional(),
  causal: causalSchema.optional(),
});

const upsertMemorySchema = z.object({
  key: z.string().trim().min(1, "记忆键名不能为空").max(80, "记忆键名最多 80 字"),
  value: z.string().max(4000, "记忆内容最多 4000 字"),
});

const resolveTopicSchema = z.object({
  acceptedMessageId: z.string().trim().min(1).max(128).optional(),
});

const addCgNodeSchema = z.object({
  kind: z.enum(["decision", "fact", "constraint", "observation", "artifact"]),
  content: z.string().trim().min(1, "节点内容不能为空").max(8000),
  resourceKey: z.string().trim().min(1).max(200).optional(),
});

const reviewProposalSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  reviewNote: z.string().max(1000).optional(),
  allowOverrideL0: z.boolean().optional(),
});

const searchEakbSchema = z.object({
  query: z.string().trim().min(1, "请输入检索关键词").max(500),
  corpusId: z.string().trim().min(1).max(128).optional(),
  topK: z.number().int().min(1).max(30).optional(),
});

export interface ThreeSystemRoutesOptions {
  user: (c: Context) => Principal & { type: "user" };
  member: (c: Context) => Principal;
  config?: ThreeSystemConfig;
  cg?: ContextGraphClient;
  eakb?: EakbClient;
  botClient?: PpengThreadClient;
  topics?: RoomTopicService;
  botDispatcher?: TopicBotDispatcher;
  distill?: TopicDistillService;
  ppengBaseUrl?: string;
  ppengToken?: string;
  allowRemotePpeng?: boolean;
}

export interface ThreeSystemHandle {
  config: ThreeSystemConfig;
  cg: ContextGraphClient;
  eakb: EakbClient;
  topics: RoomTopicService;
  botDispatcher: TopicBotDispatcher;
  distill: TopicDistillService;
}

async function parseJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown = {};
  const text = await c.req.text();
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ApiError(400, "invalid_input", first?.message || "请求参数无效");
  }
  return parsed.data;
}

function requireRoomMember(store: Store, principal: Principal, roomId: string): void {
  const room = store.db.prepare("SELECT id FROM rooms WHERE id = ?").get(roomId) as { id: string } | undefined;
  if (!room) throw new ApiError(404, "no_room", "没有这个频道");
  const row = store.db
    .prepare("SELECT 1 AS ok FROM room_members WHERE room_id = ? AND principal_type = ? AND principal_id = ?")
    .get(roomId, principal.type, principal.id) as { ok: number } | undefined;
  if (!row) throw new ApiError(403, "not_member", "你不是这个频道的成员");
}

function asTopicStatus(raw: string | undefined): TopicStatus | undefined {
  if (!raw || raw === "all") return undefined;
  if (raw === "open" || raw === "resolved" || raw === "archived") return raw;
  throw new ApiError(400, "invalid_status", "话题状态参数无效");
}

function sanitizeUpstreamMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim().slice(0, 300);
  return fallback;
}

function deriveProvenance(principal: Principal): MessageProvenance {
  if (principal.type === "user") {
    return {
      authority: "human_direct",
      authorKind: "human",
      authorId: principal.id,
      authorHandle: principal.name,
    };
  }
  return {
    authority: "agent_worker",
    authorKind: "agent",
    authorId: principal.id,
    authorHandle: principal.handle,
  };
}

export function addThreeSystemRoutes(
  app: Hono,
  store: Store,
  options: ThreeSystemRoutesOptions,
): ThreeSystemHandle {
  const config = options.config ?? readThreeSystemConfig();
  const cg = options.cg ?? new ContextGraphClient(config);
  const eakb = options.eakb ?? new EakbClient(config);
  const topics = options.topics ?? new RoomTopicService(store);
  const distill =
    options.distill ??
    new TopicDistillService({
      db: store.db,
      topics,
      cg,
      eakb,
      corpusId: config.defaultCorpusId,
    });
  const botDispatcher =
    options.botDispatcher ??
    new TopicBotDispatcher({
      topics,
      client: options.botClient,
      ppengBaseUrl: options.ppengBaseUrl ?? process.env.PPENG_BASE_URL,
      ppengToken: options.ppengToken ?? process.env.PPENG_TOKEN,
      allowRemote: options.allowRemotePpeng ?? process.env.PPENG_ALLOW_REMOTE === "1",
      onBotReply: async (topic: RoomTopicRecord, reply) => {
        if (config.enabled) {
          await distill.mirrorMessageToContextGraph(topic, reply);
        }
      },
    });

  const requireHuman = (c: Context) => {
    const principal = options.member(c);
    const localUser = options.user(c);
    if (principal.type !== "user" || principal.id !== localUser.id) {
      throw new ApiError(401, "auth", "仅允许本机人工会话执行此操作");
    }
    return localUser;
  };

  // 1. Live three-system health probe (human session)
  app.get(`${BASE}/health`, async (c) => {
    requireHuman(c);
    const [cgProbe, rawEakbProbe, ppengProbe] = await Promise.all([
      cg.health(),
      eakb.health(),
      botDispatcher.probeHealth(),
    ]);
    const eakbHasKey = Boolean(config.eakbSubmitApiKey.trim() || config.eakbReviewApiKey.trim());
    const eakbProbe: ServiceProbeStatus =
      rawEakbProbe.configured && !eakbHasKey
        ? { ...rawEakbProbe, configured: false, detail: "缺少 EAKB_API_KEY" }
        : rawEakbProbe;
    const zoomProbe: ServiceProbeStatus = {
      configured: true,
      reachable: true,
      endpointHost: "127.0.0.1",
      detail: "OPC OS Zoom 本机就绪",
    };
    const health: ThreeSystemHealthView = {
      enabled: config.enabled,
      autoDistillOnResolve: config.autoDistillOnResolve,
      defaultCorpusId: config.defaultCorpusId,
      zoom: zoomProbe,
      contextGraph: cgProbe,
      eakb: eakbProbe,
      ppengBots: ppengProbe,
    };
    return c.json(health);
  });

  // 2. List room topics & mixed participants (CLI + ppeng_bot)
  app.get(`${BASE}/rooms/:roomId/topics`, (c) => {
    const principal = options.member(c);
    const roomId = c.req.param("roomId");
    requireRoomMember(store, principal, roomId);
    const status = asTopicStatus(c.req.query("status"));
    return c.json({
      topics: topics.listTopics(roomId, status),
      participants: topics.listTopicParticipants(roomId),
    });
  });

  // 3. Create a room topic (human session)
  app.post(`${BASE}/rooms/:roomId/topics`, async (c) => {
    const user = requireHuman(c);
    const roomId = c.req.param("roomId");
    requireRoomMember(store, user, roomId);
    const body = await parseJsonBody(c, createTopicSchema);
    const topic = topics.createTopic(roomId, { title: body.title, createdBy: user.id });
    if (config.enabled && topic.graphId) {
      // Best-effort ensure topic graph exists in Context Graph v0.3.
      void cg.ensureGraph(topic.graphId, topic.title).catch(() => {});
    }
    return c.json({ topic }, 201);
  });

  // 4. Sync ppeng-agent-core (:37070) bots into room participants (human session, fail-open)
  app.post(`${BASE}/rooms/:roomId/sync-bots`, async (c) => {
    const user = requireHuman(c);
    const roomId = c.req.param("roomId");
    requireRoomMember(store, user, roomId);
    const result = await botDispatcher.syncRoomBots(roomId);
    return c.json(result);
  });

  // 5. Get topic detail (messages + shared memories + room participants)
  app.get(`${BASE}/topics/:topicId`, (c) => {
    const principal = options.member(c);
    const topicId = c.req.param("topicId");
    const topic = topics.getTopic(topicId);
    requireRoomMember(store, principal, topic.roomId);
    const afterSeqRaw = Number(c.req.query("afterSeq") ?? 0);
    const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw > 0 ? Math.trunc(afterSeqRaw) : 0;
    return c.json({
      topic,
      messages: topics.listTopicMessages(topicId, afterSeq),
      memories: topics.listMemories(topicId),
      participants: topics.listTopicParticipants(topic.roomId),
    });
  });

  // 6. Post a message in topic (CLI agent or human; mirrors to CG; triggers @Bot turns for human posts)
  app.post(`${BASE}/topics/:topicId/messages`, async (c) => {
    const principal = options.member(c);
    if (principal.type === "agent" && principal.paused) {
      throw new ApiError(409, "stopped", "你已被停下，不能继续发言");
    }
    const topicId = c.req.param("topicId");
    const topic = topics.getTopic(topicId);
    requireRoomMember(store, principal, topic.roomId);
    const body = await parseJsonBody(c, postMessageSchema);
    const provenance = deriveProvenance(principal);

    const posted = topics.postTopicMessage(topicId, {
      authorType: principal.type === "user" ? "user" : "agent",
      authorId: principal.id,
      body: body.body,
      kind: body.kind ?? "chat",
      replyTo: body.replyTo ?? null,
      idempotencyKey: body.idempotencyKey,
      provenance,
      evidenceRefs: (body.evidenceRefs ?? []) as MessageEvidenceRef[],
      causal: (body.causal ?? null) as MessageCausalEnvelope | null,
    });

    if (!posted.deduped && config.enabled) {
      await distill.mirrorMessageToContextGraph(topic, posted.message);
    }

    let botDispatches: BotDispatchResult[] | undefined;
    if (
      principal.type === "user" &&
      posted.mentionedBots.length > 0 &&
      config.enabled
    ) {
      botDispatches = await botDispatcher.dispatchForMessage({
        topicId,
        message: posted.message,
        mentionedBots: posted.mentionedBots,
      });
    }

    return c.json(
      {
        message: posted.message,
        ...(botDispatches ? { botDispatches } : {}),
      },
      posted.deduped ? 200 : 201,
    );
  });

  // 7. Upsert shared topic memory (human or room member agent)
  app.put(`${BASE}/topics/:topicId/memories`, async (c) => {
    const principal = options.member(c);
    if (principal.type === "agent" && principal.paused) {
      throw new ApiError(409, "stopped", "你已被停下，不能修改共享记忆");
    }
    const topicId = c.req.param("topicId");
    const topic = topics.getTopic(topicId);
    requireRoomMember(store, principal, topic.roomId);
    const body = await parseJsonBody(c, upsertMemorySchema);
    const memory = topics.upsertMemory(topicId, {
      key: body.key,
      value: body.value,
      authorType: principal.type === "user" ? "user" : "agent",
      authorId: principal.id,
    });
    return c.json({ memory });
  });

  // 8. Resolve topic & trigger auto-distillation to CG + EAKB (human session)
  app.post(`${BASE}/topics/:topicId/resolve`, async (c) => {
    const user = requireHuman(c);
    const topicId = c.req.param("topicId");
    const existing = topics.getTopic(topicId);
    requireRoomMember(store, user, existing.roomId);
    const body = await parseJsonBody(c, resolveTopicSchema);
    let topic = topics.resolveTopic(topicId, {
      acceptedMessageId: body.acceptedMessageId,
      resolvedBy: user.id,
    });
    if (config.enabled && config.autoDistillOnResolve) {
      topic = await distill.enqueueTopicDistill(topicId);
    }
    return c.json({
      topic,
      ...(topic.proposalId ? { proposalId: topic.proposalId } : {}),
      ...(topic.distillError ? { distillError: topic.distillError } : {}),
    });
  });

  // 9. Reopen a resolved/archived topic (human session)
  app.post(`${BASE}/topics/:topicId/reopen`, (c) => {
    const user = requireHuman(c);
    const topicId = c.req.param("topicId");
    const existing = topics.getTopic(topicId);
    requireRoomMember(store, user, existing.roomId);
    const topic = topics.reopenTopic(topicId);
    return c.json({ topic });
  });

  // 10. Retry distillation for a resolved topic (human session)
  app.post(`${BASE}/topics/:topicId/distill/retry`, async (c) => {
    const user = requireHuman(c);
    const topicId = c.req.param("topicId");
    const existing = topics.getTopic(topicId);
    requireRoomMember(store, user, existing.roomId);
    if (existing.status === "open") {
      throw new ApiError(409, "topic_not_resolved", "请先将话题标记为已解决，再触发蒸馏");
    }
    const topic = await distill.retryTopic(topicId);
    return c.json({
      topic,
      ...(topic.proposalId ? { proposalId: topic.proposalId } : {}),
      ...(topic.distillError ? { distillError: topic.distillError } : {}),
    });
  });

  // 11. Context Graph v0.3 proxy (list nodes — fail-open)
  app.get(`${BASE}/cg/graphs/:graphId/nodes`, async (c) => {
    requireHuman(c);
    const graphId = c.req.param("graphId");
    try {
      const nodes = await cg.listNodes(graphId);
      return c.json({ graphId, nodes });
    } catch (error) {
      return c.json({
        graphId,
        nodes: [],
        error: sanitizeUpstreamMessage(error, "Context Graph 暂不可达"),
      });
    }
  });

  // 12. Context Graph v0.3 proxy (add human-pinned node)
  app.post(`${BASE}/cg/graphs/:graphId/nodes`, async (c) => {
    const user = requireHuman(c);
    const graphId = c.req.param("graphId");
    const body = await parseJsonBody(c, addCgNodeSchema);
    try {
      await cg.ensureGraph(graphId);
      const node = await cg.addNode(graphId, {
        kind: body.kind,
        content: body.content,
        resourceKey: body.resourceKey,
        authority: "human_pinned",
        tier: "stable_frame",
        metadata: { authorId: user.id, source: "opc_zoom" },
      });
      return c.json({ node }, 201);
    } catch (error) {
      return c.json(
        {
          error: "cg_error",
          code: "cg_error",
          message: sanitizeUpstreamMessage(error, "写入 Context Graph 节点失败"),
        },
        502,
      );
    }
  });

  // 13. Context Graph v0.3 proxy (export knowledge bundle)
  app.post(`${BASE}/cg/graphs/:graphId/bundle`, async (c) => {
    requireHuman(c);
    const graphId = c.req.param("graphId");
    try {
      const bundle = await cg.exportKnowledgeBundle(graphId);
      return c.json({ bundle });
    } catch (error) {
      return c.json(
        {
          error: "cg_error",
          code: "cg_error",
          message: sanitizeUpstreamMessage(error, "导出上下文图知识包失败"),
        },
        502,
      );
    }
  });

  // 14. EAKB Knowledge PR list (human session, fail-open)
  app.get(`${BASE}/eakb/proposals`, async (c) => {
    requireHuman(c);
    const rawStatus = c.req.query("status")?.trim();
    const status = rawStatus && rawStatus !== "all" ? rawStatus : undefined;
    try {
      const proposals = await eakb.listProposals(status);
      return c.json({ proposals });
    } catch (error) {
      return c.json({
        proposals: [],
        error: sanitizeUpstreamMessage(error, "EAKB 知识提案服务暂不可达"),
      });
    }
  });

  // 15. EAKB Knowledge PR review (human session ONLY; preserves HTTP 409 l0_override_required)
  app.post(`${BASE}/eakb/proposals/:id/review`, async (c) => {
    requireHuman(c);
    const proposalId = c.req.param("id");
    const body = await parseJsonBody(c, reviewProposalSchema);
    try {
      const proposal = await eakb.reviewProposal(proposalId, {
        decision: body.decision,
        reviewNote: body.reviewNote,
        allowOverrideL0: body.allowOverrideL0,
      });
      return c.json({ proposal });
    } catch (error) {
      if (error instanceof EakbClientError) {
        const status = [400, 401, 403, 404, 409, 422, 502, 504].includes(error.status)
          ? error.status
          : 502;
        return c.json(
          { error: error.code, code: error.code, message: error.message },
          status as 400,
        );
      }
      return c.json(
        {
          error: "eakb_error",
          code: "eakb_error",
          message: sanitizeUpstreamMessage(error, "评审 EAKB 提案失败"),
        },
        502,
      );
    }
  });

  // 16. EAKB hybrid search (authenticated member or human, fail-open)
  app.post(`${BASE}/eakb/search`, async (c) => {
    options.member(c);
    const body = await parseJsonBody(c, searchEakbSchema);
    try {
      const hits = await eakb.searchHybrid(body.query, body.corpusId, body.topK);
      return c.json({ hits });
    } catch (error) {
      return c.json({
        hits: [],
        error: sanitizeUpstreamMessage(error, "EAKB 混合检索暂不可达"),
      });
    }
  });

  return { config, cg, eakb, topics, botDispatcher, distill };
}
