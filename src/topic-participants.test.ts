import assert from "node:assert/strict";
import test from "node:test";
import type { TopicParticipantOption } from "./three-system-types.ts";
import {
  DEFAULT_COLLAPSED_PARTICIPANT_LIMIT,
  PARTICIPANT_KIND_FILTERS,
  buildTopicParticipantsView,
  compareTopicParticipants,
  countTopicParticipants,
  extractRecentParticipantHandles,
  matchParticipantScore,
  matchesParticipant,
  normalizeParticipantHandle,
  normalizeParticipantKindFilter,
  normalizeParticipantQuery,
  participantKindLabel,
  resolveCollapsedLimit,
  sortTopicParticipants,
  type RecentParticipantMessage,
} from "../web/src/topic-participants.ts";

function makeParticipant(
  overrides: Partial<TopicParticipantOption> & Pick<TopicParticipantOption, "handle">,
): TopicParticipantOption {
  const kind = overrides.kind ?? "ppeng_bot";
  return {
    agentId: overrides.agentId ?? `agent-${overrides.handle}`,
    handle: overrides.handle,
    displayName: overrides.displayName ?? overrides.handle,
    kind,
    externalBotId: overrides.externalBotId ?? (kind === "ppeng_bot" ? `ext-${overrides.handle}` : ""),
    online: overrides.online ?? false,
  };
}

function makeLargeRoster(): TopicParticipantOption[] {
  const cli: TopicParticipantOption[] = [
    makeParticipant({ handle: "codex", displayName: "Codex CLI", kind: "cli", online: false }),
    makeParticipant({ handle: "claude", displayName: "Claude Code", kind: "cli", online: true }),
    makeParticipant({ handle: "agy", displayName: "Antigravity", kind: "cli", online: true }),
  ];
  const bots: TopicParticipantOption[] = [];
  for (let i = 1; i <= 52; i += 1) {
    bots.push(
      makeParticipant({
        handle: `bot-${i}`,
        displayName: i === 25 ? "代码审查助手" : `Bot ${i}`,
        kind: "ppeng_bot",
        externalBotId: i === 25 ? "ppeng-code-reviewer" : `ppeng-bot-${i}`,
        online: i === 10 || i === 2,
      }),
    );
  }
  // Intentionally interleave unsorted bots + cli
  return [...bots.reverse(), ...cli];
}

test("normalization helpers handle @ prefixes, whitespace, CJK, and invalid inputs", () => {
  assert.equal(normalizeParticipantHandle(" @Bot-QA "), "bot-qa");
  assert.equal(normalizeParticipantHandle("@@@Claude"), "claude");
  assert.equal(normalizeParticipantHandle(""), "");
  assert.equal(normalizeParticipantHandle(null), "");

  assert.equal(normalizeParticipantQuery("  @Bot-QA   @Review "), "bot-qa review");
  assert.equal(normalizeParticipantQuery("@"), "");
  assert.equal(normalizeParticipantQuery("   @@@   "), "");
  assert.equal(normalizeParticipantQuery("代码\u3000审查"), "代码 审查");
  assert.equal(normalizeParticipantQuery("foo@bar"), "foo@bar");
  assert.equal(normalizeParticipantQuery(undefined), "");

  assert.equal(normalizeParticipantKindFilter("cli"), "cli");
  assert.equal(normalizeParticipantKindFilter("ppeng_bot"), "ppeng_bot");
  assert.equal(normalizeParticipantKindFilter("all"), "all");
  assert.equal(normalizeParticipantKindFilter("unknown"), "all");
  assert.equal(normalizeParticipantKindFilter(null), "all");

  assert.equal(participantKindLabel("cli"), "CLI");
  assert.equal(participantKindLabel("ppeng_bot"), "Bot");
  assert.deepEqual(
    PARTICIPANT_KIND_FILTERS.map((item) => item.value),
    ["all", "cli", "ppeng_bot"],
  );
});

test("resolveCollapsedLimit clamps and defaults safely", () => {
  assert.equal(resolveCollapsedLimit(undefined), DEFAULT_COLLAPSED_PARTICIPANT_LIMIT);
  assert.equal(resolveCollapsedLimit(Number.NaN), DEFAULT_COLLAPSED_PARTICIPANT_LIMIT);
  assert.equal(resolveCollapsedLimit(12), 12);
  assert.equal(resolveCollapsedLimit(5.9), 5);
  assert.equal(resolveCollapsedLimit(0), 0);
  assert.equal(resolveCollapsedLimit(-3), 0);
  assert.equal(resolveCollapsedLimit(Number.NEGATIVE_INFINITY), 0);
  assert.equal(resolveCollapsedLimit(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
});

test("sortTopicParticipants orders online first, CLI before Bot, and natural numeric handle asc without mutating input", () => {
  const input = [
    makeParticipant({ handle: "bot-10", kind: "ppeng_bot", online: false }),
    makeParticipant({ handle: "bot-2", kind: "ppeng_bot", online: false }),
    makeParticipant({ handle: "codex", kind: "cli", online: false }),
    makeParticipant({ handle: "bot-online-b", kind: "ppeng_bot", online: true }),
    makeParticipant({ handle: "claude", kind: "cli", online: true }),
    makeParticipant({ handle: "agy", kind: "cli", online: true }),
    makeParticipant({ handle: "bot-online-a", kind: "ppeng_bot", online: true }),
  ];
  const snapshot = input.map((item) => item.handle);

  const sorted = sortTopicParticipants(input);
  assert.notEqual(sorted, input);
  assert.deepEqual(input.map((item) => item.handle), snapshot);
  assert.deepEqual(
    sorted.map((item) => item.handle),
    [
      "agy",
      "claude",
      "bot-online-a",
      "bot-online-b",
      "codex",
      "bot-2",
      "bot-10",
    ],
  );
});

test("compareTopicParticipants breaks ties deterministically on case, displayName, and agentId", () => {
  const a = makeParticipant({ agentId: "id-2", handle: "Alpha", displayName: "Alpha B" });
  const b = makeParticipant({ agentId: "id-1", handle: "alpha", displayName: "Alpha A" });
  const c = makeParticipant({ agentId: "id-0", handle: "alpha", displayName: "Alpha A" });

  assert.ok(compareTopicParticipants(a, b) < 0); // "Alpha" < "alpha" in raw UTF-16 tie-break
  assert.ok(compareTopicParticipants(c, b) < 0); // "id-0" < "id-1"
  assert.equal(compareTopicParticipants(b, b), 0);
});

test("extractRecentParticipantHandles orders handles by latest seq and boosts active members to front", () => {
  const messages: RecentParticipantMessage[] = [
    {
      seq: 1,
      authorHandle: "owner",
      provenance: null,
      addressed: ["bot-12", "claude"],
    },
    {
      seq: 3,
      authorHandle: "@Bot-25",
      provenance: {
        authority: "bot_relayed",
        authorKind: "bot",
        authorId: "agent-bot-25",
        authorHandle: "bot-25",
      },
      addressed: ["bot-40"],
    },
    {
      seq: 2,
      authorHandle: undefined,
      provenance: {
        authority: "agent_worker",
        authorKind: "agent",
        authorId: "agent-codex",
        authorHandle: "Codex",
      },
      addressed: ["bot-25", ""],
    },
  ];

  const recent = extractRecentParticipantHandles(messages);
  assert.deepEqual(recent, ["bot-25", "bot-40", "codex", "owner", "bot-12", "claude"]);

  const roster = makeLargeRoster();
  const view = buildTopicParticipantsView(roster, { recentHandles: recent });
  assert.deepEqual(
    view.visible.slice(0, 6).map((item) => item.handle),
    ["bot-25", "bot-40", "codex", "bot-12", "claude", "agy"],
  );
  // Remaining visible slots follow standard priority (online bots bot-2, bot-10)
  assert.deepEqual(
    view.visible.slice(6, 8).map((item) => item.handle),
    ["bot-2", "bot-10"],
  );
});

test("50+ Bot roster defaults to compact collapsed view and expands/collapses cleanly", () => {
  const roster = makeLargeRoster();
  assert.equal(roster.length, 55);

  const collapsed = buildTopicParticipantsView(roster);
  assert.equal(collapsed.totalCount, 55);
  assert.equal(collapsed.matchedCount, 55);
  assert.deepEqual(collapsed.counts, { all: 55, cli: 3, ppeng_bot: 52, online: 4 });
  assert.deepEqual(collapsed.queryCounts, { all: 55, cli: 3, ppeng_bot: 52, online: 4 });
  assert.equal(collapsed.collapsedLimit, DEFAULT_COLLAPSED_PARTICIPANT_LIMIT);
  assert.equal(collapsed.visible.length, 8);
  assert.equal(collapsed.hiddenCount, 47);
  assert.equal(collapsed.isCollapsed, true);
  assert.equal(collapsed.canToggleCollapse, true);
  assert.equal(collapsed.hasActiveFilter, false);
  assert.equal(collapsed.emptyReason, null);
  assert.deepEqual(
    collapsed.visible.map((item) => item.handle),
    ["agy", "claude", "bot-2", "bot-10", "codex", "bot-1", "bot-3", "bot-4"],
  );

  const expanded = buildTopicParticipantsView(roster, { expanded: true });
  assert.equal(expanded.visible.length, 55);
  assert.equal(expanded.hiddenCount, 0);
  assert.equal(expanded.isCollapsed, false);
  assert.equal(expanded.canToggleCollapse, true);
});

test("kind filter slices CLI vs Bot while preserving overall counts and collapse state", () => {
  const roster = makeLargeRoster();

  const cliView = buildTopicParticipantsView(roster, { kind: "cli" });
  assert.deepEqual(cliView.counts, { all: 55, cli: 3, ppeng_bot: 52, online: 4 });
  assert.equal(cliView.matchedCount, 3);
  assert.equal(cliView.visible.length, 3);
  assert.equal(cliView.hiddenCount, 0);
  assert.equal(cliView.isCollapsed, false);
  assert.equal(cliView.canToggleCollapse, false);
  assert.equal(cliView.hasActiveFilter, true);
  assert.deepEqual(
    cliView.visible.map((item) => item.handle),
    ["agy", "claude", "codex"],
  );

  const botView = buildTopicParticipantsView(roster, { kind: "ppeng_bot", collapsedLimit: 6 });
  assert.equal(botView.matchedCount, 52);
  assert.equal(botView.visible.length, 6);
  assert.equal(botView.hiddenCount, 46);
  assert.equal(botView.isCollapsed, true);
  assert.equal(botView.canToggleCollapse, true);
  assert.deepEqual(
    botView.visible.map((item) => item.handle),
    ["bot-2", "bot-10", "bot-1", "bot-3", "bot-4", "bot-5"],
  );
});

test("real-time search ranks exact, prefix, segment, substring, and externalBotId matches", () => {
  const participants = [
    makeParticipant({ handle: "bot-ext-sub", displayName: "Other", externalBotId: "svc-qa-9" }),
    makeParticipant({ handle: "bot-ext-prefix", displayName: "Other", externalBotId: "qa-svc" }),
    makeParticipant({ handle: "bot-ext-exact", displayName: "Other", externalBotId: "qa" }),
    makeParticipant({ handle: "bot-display-sub", displayName: "MyQA Assistant" }),
    makeParticipant({ handle: "bot-myqa", displayName: "MyQA" }),
    makeParticipant({ handle: "bot-qas", displayName: "Quality" }),
    makeParticipant({ handle: "bot-qa", displayName: "Bot QA" }),
    makeParticipant({ handle: "bot-display-prefix", displayName: "QA Helper" }),
    makeParticipant({ handle: "qa-helper", displayName: "Helper" }),
    makeParticipant({ handle: "bot-display-exact", displayName: "QA" }),
    makeParticipant({ handle: "qa", displayName: "QA Lead" }),
  ];

  const view = buildTopicParticipantsView(participants, { query: " @QA ", collapsedLimit: 20 });
  assert.equal(view.normalizedQuery, "qa");
  assert.deepEqual(
    view.visible.map((item) => item.handle),
    [
      "qa", // exact handle (0)
      "bot-display-exact", // exact displayName (1)
      "qa-helper", // prefix handle (2)
      "bot-display-prefix", // prefix displayName (3)
      "bot-qa", // exact segment in handle (4)
      "bot-qas", // prefix segment in handle (6)
      "bot-myqa", // substring in handle (8)
      "bot-display-sub", // substring in displayName (9)
      "bot-ext-exact", // externalBotId exact (10)
      "bot-ext-prefix", // externalBotId prefix (11)
      "bot-ext-sub", // externalBotId substring (12)
    ],
  );
  assert.equal(matchParticipantScore(participants[10], "qa"), 0);
  assert.equal(matchParticipantScore(participants[0], "nonexistent"), null);
});

test("multi-token search supports Chinese displayName, full-width spaces, and cross-field matching", () => {
  const participants = [
    makeParticipant({ handle: "bot-25", displayName: "代码审查助手", externalBotId: "ppeng-code-reviewer" }),
    makeParticipant({ handle: "bot-26", displayName: "代码生成助手", externalBotId: "ppeng-code-gen" }),
    makeParticipant({ handle: "claude", displayName: "Claude Code", kind: "cli", online: true }),
  ];

  const cnView = buildTopicParticipantsView(participants, { query: "代码\u3000审查" });
  assert.deepEqual(cnView.visible.map((item) => item.handle), ["bot-25"]);

  const crossField = buildTopicParticipantsView(participants, { query: "bot-25 reviewer" });
  assert.deepEqual(crossField.visible.map((item) => item.handle), ["bot-25"]);

  const crossKindCounts = buildTopicParticipantsView(participants, { kind: "cli", query: "代码" });
  assert.equal(crossKindCounts.matchedCount, 0);
  assert.equal(crossKindCounts.emptyReason, "no_search_match");
  assert.deepEqual(crossKindCounts.queryCounts, { all: 2, cli: 0, ppeng_bot: 2, online: 0 });
  assert.deepEqual(crossKindCounts.counts, { all: 3, cli: 1, ppeng_bot: 2, online: 1 });
});

test("search respects collapsedLimit by default to avoid layout jump, and supports expandOnSearch", () => {
  const roster = makeLargeRoster();

  // Typing "bot" matches all 52 bots; default stays compact at 8 until expanded
  const compactSearch = buildTopicParticipantsView(roster, { query: "bot" });
  assert.equal(compactSearch.matchedCount, 52);
  assert.equal(compactSearch.visible.length, 8);
  assert.equal(compactSearch.hiddenCount, 44);
  assert.equal(compactSearch.isCollapsed, true);
  assert.equal(compactSearch.canToggleCollapse, true);

  // Explicit expandOnSearch shows all matching items and disables redundant collapse toggle
  const autoExpandedSearch = buildTopicParticipantsView(roster, {
    query: "bot",
    expandOnSearch: true,
  });
  assert.equal(autoExpandedSearch.matchedCount, 52);
  assert.equal(autoExpandedSearch.visible.length, 52);
  assert.equal(autoExpandedSearch.hiddenCount, 0);
  assert.equal(autoExpandedSearch.isCollapsed, false);
  assert.equal(autoExpandedSearch.canToggleCollapse, false);

  // Bare "@" query acts as empty query (not an active filter)
  const bareAt = buildTopicParticipantsView(roster, { query: "@" });
  assert.equal(bareAt.normalizedQuery, "");
  assert.equal(bareAt.hasActiveFilter, false);
  assert.equal(bareAt.matchedCount, 55);
});

test("empty states and count/match predicates handle edge cases cleanly", () => {
  const emptyView = buildTopicParticipantsView([]);
  assert.equal(emptyView.emptyReason, "no_participants");
  assert.equal(emptyView.totalCount, 0);
  assert.equal(emptyView.matchedCount, 0);
  assert.equal(emptyView.hiddenCount, 0);
  assert.equal(emptyView.isCollapsed, false);
  assert.equal(emptyView.canToggleCollapse, false);
  assert.deepEqual(emptyView.counts, { all: 0, cli: 0, ppeng_bot: 0, online: 0 });

  const botsOnly = [
    makeParticipant({ handle: "bot-1", kind: "ppeng_bot", online: false }),
    makeParticipant({ handle: "bot-2", kind: "ppeng_bot", online: true }),
  ];
  assert.deepEqual(countTopicParticipants(botsOnly), {
    all: 2,
    cli: 0,
    ppeng_bot: 2,
    online: 1,
  });

  const noCli = buildTopicParticipantsView(botsOnly, { kind: "cli" });
  assert.equal(noCli.emptyReason, "no_kind_match");
  assert.equal(noCli.matchedCount, 0);
  assert.equal(noCli.hasActiveFilter, true);

  assert.equal(matchesParticipant(botsOnly[0], { kind: "ppeng_bot", query: "bot-1" }), true);
  assert.equal(matchesParticipant(botsOnly[0], { kind: "cli", query: "bot-1" }), false);
  assert.equal(matchesParticipant(botsOnly[0], { kind: "all", query: "missing" }), false);

  // Zero collapsedLimit supports summary-only collapsed bar
  const zeroCollapsed = buildTopicParticipantsView(botsOnly, { collapsedLimit: 0 });
  assert.equal(zeroCollapsed.visible.length, 0);
  assert.equal(zeroCollapsed.hiddenCount, 2);
  assert.equal(zeroCollapsed.isCollapsed, true);
  assert.equal(zeroCollapsed.canToggleCollapse, true);
});
