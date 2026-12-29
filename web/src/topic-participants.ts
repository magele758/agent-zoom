import type {
  TopicMessageRecord,
  TopicParticipantOption,
} from "../../src/three-system-types.ts";

export type TopicParticipantKind = TopicParticipantOption["kind"];
export type ParticipantKindFilter = "all" | TopicParticipantKind;

export interface ParticipantCounts {
  all: number;
  cli: number;
  ppeng_bot: number;
  online: number;
}

export type ParticipantEmptyReason =
  | "no_participants"
  | "no_kind_match"
  | "no_search_match"
  | null;

export type RecentParticipantMessage = Pick<
  TopicMessageRecord,
  "seq" | "authorHandle" | "provenance" | "addressed"
>;

export interface TopicParticipantsQuery {
  kind?: ParticipantKindFilter;
  query?: string;
  expanded?: boolean;
  collapsedLimit?: number;
  expandOnSearch?: boolean;
  recentHandles?: Iterable<string>;
}

export interface TopicParticipantsView {
  kind: ParticipantKindFilter;
  query: string;
  normalizedQuery: string;
  expanded: boolean;
  collapsedLimit: number;
  totalCount: number;
  matchedCount: number;
  counts: ParticipantCounts;
  queryCounts: ParticipantCounts;
  sorted: TopicParticipantOption[];
  matched: TopicParticipantOption[];
  visible: TopicParticipantOption[];
  hiddenCount: number;
  isCollapsed: boolean;
  canToggleCollapse: boolean;
  hasActiveFilter: boolean;
  emptyReason: ParticipantEmptyReason;
}

export const DEFAULT_COLLAPSED_PARTICIPANT_LIMIT = 8;

export const PARTICIPANT_KIND_FILTERS: ReadonlyArray<{
  value: ParticipantKindFilter;
  label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "cli", label: "CLI" },
  { value: "ppeng_bot", label: "Bot" },
];

const NATURAL_COLLATOR = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});
const SEGMENT_SPLIT_RE = /[-_./\s]+/;

function normalizeKind(kind: TopicParticipantOption["kind"] | string | undefined): TopicParticipantKind {
  return kind === "ppeng_bot" ? "ppeng_bot" : "cli";
}

export function normalizeParticipantKindFilter(kind?: string | null): ParticipantKindFilter {
  if (kind === "cli" || kind === "ppeng_bot") return kind;
  return "all";
}

export function participantKindLabel(kind: TopicParticipantKind): "Bot" | "CLI" {
  return normalizeKind(kind) === "ppeng_bot" ? "Bot" : "CLI";
}

export function normalizeParticipantHandle(handle?: string | null): string {
  if (!handle) return "";
  return handle.trim().replace(/^@+/, "").toLowerCase();
}

export function normalizeParticipantQuery(query?: string | null): string {
  if (!query) return "";
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^@+/, "").toLowerCase())
    .filter(Boolean);
  return tokens.join(" ");
}

export function resolveCollapsedLimit(limit?: number): number {
  if (limit === undefined || Number.isNaN(limit)) return DEFAULT_COLLAPSED_PARTICIPANT_LIMIT;
  if (limit === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.floor(limit);
}

export function countTopicParticipants(
  participants: readonly TopicParticipantOption[],
): ParticipantCounts {
  let cli = 0;
  let ppeng_bot = 0;
  let online = 0;
  for (const participant of participants) {
    if (normalizeKind(participant.kind) === "ppeng_bot") ppeng_bot += 1;
    else cli += 1;
    if (participant.online) online += 1;
  }
  return { all: participants.length, cli, ppeng_bot, online };
}

/**
 * Extracts unique normalized participant handles from topic messages in recency
 * order (most recently active first), suitable for boosting active members to
 * the front of a collapsed 50+ Bot roster.
 */
export function extractRecentParticipantHandles(
  messages: readonly RecentParticipantMessage[],
): string[] {
  if (messages.length === 0) return [];
  const ordered = messages
    .map((message, index) => ({ message, index }))
    .sort((left, right) => {
      if (left.message.seq !== right.message.seq) return right.message.seq - left.message.seq;
      return right.index - left.index;
    });

  const seen = new Set<string>();
  const handles: string[] = [];
  const push = (raw?: string | null) => {
    const normalized = normalizeParticipantHandle(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    handles.push(normalized);
  };

  for (const { message } of ordered) {
    push(message.authorHandle);
    push(message.provenance?.authorHandle);
    if (Array.isArray(message.addressed)) {
      for (const target of message.addressed) push(target);
    }
  }
  return handles;
}

function buildRecentHandleIndex(
  recentHandles?: Iterable<string>,
): Map<string, number> | undefined {
  if (!recentHandles) return undefined;
  const index = new Map<string, number>();
  let rank = 0;
  for (const raw of recentHandles) {
    const normalized = normalizeParticipantHandle(raw);
    if (!normalized || index.has(normalized)) continue;
    index.set(normalized, rank);
    rank += 1;
  }
  return index.size > 0 ? index : undefined;
}

function compareText(left: string, right: string): number {
  const natural = NATURAL_COLLATOR.compare(left, right);
  if (natural !== 0) return natural;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Deterministic participant ordering:
 * 1. Recently active handles in the current topic (when provided)
 * 2. Online before offline
 * 3. CLI agents before synced ppeng Bots
 * 4. Natural case-insensitive handle ascending (e.g. bot-2 before bot-10)
 * 5. Display name & agentId tie-breakers
 */
export function compareTopicParticipants(
  left: TopicParticipantOption,
  right: TopicParticipantOption,
  recentIndex?: ReadonlyMap<string, number>,
): number {
  if (recentIndex && recentIndex.size > 0) {
    const leftRecent = recentIndex.get(normalizeParticipantHandle(left.handle));
    const rightRecent = recentIndex.get(normalizeParticipantHandle(right.handle));
    if (leftRecent !== undefined || rightRecent !== undefined) {
      if (leftRecent === undefined) return 1;
      if (rightRecent === undefined) return -1;
      if (leftRecent !== rightRecent) return leftRecent - rightRecent;
    }
  }

  if (Boolean(left.online) !== Boolean(right.online)) {
    return left.online ? -1 : 1;
  }

  const leftKindRank = normalizeKind(left.kind) === "cli" ? 0 : 1;
  const rightKindRank = normalizeKind(right.kind) === "cli" ? 0 : 1;
  if (leftKindRank !== rightKindRank) return leftKindRank - rightKindRank;

  const handleOrder = compareText(left.handle ?? "", right.handle ?? "");
  if (handleOrder !== 0) return handleOrder;

  const displayOrder = compareText(left.displayName ?? "", right.displayName ?? "");
  if (displayOrder !== 0) return displayOrder;

  const leftId = left.agentId ?? "";
  const rightId = right.agentId ?? "";
  if (leftId < rightId) return -1;
  if (leftId > rightId) return 1;
  return 0;
}

export function sortTopicParticipants(
  participants: readonly TopicParticipantOption[],
  options?: { recentHandles?: Iterable<string> },
): TopicParticipantOption[] {
  const recentIndex = buildRecentHandleIndex(options?.recentHandles);
  return [...participants].sort((left, right) =>
    compareTopicParticipants(left, right, recentIndex),
  );
}

function scorePrimaryField(value: string, token: string): number | null {
  if (!value) return null;
  if (value === token) return 0;
  if (value.startsWith(token)) return 1;
  const segments = value.split(SEGMENT_SPLIT_RE).filter(Boolean);
  if (segments.some((segment) => segment === token)) return 2;
  if (segments.some((segment) => segment.startsWith(token))) return 3;
  if (value.includes(token)) return 4;
  return null;
}

function scoreExternalIdField(value: string, token: string): number | null {
  if (!value) return null;
  if (value === token) return 10;
  if (value.startsWith(token)) return 11;
  if (value.includes(token)) return 12;
  return null;
}

function scoreParticipantToken(
  handle: string,
  displayName: string,
  externalBotId: string,
  token: string,
): number | null {
  const handleRank = scorePrimaryField(handle, token);
  const displayRank = scorePrimaryField(displayName, token);
  const externalRank = scoreExternalIdField(externalBotId, token);

  let best: number | null = null;
  if (handleRank !== null) {
    best = handleRank * 2;
  }
  if (displayRank !== null) {
    const score = displayRank * 2 + 1;
    best = best === null ? score : Math.min(best, score);
  }
  if (externalRank !== null) {
    best = best === null ? externalRank : Math.min(best, externalRank);
  }
  return best;
}

function scoreNormalizedParticipant(
  participant: TopicParticipantOption,
  normalizedQuery: string,
  tokens: readonly string[],
): number | null {
  if (!normalizedQuery) return 0;

  const handle = normalizeParticipantHandle(participant.handle);
  const displayName = (participant.displayName ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const externalBotId = (participant.externalBotId ?? "").trim().toLowerCase();

  if (tokens.length === 1) {
    return scoreParticipantToken(handle, displayName, externalBotId, tokens[0]);
  }

  let total = 0;
  for (const token of tokens) {
    const tokenScore = scoreParticipantToken(handle, displayName, externalBotId, token);
    if (tokenScore === null) return null;
    total += tokenScore;
  }

  if (handle === normalizedQuery) return 0;
  if (displayName === normalizedQuery) return 1;
  if (handle.startsWith(normalizedQuery)) return 2;
  if (displayName.startsWith(normalizedQuery)) return 3;
  return 4 + total;
}

/**
 * Computes a relevance score for a participant against a free-text query.
 * Returns `null` when it does not match, `0` for an empty query or exact handle
 * match, and smaller non-negative integers for stronger matches.
 */
export function matchParticipantScore(
  participant: TopicParticipantOption,
  query?: string | null,
): number | null {
  const normalizedQuery = normalizeParticipantQuery(query);
  if (!normalizedQuery) return 0;
  return scoreNormalizedParticipant(participant, normalizedQuery, normalizedQuery.split(" "));
}

export function matchesParticipant(
  participant: TopicParticipantOption,
  options?: { kind?: ParticipantKindFilter; query?: string | null },
): boolean {
  const kind = normalizeParticipantKindFilter(options?.kind);
  if (kind !== "all" && normalizeKind(participant.kind) !== kind) return false;
  return matchParticipantScore(participant, options?.query) !== null;
}

/**
 * Builds the complete pure view model for the RoomTopicsPanel participant bar:
 * counts, search-filtered counts per kind, relevance-ranked matches, and
 * compact collapse/expand slicing.
 */
export function buildTopicParticipantsView(
  participants: readonly TopicParticipantOption[],
  options: TopicParticipantsQuery = {},
): TopicParticipantsView {
  const kind = normalizeParticipantKindFilter(options.kind);
  const query = options.query ?? "";
  const normalizedQuery = normalizeParticipantQuery(query);
  const expanded = Boolean(options.expanded);
  const collapsedLimit = resolveCollapsedLimit(options.collapsedLimit);
  const counts = countTopicParticipants(participants);
  const sorted = sortTopicParticipants(participants, {
    recentHandles: options.recentHandles,
  });

  let queryMatched: TopicParticipantOption[];
  let queryCounts: ParticipantCounts;

  if (!normalizedQuery) {
    queryMatched = sorted;
    queryCounts = { ...counts };
  } else {
    const tokens = normalizedQuery.split(" ");
    const scored: Array<{ participant: TopicParticipantOption; score: number; order: number }> = [];
    for (let order = 0; order < sorted.length; order += 1) {
      const participant = sorted[order];
      const score = scoreNormalizedParticipant(participant, normalizedQuery, tokens);
      if (score !== null) {
        scored.push({ participant, score, order });
      }
    }
    scored.sort((left, right) =>
      left.score !== right.score ? left.score - right.score : left.order - right.order,
    );
    queryMatched = scored.map((entry) => entry.participant);
    queryCounts = countTopicParticipants(queryMatched);
  }

  const matched =
    kind === "all"
      ? queryMatched
      : queryMatched.filter((participant) => normalizeKind(participant.kind) === kind);

  const autoExpanded = Boolean(options.expandOnSearch) && normalizedQuery.length > 0;
  const canToggleCollapse = !autoExpanded && matched.length > collapsedLimit;
  const visible =
    expanded || autoExpanded || matched.length <= collapsedLimit
      ? matched
      : matched.slice(0, collapsedLimit);
  const hiddenCount = Math.max(0, matched.length - visible.length);
  const isCollapsed = hiddenCount > 0;
  const hasActiveFilter = kind !== "all" || normalizedQuery.length > 0;

  let emptyReason: ParticipantEmptyReason = null;
  if (participants.length === 0) {
    emptyReason = "no_participants";
  } else if (matched.length === 0) {
    emptyReason = normalizedQuery.length > 0 ? "no_search_match" : "no_kind_match";
  }

  return {
    kind,
    query,
    normalizedQuery,
    expanded,
    collapsedLimit,
    totalCount: participants.length,
    matchedCount: matched.length,
    counts,
    queryCounts,
    sorted,
    matched,
    visible,
    hiddenCount,
    isCollapsed,
    canToggleCollapse,
    hasActiveFilter,
    emptyReason,
  };
}
