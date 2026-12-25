import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { openDatabase } from "./server/db.ts";
import { TopicDistillService, distillIdempotencyKey } from "./server/topic-distill.ts";
import type {
  DistillCgClient,
  DistillEakbClient,
  DistillTopicPort,
} from "./server/topic-distill.ts";
import type { CgNodeView, RoomTopicRecord, TopicMessageRecord } from "./three-system-types.ts";

function message(id: string, body: string, patch: Partial<TopicMessageRecord> = {}): TopicMessageRecord {
  return {
    id,
    roomId: "r1",
    topicId: "t1",
    seq: 1,
    authorType: "user",
    authorId: "u1",
    kind: "chat",
    body,
    replyTo: null,
    idempotencyKey: "",
    addressed: [],
    provenance: null,
    evidenceRefs: [],
    causal: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    ...patch,
  };
}

function setup(topicPatch: Partial<RoomTopicRecord> = {}) {
  const db = openDatabase(":memory:");
  const topic: RoomTopicRecord = {
    id: "t1",
    roomId: "r1",
    title: "缓存方案",
    status: "resolved",
    acceptedMessageId: "m1",
    graphId: "chan_abc",
    botChannelId: "",
    distillState: "none",
    distillError: "",
    proposalId: "",
    createdBy: "u1",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    resolvedAt: "2026-12-25T01:00:00.000Z",
    ...topicPatch,
  };
  const messages: TopicMessageRecord[] = [
    message("m1", "采用写穿缓存", {
      evidenceRefs: [
        { kind: "url", ref: "https://example.test/adr" },
        { kind: "url", ref: "https://example.test/adr" },
      ],
    }),
  ];
  const receipts = new Map<string, { body: string; kind?: string; authorType: string }>();
  const topics: DistillTopicPort = {
    getTopic: () => ({ ...topic }),
    updateTopicState: (_id, patch) => Object.assign(topic, patch),
    listTopicMessages: () => messages,
    listMemories: () => [
      {
        id: "mem1",
        topicId: "t1",
        roomId: "r1",
        key: "owner",
        value: "平台组",
        authorType: "user",
        authorId: "u1",
        updatedAt: "2026-12-25T00:00:00.000Z",
      },
    ],
    postTopicMessage: (_id, input) => {
      receipts.set(input.idempotencyKey, input);
    },
  };

  const added: Array<Parameters<DistillCgClient["addNode"]>[1]> = [];
  const nodes: CgNodeView[] = [];
  const cgState = { down: false };
  const up = () => {
    if (cgState.down) throw new Error("cg offline");
  };
  const cg: DistillCgClient = {
    ensureGraph: async () => (up(), true),
    addNode: async (_graphId, input) => {
      up();
      added.push(input);
      const node = { id: `n${added.length}`, kind: input.kind, content: input.content };
      nodes.push(node);
      return node;
    },
    exportKnowledgeBundle: async (graphId) => (up(), { graphId, nodeCount: nodes.length, nodes: [...nodes] }),
  };

  const submitted: Array<Parameters<DistillEakbClient["submitProposal"]>[0]> = [];
  const eakbState = { down: false };
  const eakb: DistillEakbClient = {
    submitProposal: async (input) => {
      if (eakbState.down) throw new Error("eakb offline");
      submitted.push(input);
      return {
        deduped: false,
        proposal: {
          id: `p${submitted.length}`,
          corpusId: "corp-main",
          title: input.title,
          status: "pending",
          authorityTier: input.authorityTier,
          content: input.content,
          evidenceRefs: input.evidenceRefs,
        },
      };
    },
  };

  const clock = { now: new Date("2026-12-25T02:00:00.000Z") };
  const service = new TopicDistillService({ db, topics, cg, eakb, now: () => clock.now, baseDelayMs: 1000 });
  const rows = () =>
    db.prepare("SELECT * FROM room_topic_distill_queue ORDER BY created_at, id").all() as Array<
      Record<string, string | number>
    >;
  const advance = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { db, topic, messages, receipts, added, nodes, submitted, cgState, eakbState, service, rows, advance };
}

test("happy path: human_pinned CG decision, L2 knowledge PR, topic receipt", async () => {
  const s = setup();
  const result = await s.service.enqueueTopicDistill("t1");

  assert.equal(result.distillState, "submitted");
  assert.equal(result.proposalId, "p1");
  assert.equal(s.added.length, 1);
  assert.deepEqual(s.added[0], {
    kind: "decision",
    content: "采用写穿缓存",
    authority: "human_pinned",
    tier: "stable_frame",
    metadata: { topicId: "t1", messageId: "m1" },
  });

  const pr = s.submitted[0]!;
  assert.equal(pr.authorityTier, "l2_agent_draft");
  assert.equal(pr.sourceGraphId, "chan_abc");
  assert.equal(pr.sourceChannelId, "opc:r1:t1");
  assert.equal(
    pr.idempotencyKey,
    createHash("sha256").update(`opc-topic:t1:${s.topic.resolvedAt}:m1`).digest("hex"),
  );
  assert.ok(pr.content.startsWith("## 已采纳核心结论"));
  assert.match(pr.content, /## 共享记忆[\s\S]*owner[\s\S]*平台组/);
  assert.match(pr.content, /## 活跃上下文节点/);
  assert.deepEqual(
    pr.evidenceRefs.map((ref) => `${ref.kind}:${ref.ref}`),
    ["im_event:m1", "url:https://example.test/adr", "cg_node:n1"],
  );

  const queueId = String(s.rows()[0]!.id);
  assert.equal(s.rows()[0]!.status, "submitted");
  assert.equal(s.rows()[0]!.proposal_id, "p1");
  const receipt = s.receipts.get(`kb-pr-receipt:${queueId}`);
  assert.equal(receipt?.kind, "kb_pr_submitted");
  assert.equal(receipt?.authorType, "system");
  s.db.close();
});

test("accepted conclusion leads the PR even when CG already has other nodes", async () => {
  const s = setup();
  s.nodes.push(
    { id: "old", kind: "fact", content: "历史事实" },
    { id: "gone", kind: "fact", content: "已撤回事实", status: "retracted" },
  );
  await s.service.enqueueTopicDistill("t1");

  const content = s.submitted[0]!.content;
  assert.ok(content.startsWith("## 已采纳核心结论\n\n> 采用写穿缓存"));
  assert.match(content, /历史事实/);
  assert.doesNotMatch(content, /已撤回事实/);
  s.db.close();
});

test("without acceptedMessageId the latest human non-question message is pinned", async () => {
  const s = setup({ acceptedMessageId: null });
  s.messages.push(
    message("m2", "最终按写穿执行"),
    message("m3", "还有问题吗？", { kind: "question" }),
    message("m4", "Bot 的总结", {
      authorType: "agent",
      provenance: { authority: "bot_relayed", authorKind: "bot", authorId: "b1" },
    }),
  );
  await s.service.enqueueTopicDistill("t1");

  assert.equal(s.added[0]!.content, "最终按写穿执行");
  assert.equal(
    s.submitted[0]!.idempotencyKey,
    distillIdempotencyKey(s.topic),
  );
  s.db.close();
});

test("CG down: falls back to topic messages and shared memories", async () => {
  const s = setup();
  s.cgState.down = true;
  const result = await s.service.enqueueTopicDistill("t1");

  assert.equal(result.distillState, "submitted");
  const content = s.submitted[0]!.content;
  assert.ok(content.startsWith("## 已采纳核心结论\n\n> 采用写穿缓存"));
  assert.match(content, /平台组/);
  assert.match(content, /## 话题讨论摘录[\s\S]*采用写穿缓存/);
  s.db.close();
});

test("EAKB down: backs off, never throws, recovers via tick()", async () => {
  const s = setup();
  s.eakbState.down = true;
  const result = await s.service.enqueueTopicDistill("t1");

  assert.equal(result.distillState, "failed");
  assert.match(result.distillError, /eakb offline/);
  assert.equal(s.rows()[0]!.status, "pending");
  assert.equal(s.rows()[0]!.attempts, 1);
  assert.equal(s.rows()[0]!.next_retry_at, "2026-12-25T02:00:01.000Z");

  s.eakbState.down = false;
  assert.equal(await s.service.tick(), 0);
  s.advance(1000);
  assert.equal(await s.service.tick(), 1);
  assert.equal(s.topic.distillState, "submitted");
  assert.equal(s.topic.distillError, "");
  assert.equal(s.added.length, 1, "retry must not duplicate the CG decision node");
  s.db.close();
});

test("gives up after 5 attempts and retryTopic() revives it", async () => {
  const s = setup();
  s.eakbState.down = true;
  await s.service.enqueueTopicDistill("t1");
  for (let i = 0; i < 4; i++) {
    s.advance(60_000);
    await s.service.tick();
  }
  assert.equal(s.rows()[0]!.status, "failed");
  assert.equal(s.rows()[0]!.attempts, 5);
  s.advance(60_000);
  assert.equal(await s.service.tick(), 0);

  s.eakbState.down = false;
  const result = await s.service.retryTopic("t1");
  assert.equal(result.distillState, "submitted");
  assert.equal(s.rows().length, 1);
  s.db.close();
});

test("double-click submits exactly once", async () => {
  const s = setup();
  await Promise.all([s.service.enqueueTopicDistill("t1"), s.service.enqueueTopicDistill("t1")]);
  s.topic.distillState = "none";
  const again = await s.service.enqueueTopicDistill("t1");

  assert.equal(s.submitted.length, 1);
  assert.equal(s.rows().length, 1);
  assert.equal(again.distillState, "submitted");
  assert.equal(again.proposalId, "p1");
  s.db.close();
});

test("reopen with a new accepted message creates a fresh proposal", async () => {
  const s = setup();
  await s.service.enqueueTopicDistill("t1");
  s.messages.push(message("m2", "改为旁路缓存"));
  s.topic.acceptedMessageId = "m2";
  const result = await s.service.enqueueTopicDistill("t1");

  assert.equal(result.proposalId, "p2");
  assert.notEqual(s.submitted[0]!.idempotencyKey, s.submitted[1]!.idempotencyKey);
  assert.match(s.submitted[1]!.content, /> 改为旁路缓存/);
  s.db.close();
});

test("stale queue rows are superseded, not submitted", async () => {
  const s = setup();
  s.eakbState.down = true;
  await s.service.enqueueTopicDistill("t1");
  s.eakbState.down = false;

  s.topic.status = "open";
  s.advance(60_000);
  await s.service.tick();
  assert.equal(s.submitted.length, 0);
  assert.equal(s.rows()[0]!.status, "superseded");

  s.topic.status = "resolved";
  await s.service.enqueueTopicDistill("t1");
  assert.equal(s.submitted.length, 1);
  assert.equal(s.rows()[0]!.status, "submitted");
  s.db.close();
});

test("receipt failure does not undo a submitted proposal", async () => {
  const s = setup();
  const service = new TopicDistillService({
    db: s.db,
    topics: {
      getTopic: () => ({ ...s.topic }),
      updateTopicState: (_id, patch) => Object.assign(s.topic, patch),
      listTopicMessages: () => s.messages,
      listMemories: () => [],
      postTopicMessage: () => {
        throw new Error("archived");
      },
    },
    cg: { ensureGraph: async () => false, addNode: async () => Promise.reject(new Error("x")), exportKnowledgeBundle: async () => Promise.reject(new Error("x")) },
    eakb: {
      submitProposal: async (input) => ({
        deduped: true,
        proposal: { id: "p9", corpusId: "c", title: input.title, status: "pending", authorityTier: input.authorityTier, content: input.content, evidenceRefs: [] },
      }),
    },
  });
  const result = await service.enqueueTopicDistill("t1");
  assert.equal(result.distillState, "submitted");
  assert.equal(result.proposalId, "p9");
  s.db.close();
});

test("mirrorMessageToContextGraph mirrors only proposals, artifacts and bot replies, fail-open", async () => {
  const s = setup();
  await s.service.mirrorMessageToContextGraph(s.topic, message("a", "闲聊"));
  await s.service.mirrorMessageToContextGraph(s.topic, message("b", "事实", { kind: "fact_proposal" }));
  await s.service.mirrorMessageToContextGraph(s.topic, message("c", "产物", { kind: "artifact_ref" }));
  await s.service.mirrorMessageToContextGraph(
    s.topic,
    message("d", "Bot 回复", { provenance: { authority: "bot_relayed", authorKind: "bot", authorId: "b1" } }),
  );
  assert.deepEqual(s.added.map((node) => [node.kind, node.authority]), [
    ["fact", "agent_proposal"],
    ["artifact", "agent_proposal"],
    ["observation", "agent_proposal"],
  ]);

  s.cgState.down = true;
  await s.service.mirrorMessageToContextGraph(s.topic, message("e", "事实", { kind: "fact_proposal" }));
  s.db.close();
});
