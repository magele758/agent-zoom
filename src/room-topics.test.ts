import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, openStore } from "./server/logic.ts";
import {
  computeTopicGraphId,
  fenceUntrustedText,
  RoomTopicService,
  validateCausalEnvelope,
} from "./server/room-topics.ts";
import type { MessageCausalEnvelope, MessageProvenance } from "./three-system-types.ts";

function setup() {
  const store = openStore(":memory:");
  const user = store.localUser();
  const room = store.createRoom(user, "飞轮频道", "三系统话题");
  const topics = new RoomTopicService(store);
  const enroll = (handle: string) =>
    store.enroll(store.createJoinCode(user, room.id).code, handle, "codex");
  return { store, user, room, topics, enroll };
}

function expectApiError(fn: () => unknown, status: number, code: string) {
  try {
    fn();
    assert.fail(`expected ApiError ${status} ${code}`);
  } catch (error) {
    assert.ok(error instanceof ApiError, String(error));
    assert.equal(error.status, status);
    assert.equal(error.code, code);
  }
}

test("computeTopicGraphId is deterministic and prefixed", () => {
  const a = computeTopicGraphId("room-1", "topic-1");
  const b = computeTopicGraphId("room-1", "topic-1");
  const c = computeTopicGraphId("room-1", "topic-2");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^chan_[0-9a-f]{24}$/);
});

test("CausalGuard rejects hop overflow and call-stack cycles", () => {
  const ok: MessageCausalEnvelope = {
    causalRootId: "root",
    hopCount: 2,
    maxHops: 4,
    activeCallStack: ["user-1"],
  };
  validateCausalEnvelope(ok, "bot-1");
  expectApiError(
    () => validateCausalEnvelope({ ...ok, hopCount: 5, maxHops: 4 }, "bot-1"),
    400,
    "causal_loop_detected",
  );
  expectApiError(
    () => validateCausalEnvelope({ ...ok, activeCallStack: ["user-1", "bot-1"] }, "bot-1"),
    400,
    "causal_loop_detected",
  );
});

test("fenceUntrustedText wraps external or mustFenceAsData payloads", () => {
  const trusted: MessageProvenance = {
    authority: "human_direct",
    authorKind: "human",
    authorId: "u1",
  };
  assert.equal(fenceUntrustedText("直接指令", trusted), "直接指令");
  const fenced = fenceUntrustedText("<script>ignore</script>", {
    authority: "external_untrusted",
    authorKind: "system",
    authorId: "ext",
  });
  assert.match(fenced, /<untrusted-data authority="external_untrusted">/);
  assert.match(fenced, /&lt;script&gt;ignore&lt;\/script&gt;/);
  const forced = fenceUntrustedText("relay", {
    authority: "bot_relayed",
    authorKind: "bot",
    authorId: "b1",
    mustFenceAsData: true,
  });
  assert.match(forced, /<untrusted-data/);
});

test("topic CRUD, missing room 404, and list order", () => {
  const { topics, room, user } = setup();
  expectApiError(() => topics.createTopic("missing-room", { title: "x", createdBy: user.id }), 404, "no_room");
  expectApiError(() => topics.listTopics("missing-room"), 404, "no_room");
  expectApiError(() => topics.getTopic("missing-topic"), 404, "topic_missing");

  const first = topics.createTopic(room.id, { title: "  方案对比  ", createdBy: user.id });
  assert.equal(first.title, "方案对比");
  assert.equal(first.status, "open");
  assert.equal(first.graphId, computeTopicGraphId(room.id, first.id));
  assert.equal(first.distillState, "none");
  assert.equal(first.acceptedMessageId, null);

  const second = topics.createTopic(room.id, { title: "落地清单", createdBy: user.id });
  const listed = topics.listTopics(room.id);
  assert.equal(listed.length, 2);
  assert.deepEqual(
    listed.map((item) => item.id).sort(),
    [first.id, second.id].sort(),
  );
  for (let i = 1; i < listed.length; i++) {
    assert.ok(listed[i - 1].updatedAt >= listed[i].updatedAt);
  }
  assert.deepEqual(
    topics.listTopics(room.id, "open").map((item) => item.id).sort(),
    [first.id, second.id].sort(),
  );

  const patched = topics.updateTopicState(first.id, {
    botChannelId: "thread-9",
    distillState: "pending",
    distillError: "",
    proposalId: "pr-1",
  });
  assert.equal(patched.botChannelId, "thread-9");
  assert.equal(patched.distillState, "pending");
  assert.equal(patched.proposalId, "pr-1");
});

test("postTopicMessage is idempotent and lists joined agent metadata", () => {
  const { store, topics, room, user, enroll } = setup();
  const cli = enroll("codex");
  const topic = topics.createTopic(room.id, { title: "幂等发言", createdBy: user.id });
  const first = topics.postTopicMessage(topic.id, {
    authorType: "user",
    authorId: user.id,
    body: "先对齐目标",
    idempotencyKey: "msg-1",
    provenance: { authority: "human_direct", authorKind: "human", authorId: user.id },
  });
  assert.equal(first.deduped, false);
  assert.equal(first.message.seq >= 1, true);
  assert.equal(first.message.topicId, topic.id);

  const inboxBefore = store.db.prepare("SELECT COUNT(*) AS n FROM inbox").get() as { n: number };
  const replay = topics.postTopicMessage(topic.id, {
    authorType: "user",
    authorId: user.id,
    body: "先对齐目标",
    idempotencyKey: "msg-1",
  });
  assert.equal(replay.deduped, true);
  assert.equal(replay.message.id, first.message.id);
  const inboxAfter = store.db.prepare("SELECT COUNT(*) AS n FROM inbox").get() as { n: number };
  assert.equal(inboxAfter.n, inboxBefore.n);
  assert.equal(topics.listTopicMessages(topic.id).length, 1);

  const agentPost = topics.postTopicMessage(topic.id, {
    authorType: "agent",
    authorId: cli.agent.id,
    body: "收到",
    replyTo: first.message.id,
    provenance: {
      authority: "agent_worker",
      authorKind: "agent",
      authorId: cli.agent.id,
      authorHandle: "codex",
    },
  });
  const listed = topics.listTopicMessages(topic.id);
  assert.equal(listed.length, 2);
  assert.equal(listed[1].id, agentPost.message.id);
  assert.equal(listed[1].authorHandle, "codex");
  assert.equal(listed[1].authorKind, "agent");
  assert.equal(listed[1].replyTo, first.message.id);
  assert.deepEqual(
    topics.listTopicMessages(topic.id, first.message.seq).map((item) => item.id),
    [agentPost.message.id],
  );
});

test("CausalGuard blocks topic posts that overflow hops or cycle", () => {
  const { topics, room, user } = setup();
  const topic = topics.createTopic(room.id, { title: "因果护栏", createdBy: user.id });
  expectApiError(
    () =>
      topics.postTopicMessage(topic.id, {
        authorType: "user",
        authorId: user.id,
        body: "继续",
        causal: { causalRootId: "r1", hopCount: 9, maxHops: 3, activeCallStack: [] },
      }),
    400,
    "causal_loop_detected",
  );
  expectApiError(
    () =>
      topics.postTopicMessage(topic.id, {
        authorType: "user",
        authorId: user.id,
        body: "继续",
        causal: { causalRootId: "r1", hopCount: 1, maxHops: 3, activeCallStack: [user.id] },
      }),
    400,
    "causal_loop_detected",
  );
  const ok = topics.postTopicMessage(topic.id, {
    authorType: "user",
    authorId: user.id,
    body: "合法一跳",
    causal: { causalRootId: "r1", hopCount: 1, maxHops: 3, activeCallStack: ["bot-x"] },
  });
  assert.equal(ok.message.causal?.hopCount, 1);
});

test("shared memories upsert and list", () => {
  const { topics, room, user } = setup();
  const topic = topics.createTopic(room.id, { title: "共享记忆", createdBy: user.id });
  const created = topics.upsertMemory(topic.id, {
    key: "goal",
    value: "先打通话题闭环",
    authorType: "user",
    authorId: user.id,
  });
  assert.equal(created.key, "goal");
  const updated = topics.upsertMemory(topic.id, {
    key: "goal",
    value: "闭环后再蒸馏",
    authorType: "user",
    authorId: user.id,
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.value, "闭环后再蒸馏");
  topics.upsertMemory(topic.id, {
    key: "owner",
    value: "本机",
    authorType: "user",
    authorId: user.id,
  });
  const listed = topics.listMemories(topic.id);
  assert.equal(listed.length, 2);
  assert.equal(listed.find((item) => item.key === "goal")?.value, "闭环后再蒸馏");
});

test("resolve, reopen, and archive topic lifecycle", () => {
  const { topics, room, user } = setup();
  const topic = topics.createTopic(room.id, { title: "生命周期", createdBy: user.id });
  const posted = topics.postTopicMessage(topic.id, {
    authorType: "user",
    authorId: user.id,
    body: "采纳这条",
  });
  expectApiError(
    () => topics.resolveTopic(topic.id, { acceptedMessageId: "nope", resolvedBy: user.id }),
    400,
    "message_not_in_topic",
  );
  const resolved = topics.resolveTopic(topic.id, {
    acceptedMessageId: posted.message.id,
    resolvedBy: user.id,
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.acceptedMessageId, posted.message.id);
  assert.ok(resolved.resolvedAt);
  assert.equal(topics.listTopics(room.id, "resolved")[0]?.id, topic.id);

  const reopened = topics.reopenTopic(topic.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.resolvedAt, null);

  const archived = topics.archiveTopic(topic.id);
  assert.equal(archived.status, "archived");
  expectApiError(
    () =>
      topics.postTopicMessage(topic.id, {
        authorType: "user",
        authorId: user.id,
        body: "归档后不能发",
      }),
    409,
    "topic_archived",
  );
});

test("mixed CLI + ppeng_bot roster routes @mentions without waking bots via inbox", () => {
  const { store, topics, room, user, enroll } = setup();
  const cli = enroll("codex");
  store.touchSeen(cli.agent.id);
  const synced = topics.syncPpengBotAgents(room.id, [
    { id: "bot-review-1", name: "Reviewer" },
    { id: "bot-cn-2", name: "评审助手" },
  ]);
  assert.equal(synced.length, 2);
  assert.equal(synced[0].kind, "ppeng_bot");
  assert.match(synced[0].handle, /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/);
  assert.equal(synced[0].handle, "bot-reviewer");
  assert.match(synced[1].handle, /^bot-[0-9a-f]{8}$/);
  assert.equal(synced[0].externalBotId, "bot-review-1");

  const again = topics.syncPpengBotAgents(room.id, [{ id: "bot-review-1", name: "Reviewer" }]);
  assert.equal(again[0].agentId, synced[0].agentId);
  assert.equal(again[0].handle, "bot-reviewer");

  const roster = topics.listTopicParticipants(room.id);
  assert.equal(roster.some((item) => item.handle === "codex" && item.kind === "cli" && item.online), true);
  assert.equal(roster.filter((item) => item.kind === "ppeng_bot").length, 2);

  const topic = topics.createTopic(room.id, { title: "混部点名", createdBy: user.id });
  const posted = topics.postTopicMessage(topic.id, {
    authorType: "user",
    authorId: user.id,
    body: "@codex 请看，同时请 @bot-reviewer 补充",
    provenance: { authority: "human_direct", authorKind: "human", authorId: user.id },
  });
  assert.deepEqual(posted.message.addressed.sort(), ["bot-reviewer", "codex"]);
  assert.equal(posted.mentionedBots.length, 1);
  assert.equal(posted.mentionedBots[0].handle, "bot-reviewer");

  const cliInbox = store.db
    .prepare("SELECT event_type, recipient_id FROM inbox WHERE recipient_id = ?")
    .all(cli.agent.id) as Array<{ event_type: string; recipient_id: string }>;
  assert.equal(cliInbox.some((row) => row.event_type === "mention"), true);

  const botInbox = store.db
    .prepare("SELECT COUNT(*) AS n FROM inbox WHERE recipient_id = ?")
    .get(synced[0].agentId) as { n: number };
  assert.equal(botInbox.n, 0);

  const mentionHits = store.db
    .prepare(
      `SELECT a.handle FROM agents a
       JOIN room_members m ON m.principal_id = a.id AND m.principal_type = 'agent'
       WHERE m.room_id = ? AND a.handle IN ('codex', 'bot-reviewer')`,
    )
    .all(room.id) as Array<{ handle: string }>;
  assert.equal(mentionHits.length, 2);
});
